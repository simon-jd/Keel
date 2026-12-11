#!/usr/bin/env python3
"""Replay recorded SaaS-Long requests against vLLM in both prompt layouts.

    /usr/bin/python3 -B bench/prefix-cache/replay.py --dry-run
    /usr/bin/python3 -I -B bench/prefix-cache/replay.py prepare --recording DIR --raw DIR
    python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --max-num-seqs 8 --enable-prefix-caching \\
      --enable-prompt-tokens-details --timeout-seconds 5400 -- \\
      /usr/bin/python3 -I -B bench/prefix-cache/replay.py run --raw DIR --repetition 1 --prefix-caching on --server-log FILE

`--dry-run` runs the whole path (both layouts, 24 cells, report, check) on the two trajectories in fixtures/ against an
in-process stand-in for vLLM: no GPU, no model, and its numbers mean nothing.
`prepare` renders the recording in both layouts with the kernel's request builder (render.ts), keeps the registered
number of calls per task and writes DIR/prepared/<profile>.json.
`run` runs the cells of one block (one server start: one repetition with prefix caching on or off) in the registered
order and writes one file per cell. Finished cells are skipped, so an interrupted block can be started again. The
server must run with VLLM_SERVER_DEV_MODE=1: the prefix cache is emptied over /reset_prefix_cache before each cell.
With --hold-file it stops before the next cell while that file exists (exit 75).

One session replays one task: its recorded model calls (sub-agents and compaction included) one after another, each
with the output length fixed to the recorded number of tokens. N sessions take the tasks from one queue. Tools are not
run. `tool_choice` is `none`, which leaves the prompt as it is and streams the forced output as plain text.
"""
import argparse
import datetime
import hashlib
import http.client
import json
import os
from pathlib import Path
import queue
import random
import re
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
EVIDENCE = ROOT / 'docs/evidence/prefix-cache'
LAYOUTS = ('stable_prefix', 'dynamic_system')
STATE_PREFIX = '<holdfast-state v="1">\n'
SUMMARY_PREFIX = '<holdfast-summary'
KV_LINE = re.compile(r'GPU KV cache size: ([\d,]+) tokens')
WARM_UP_REQUESTS = 3
HELD = 75


class ReplayError(Exception):
    pass


def load_preregistration():
    return json.loads((EVIDENCE / 'preregistration.json').read_text())


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write_atomically(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.tmp')
    temporary.write_text(json.dumps(value) + '\n')
    os.replace(temporary, path)


# Design

def cell_order(design):
    """Blocks per repetition, each with its cells [profile, layout, sessions]. The two layouts of a pair stay next to
    each other; the second repetition runs everything in the reverse order of the first."""
    rng = random.Random(design['seed'])
    first = []
    for caching in design['prefix_caching']:
        pairs = [(profile, sessions) for profile in design['recording']['profiles'] for sessions in design['sessions']]
        rng.shuffle(pairs)
        cells = []
        for profile, sessions in pairs:
            layouts = list(LAYOUTS)
            rng.shuffle(layouts)
            cells += [[profile, layout, sessions] for layout in layouts]
        first.append({'prefix_caching': caching, 'cells': cells})
    return [first if index % 2 == 0 else [{**block, 'cells': block['cells'][::-1]} for block in first[::-1]]
            for index in range(design['repetitions'])]


def cell_path(raw, repetition, caching, cell):
    profile, layout, sessions = cell
    return Path(raw) / 'cells' / f'r{repetition}-{caching}-{profile}-{layout}-s{sessions}.json'


def open_cells(raw, repetition, block):
    return [cell for cell in block['cells'] if not cell_path(raw, repetition, block['prefix_caching'], cell).exists()]


# Trajectories

def miss_cause(previous, current):
    """The first difference from the run's previous turn, in the order Qwen3's template renders a prompt: the first
    system message, the tool schemas, then the other messages. The cached prefix of the previous turn ends there."""
    if previous is None:
        return 'first_turn'
    before, after = previous['messages'], current['messages']
    if 'system' in (before[0]['role'], after[0]['role']) and before[0] != after[0]:
        return 'state_changed' if STATE_PREFIX in before[0]['content'] + after[0]['content'] else 'rewritten_in_place'
    if previous['tools'] != current['tools']:
        return 'tools_changed'
    for old, new in zip(before, after):
        if old != new:
            if old['role'] == 'system' and old['content'].startswith(STATE_PREFIX):
                return 'state_moved'
            return 'compacted' if str(new['content']).startswith(SUMMARY_PREFIX) else 'rewritten_in_place'
    return 'none' if len(after) >= len(before) else 'rewritten_in_place'


def render(requests, output):
    """render.ts on a recording; every request with its two layouts and the cause of its cache miss in each."""
    done = subprocess.run([str(ROOT / 'node_modules/.bin/tsx'), str(HERE / 'render.ts'), str(requests), str(output)],
                          cwd=ROOT, capture_output=True, text=True)
    if done.returncode:
        reason = next((line for line in done.stderr.splitlines() if 'Error: ' in line), done.stderr[-800:])
        raise ReplayError(f'render.ts failed: {reason}')
    rendered = [json.loads(line) for line in Path(output).read_text().splitlines()]
    previous = {}
    for request in rendered:
        request['causes'] = {}
        for layout in LAYOUTS:
            if request['kind'] == 'compaction':
                request['causes'][layout] = 'compaction_call'
                continue
            current = {'messages': request['layouts'][layout], 'tools': request['body'].get('tools')}
            key = (request['run_id'], layout)
            request['causes'][layout] = miss_cause(previous.get(key), current)
            previous[key] = current
    return rendered, json.loads(done.stdout.splitlines()[-1])


def select_sessions(rendered, calls_per_task):
    """One session per recorded task, its first calls in recorded order, the longest session first."""
    tasks = {}
    for request in rendered:
        tasks.setdefault(request['task_id'], []).append(request)
    sessions = [{'task_id': task, 'requests': requests[:calls_per_task]} for task, requests in tasks.items()]
    return sorted(sessions, key=lambda session: (-len(session['requests']), session['task_id']))


def final_state_differences(rendered, runs):
    """Runs whose last derived plan or progress is not the one in the final checkpoint."""
    def text(state):  # a plan item may hold its own "- " line, so compare what the model reads
        return '\n- '.join(state['plan'] or []), state['progress'] or ''
    last = {request['run_id']: request['state'] for request in rendered if request.get('state')}
    return sorted(run for run, state in last.items() if run in runs and text(runs[run]) != text(state))


def prepare(recording, raw, design, requests_of=None, runs_of=None):
    for profile in design['recording']['profiles']:
        source = requests_of(profile) if requests_of else Path(recording) / profile / 'requests.jsonl'
        with tempfile.TemporaryDirectory() as temporary:
            rendered, proof = render(source, Path(temporary) / 'rendered.jsonl')
        runs = {} if requests_of else json.loads((Path(recording) / profile / 'runs.json').read_text())
        sessions = select_sessions(rendered, design['calls_per_task_max'])
        requests = [request for session in sessions for request in session['requests']]
        notes = {**proof, 'profile': profile, 'source_sha256': sha256_file(source), 'recorded_requests': len(rendered), 'sessions': len(sessions),
                 'requests': len(requests), 'turns_from_5': sum((request['turn'] or 0) >= 5 for request in requests),
                 'state_changes_between_turns': state_changes(requests), 'final_state_differences': final_state_differences(rendered, runs)}
        write_atomically(Path(raw) / 'prepared' / f'{profile}.json', {**notes, 'tasks': sessions})
        print(json.dumps({'event': 'prefix_cache_prepared', **notes}), flush=True)


def state_changes(requests):
    changes, last = 0, {}
    for request in requests:
        if request['kind'] == 'turn':
            state = json.dumps(request['state'])
            changes += last.get(request['run_id'], state) != state
            last[request['run_id']] = state
    return changes


# Requests

def parse_metrics(text):
    """Prometheus samples summed over their labels, and the labels of vLLM's cache configuration."""
    values, config = {}, {}
    for line in text.splitlines():
        match = re.match(r'(vllm:[a-z_]+)(?:\{(.*)\})? ([0-9.eE+-]+|NaN)$', line)
        if not match:
            continue
        name, labels, value = match.groups()
        if name == 'vllm:cache_config_info':
            config = dict(re.findall(r'(\w+)="([^"]*)"', labels or ''))
        elif not name.endswith('_bucket') and value != 'NaN':
            values[name] = values.get(name, 0.0) + float(value)
    return values, config


class Server:
    def __init__(self, base, token='', settle_seconds=0.5):
        self.address, self.settle_seconds = urlsplit(base).netloc, settle_seconds
        self.headers = {'content-type': 'application/json', 'authorization': f'Bearer {token}'}

    def call(self, method, path, timeout=60):
        connection = http.client.HTTPConnection(self.address, timeout=timeout)
        try:
            connection.request(method, path, headers=self.headers)
            response = connection.getresponse()
            return response.status, response.read().decode()
        finally:
            connection.close()

    def metrics(self):
        status, text = self.call('GET', '/metrics')
        if status != 200:
            raise ReplayError(f'METRICS_UNAVAILABLE {status}')
        return parse_metrics(text)

    def version(self):
        status, text = self.call('GET', '/version')
        return json.loads(text).get('version') if status == 200 else None

    def reset_cache(self):
        time.sleep(self.settle_seconds)  # the last finished request must have released its blocks
        status, _ = self.call('POST', '/reset_prefix_cache')
        if status != 200:
            raise ReplayError(f'RESET_PREFIX_CACHE_UNAVAILABLE {status}: start the server with VLLM_SERVER_DEV_MODE=1')

    def stream(self, body):
        """One streamed request. The first token is the first event whose delta is not the role announcement."""
        payload = json.dumps(body).encode()
        connection = http.client.HTTPConnection(self.address, timeout=900)
        first = usage = None
        try:
            started = time.perf_counter()
            connection.request('POST', '/v1/chat/completions', payload, self.headers)
            response = connection.getresponse()
            if response.status != 200:
                raise ReplayError(f'REQUEST_FAILED {response.status} {response.read(500)!r}')
            for line in response:
                if not line.startswith(b'data: ') or line.startswith(b'data: [DONE]'):
                    continue
                now = time.perf_counter()
                event = json.loads(line[6:])
                if event.get('error'):
                    raise ReplayError(f'REQUEST_FAILED {event["error"]}')
                if first is None and any('role' not in choice['delta'] for choice in event['choices']):
                    first = now
                usage = event.get('usage') or usage
            ended = time.perf_counter()
        finally:
            connection.close()
        if first is None or not usage:
            raise ReplayError('INCOMPLETE_STREAM')
        details = usage.get('prompt_tokens_details') or {}
        return started, {'ttft_ms': round((first - started) * 1000, 3), 'total_ms': round((ended - started) * 1000, 3),
                         'prompt_tokens': usage['prompt_tokens'], 'completion_tokens': usage['completion_tokens'],
                         'cached_tokens': details.get('cached_tokens') or 0}


def replay_body(request, layout):
    output = request['recorded']['completion_tokens']
    return {**request['body'], 'messages': request['layouts'][layout], 'max_tokens': output, 'min_tokens': output, 'ignore_eos': True,
            'tool_choice': 'none', 'stream': True, 'stream_options': {'include_usage': True}}


def counters(server, finished_requests, before=None):
    """vLLM's counters; after a cell, once its per-request histograms hold every finished request."""
    name = 'vllm:request_queue_time_seconds_count'
    for _ in range(40):
        values, config = server.metrics()
        if before is None or values.get(name, 0) - before.get(name, 0) >= finished_requests:
            break
        time.sleep(0.25)
    return values, config


def replay_sessions(server, sessions, layout, concurrency):
    """Rows of all requests. Each of the `concurrency` workers takes the next task and sends its calls in turn."""
    waiting, rows, errors, lock = queue.Queue(), [], [], threading.Lock()
    for session in sessions:
        waiting.put(session)
    origin = time.perf_counter()

    def work():
        while not errors:
            try:
                session = waiting.get_nowait()
            except queue.Empty:
                return
            try:
                for request in session['requests']:
                    started, measured = server.stream(replay_body(request, layout))
                    row = {'task_id': request['task_id'], 'call_id': request['call_id'], 'kind': request['kind'], 'turn': request['turn'],
                           'cause': request['causes'][layout], 'recorded_prompt_tokens': request['recorded']['prompt_tokens'],
                           'recorded_completion_tokens': request['recorded']['completion_tokens'],
                           'started_ms': round((started - origin) * 1000, 3), **measured}
                    with lock:
                        rows.append(row)
            except Exception as error:  # a failed request ends the cell; the cell is not written
                errors.append(error)
    threads = [threading.Thread(target=work) for _ in range(concurrency)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    if errors:
        raise errors[0] if isinstance(errors[0], ReplayError) else ReplayError(f'{type(errors[0]).__name__}: {errors[0]}')
    return sorted(rows, key=lambda row: row['started_ms']), time.perf_counter() - origin


def run_cell(server, sessions, layout, concurrency, caching):
    requests = sum(len(session['requests']) for session in sessions)
    for attempt in (1, 2):
        if caching == 'on':
            server.reset_cache()
        before, _ = counters(server, 0)
        rows, seconds = replay_sessions(server, sessions, layout, concurrency)
        after, _ = counters(server, requests, before)
        # vLLM reports no failure when blocks in use keep it from emptying the cache: then no first request is cold.
        if caching == 'off' or any(row['cached_tokens'] == 0 for row in rows[:concurrency]):
            break
    else:
        raise ReplayError('CACHE_NOT_RESET')
    delta = {name: round(after[name] - before.get(name, 0.0), 6) for name in sorted(after) if after[name] != before.get(name, 0.0)}
    return {'wall_seconds': round(seconds, 3), 'attempt': attempt, 'vllm_metrics': delta, 'rows': rows}


def run_block(server, raw, preregistration, repetition, caching, server_log, hold_file=None, warm_up=True):
    raw = Path(raw)
    block = next(b for b in preregistration['cell_order'][repetition - 1] if b['prefix_caching'] == caching)
    todo = open_cells(raw, repetition, block)
    if not todo:
        return 0
    _, config = server.metrics()
    if config.get('enable_prefix_caching') != {'on': 'True', 'off': 'False'}[caching]:
        raise ReplayError(f'WRONG_SERVER: prefix caching is {config.get("enable_prefix_caching")}, the block needs {caching}')
    prepared = {profile: json.loads((raw / 'prepared' / f'{profile}.json').read_text()) for profile in preregistration['design']['recording']['profiles']}
    digests = {profile: sha256_file(raw / 'prepared' / f'{profile}.json') for profile in prepared}
    found = KV_LINE.findall(Path(server_log).read_text(errors='replace'))
    identity = {'vllm_version': server.version(), 'cache_block_tokens': config.get('block_size'), 'nvidia': os.environ.get('NV_USERSPACE'),
                'kv_cache_tokens': int(found[-1].replace(',', '')) if found else None}
    if warm_up:
        first = prepared[block['cells'][0][0]]['tasks'][0]
        replay_sessions(server, [{**first, 'requests': first['requests'][:WARM_UP_REQUESTS]}], LAYOUTS[0], 1)
    for cell in todo:
        if hold_file and Path(hold_file).exists():
            print(json.dumps({'event': 'prefix_cache_held', 'open_cells': len(open_cells(raw, repetition, block))}), flush=True)
            return HELD
        profile, layout, concurrency = cell
        started = datetime.datetime.now(datetime.timezone.utc).isoformat()
        result = run_cell(server, prepared[profile]['tasks'], layout, concurrency, caching)
        write_atomically(cell_path(raw, repetition, caching, cell), {
            'repetition': repetition, 'prefix_caching': caching, 'profile': profile, 'layout': layout, 'sessions': concurrency,
            'started_utc': started, 'prepared_sha256': digests[profile], **identity, **result})
        print(json.dumps({'event': 'prefix_cache_cell', 'repetition': repetition, 'prefix_caching': caching, 'cell': cell,
                          'requests': len(result['rows']), 'seconds': result['wall_seconds']}), flush=True)
    return 0


def served_model(design):
    """The wrapper's server: its token, after the same check of the served checkpoint as the recording run."""
    base, token_file = os.environ.get('OPENAI_BASE_URL'), os.environ.get('HOLDFAST_VLLM_TOKEN_FILE')
    if base != 'http://127.0.0.1:18000/v1' or not token_file:
        raise ReplayError('GPU_WRAPPER_REQUIRED: run under scripts/gpu_run.py --local-only --serve-model')
    sys.path.insert(0, str(ROOT / 'bench/saas-long'))
    from run_holdfast import check_served_model
    token = Path(token_file).read_text().strip()
    check_served_model(design['model']['route'], base, token)
    return Server(base, token)


def dry_run(work):
    import check
    from fake_vllm import FakeVllm
    import report
    preregistration = load_preregistration()
    raw = work / 'raw'
    fixture = [json.loads(line) for line in (HERE / 'fixtures/two-trajectories.jsonl').read_text().splitlines()]

    def requests_of(profile):
        path = work / f'{profile}.jsonl'
        path.write_text(''.join(json.dumps(row) + '\n' for row in fixture if row['profile'] == profile))
        return path
    prepare(None, raw, preregistration['design'], requests_of)
    log = work / 'server.log'
    log.write_text('stand-in server\nGPU KV cache size: 4,096 tokens\n')
    for repetition, blocks in enumerate(preregistration['cell_order'], 1):
        for block in blocks:
            with FakeVllm(prefix_caching=block['prefix_caching'] == 'on') as fake:
                run_block(Server(fake.base, settle_seconds=0), raw, preregistration, repetition, block['prefix_caching'], log)
    report.write(raw, work / 'report', preregistration, dry_run=True)
    problems = check.problems(work / 'report', raw)
    summary = json.loads((work / 'report/summary.json').read_text())
    print(json.dumps({'event': 'prefix_cache_dry_run', 'trajectories': len({row['task_id'] for row in fixture}),
                      'cells': len(summary['cells']), 'problems': problems}))
    return 1 if problems else 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('command', nargs='?', choices=('prepare', 'run'))
    parser.add_argument('--dry-run', action='store_true')
    parser.add_argument('--keep', type=Path, help='with --dry-run: keep its files in this directory')
    parser.add_argument('--recording', type=Path)
    parser.add_argument('--raw', type=Path)
    parser.add_argument('--repetition', type=int)
    parser.add_argument('--prefix-caching', choices=('on', 'off'))
    parser.add_argument('--server-log', type=Path, help='the log with vLLM\'s "GPU KV cache size" line')
    parser.add_argument('--hold-file')
    args = parser.parse_args(argv)
    try:
        if args.dry_run:
            if args.keep:
                return dry_run(args.keep.resolve())
            with tempfile.TemporaryDirectory() as temporary:
                return dry_run(Path(temporary))
        preregistration = load_preregistration()
        if args.command == 'prepare' and args.recording and args.raw:
            prepare(args.recording, args.raw, preregistration['design'])
            return 0
        if args.command == 'run' and args.raw and args.repetition and args.prefix_caching and args.server_log:
            return run_block(served_model(preregistration['design']), args.raw, preregistration, args.repetition, args.prefix_caching,
                             args.server_log, args.hold_file)
        parser.error('--dry-run, or prepare --recording --raw, or run --raw --repetition --prefix-caching --server-log')
    except ReplayError as error:
        print(f'replay: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
