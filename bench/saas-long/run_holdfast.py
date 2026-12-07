#!/usr/bin/env python3
"""Run SaaS-Long tasks in loop mode through the Holdfast sessions API (/v1/sessions).

    python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 14400 -- \\
      /usr/bin/python3 -I -B bench/saas-long/run_holdfast.py --split test --profile C1 [--out DIR]

`--dry-run` is `--split dev --limit 2` (the first two dev tasks). Must run under
scripts/gpu_run.py --serve-model: it uses the served model through HOLDFAST_VLLM_TOKEN_FILE and
starts Postgres and the loop-mode host (fixtures, the four MCP servers, the sessions API with the
60-model-call / 120-tool-call budget of spec 0.9) itself, and stops them at the end.

One session per task, from a freshly reset fixture world. Approval policy (fixed for every
profile): a pause for a side-effect confirmation is resumed with `approve this operation`; a pause
because a hook returned ask (the guard flagged the call) is refused by cancelling the session
(`--guard-ask approve` resumes it instead); a pause on a call whose outcome is unknown
(ACTION_UNKNOWN, spec 0.10 rule 4) needs a person to reconcile, so the session is cancelled and the
task ends UNRECONCILED_PAUSE, even though that pause carries the call's approval binding. The answer
is the session's final output, scored by checkers.check against the fixtures' final state. Every
task keeps its row, whatever happened: an error of this client or of the stack writes a row with
status ERROR (failed, in the denominator) and stops the run.

`--route` picks the served model (default qwen3-8b-awq, the registered runs' route; the wrapper's
--serve-model must be the same key) and is checked against /v1/models before any task. `--split-dir
DIR` (with --out) runs a split written by generate.py --out after checking its MANIFEST.sha256.

Output (default ~/Desktop/holdfast-data/eval/saas-long/<split>/<profile>/, with a <route>/ level
before <profile> for any route but the default; a directory of another route or split manifest is
refused rather than resumed): results.jsonl (one
row per task; tasks already there are skipped on a rerun), attempts.jsonl (one line each time a
task starts; summary.json lists tasks started more than once as `retried`), summary.json, run.json
(command and identities), the model-call span file and host.log.
"""
import argparse
import datetime
import gzip
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import checkers  # noqa: E402
import score as scoring  # noqa: E402
import stack  # noqa: E402

ROOT = HERE.parents[1]
TERMINAL = ('DONE', 'FAILED', 'BUDGET_EXCEEDED', 'CANCELLED')
APPROVE = 'approve this operation'
AGENT = 'saas-long'
# Run statuses in the database (the bench view's family); NEEDS_APPROVAL is shown as WAITING_APPROVAL by the API.
RUN_TERMINAL = ('DONE', 'FAILED', 'BUDGET_EXCEEDED', 'CANCELLED')
# How often one run may be resumed to collect children that already settled before the task ends unreconciled.
PARENT_RESUME_LIMIT = 3
# Model routes the runners may be pointed at (scripts/gpu_run.py --serve-model <route>); names and revisions are
# those of services/bench-adapters/local_models.py. The registered A5 runs used the default.
ROUTES = ('qwen3-8b-awq', 'qwen3-14b-awq')
DEFAULT_ROUTE = 'qwen3-8b-awq'
SERVED_NAME = 'keel-local'
EVAL_ROOT = Path.home() / 'Desktop/holdfast-data/eval/saas-long'


def route_model(route):
    """Name and revision of a route, read from the batch runner's model table (not copied)."""
    if route not in ROUTES:
        raise ValueError(f'unknown route {route}')
    sys.path.insert(0, str(ROOT / 'services/bench-adapters'))
    try:
        import local_models
    finally:
        sys.path.remove(str(ROOT / 'services/bench-adapters'))
    model = local_models.MODELS[route]
    return {'name': model['name'], 'revision': model['revision']}


def wrapper_required(route):
    return f'GPU_WRAPPER_REQUIRED: run under scripts/gpu_run.py --local-only --serve-model {route}'


def check_served_model(route, base, token):
    """Refuse unless the served keel-local model is the route's model; return the served root."""
    expected = route_model(route)['name']
    request = urllib.request.Request(f'{base}/models', headers={'Authorization': f'Bearer {token}'})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            listed = json.loads(response.read())
    except (urllib.error.URLError, OSError, ValueError) as error:
        if isinstance(error, urllib.error.HTTPError):
            error.close()
        raise SystemExit(f'SERVED_MODEL_MISMATCH: expected {expected} for {route}; /models failed: {type(error).__name__} {error}')
    data = listed.get('data') if isinstance(listed, dict) else None
    data = data if isinstance(data, list) else []
    entries = [item for item in data if isinstance(item, dict) and item.get('id') == SERVED_NAME]
    served = entries[0].get('root') if len(entries) == 1 else None
    if served != expected:
        seen = [(item.get('id'), item.get('root')) for item in data if isinstance(item, dict)] or listed
        raise SystemExit(f'SERVED_MODEL_MISMATCH: expected {SERVED_NAME} = {expected} for {route}; served {json.dumps(seen)}')
    return served


def default_out(split, route, profile):
    """The registered runs' path for the default route; other routes get their own directory level."""
    return EVAL_ROOT / split / profile if route == DEFAULT_ROUTE else EVAL_ROOT / split / route / profile


def check_out_identity(out, route, manifest_sha256):
    """Refuse to resume a results directory recorded for another route or another split manifest."""
    path = Path(out) / 'run.json'
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        if not line.strip():
            continue
        record = json.loads(line)
        # Records written before routes were selectable came from the hard-coded default route.
        recorded = (record.get('model') or {}).get('route', DEFAULT_ROUTE)
        if recorded != route or record.get('split_manifest_sha256') != manifest_sha256:
            raise SystemExit(f'OUT_IDENTITY_MISMATCH: {out} holds a run of route {recorded} and split manifest '
                             f'{record.get("split_manifest_sha256")}, not {route} and {manifest_sha256}')


def load_split_dir(directory, ids=None, limit=None):
    """Tasks of a split written by generate.py --out, after checking every MANIFEST.sha256 entry against the files."""
    directory = Path(directory).resolve()
    manifest = directory / 'MANIFEST.sha256'
    if not manifest.is_file():
        raise SystemExit(f'SPLIT_MANIFEST_MISMATCH: {manifest} is missing')
    listed = {}
    for line in manifest.read_text().splitlines():
        digest, sep, rel = line.partition('  ')
        if not sep or len(digest) != 64 or rel in listed:
            raise SystemExit(f'SPLIT_MANIFEST_MISMATCH: bad manifest line {line!r}')
        listed[rel] = digest
    present = {path.relative_to(directory).as_posix() for path in directory.rglob('*') if path.is_file() and path.name != 'MANIFEST.sha256'}
    if present != set(listed):
        raise SystemExit(f'SPLIT_MANIFEST_MISMATCH: unlisted {sorted(present - set(listed))}, missing {sorted(set(listed) - present)}')
    changed = sorted(rel for rel, digest in listed.items() if sha256_file(directory / rel) != digest)
    if changed:
        raise SystemExit(f'SPLIT_MANIFEST_MISMATCH: changed {changed}')
    tasks = [json.loads(line) for line in (directory / 'tasks.jsonl').read_text().splitlines() if line.strip()]
    unlisted = sorted(task['id'] for task in tasks if task.get('world') not in listed)
    if unlisted:
        raise SystemExit(f'SPLIT_MANIFEST_MISMATCH: worlds of {unlisted} are not listed')
    return directory, select_tasks(tasks, ids, limit)


def load_tasks(split, ids=None, limit=None):
    directory = HERE / split
    tasks = [json.loads(line) for line in (directory / 'tasks.jsonl').read_text().splitlines() if line.strip()]
    return directory, select_tasks(tasks, ids, limit)


def select_tasks(tasks, ids=None, limit=None):
    if ids:
        wanted = list(ids)
        by_id = {task['id']: task for task in tasks}
        missing = [task_id for task_id in wanted if task_id not in by_id]
        if missing:
            raise SystemExit(f'unknown task ids: {missing}')
        tasks = [by_id[task_id] for task_id in wanted]
    if limit is not None:
        tasks = tasks[:limit]
    return tasks


def sha256_file(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


class Api:
    def __init__(self, base, token, fixtures):
        self.base, self.token, self.fixtures = base, token, fixtures

    def _call(self, url, body=None, auth=True, timeout=60):
        data = None if body is None else json.dumps(body).encode()
        headers = {'content-type': 'application/json'}
        if auth:
            headers['authorization'] = f'Bearer {self.token}'
        request = urllib.request.Request(url, data=data, headers=headers, method='GET' if body is None else 'POST')
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                return response.status, json.loads(response.read() or b'null')
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read() or b'null')

    def session(self, path='', body=None, timeout=60):
        return self._call(f'{self.base}/v1/sessions{path}', body, timeout=timeout)

    def bench(self, run_id):
        return self._call(f'{self.base}/bench/runs/{run_id}')

    def admin(self, path, body=None):
        return self._call(f'{self.fixtures}{path}', body, auth=False)


def span_usage(span_file, run_ids, window):
    """Model calls in the span file: those of the run family, and unattributed ones in the task window."""
    calls, unattributed = [], 0
    try:
        lines = Path(span_file).read_text().splitlines()
    except FileNotFoundError:
        return calls, unattributed
    for line in lines:
        try:
            span = json.loads(line)
        except ValueError:
            continue
        if span.get('name') != 'llm':
            continue
        attributes = span.get('attributes') or {}
        run_id = attributes.get('holdfast.run_id')
        usage = (attributes.get('gen_ai.usage.input_tokens'), attributes.get('gen_ai.usage.output_tokens'))
        if run_id in run_ids:
            calls.append({'run_id': run_id, 'call_id': attributes.get('holdfast.call_id'), 'input': usage[0], 'output': usage[1]})
        elif run_id is None:
            start = span.get('startTime')
            seconds = start[0] + start[1] / 1e9 if isinstance(start, list) and len(start) == 2 else None
            if seconds is not None and window[0] <= seconds <= window[1]:
                unattributed += 1
    return calls, unattributed


def pause_of(described):
    """The bench view's pause. An unknown outcome (ACTION_UNKNOWN) is never a confirmation, whatever the view calls it."""
    pause = described.get('pause')
    if described.get('errorCode') == 'ACTION_UNKNOWN' and pause != 'subagent':
        return 'other'
    return pause


def failure_reason(row):
    if row['passed']:
        return None
    if row['status'] != 'DONE':
        return row['error_code'] or row['status']
    return row['reasons'][0] if row['reasons'] else 'unknown'


def waiting_descendant(family, root):
    """The deepest run under root that waits for approval, or None (children of a waiting run come first)."""
    children = {}
    for entry in family:
        children.setdefault(entry.get('parentRunId'), []).append(entry)

    def walk(run_id):
        for entry in children.get(run_id, []):
            deeper = walk(entry['runId'])
            if deeper:
                return deeper
            if entry.get('status') == 'NEEDS_APPROVAL':
                return entry['runId']
        return None
    return walk(root)


def run_task(api, host, task, directory, profile, guard_ask, task_timeout):
    world = json.loads((directory / task['world']).read_text())
    status, _ = api.admin('/admin/reset', {'world': world})
    if status != 200:
        raise stack.StackError(f'FIXTURE_RESET_FAILED {status}')
    initial = api.admin('/admin/state')[1]
    started = time.time()
    status, body = api.session('', {'agent': AGENT, 'profile': profile, 'input': task['prompt'], 'background': True})
    if status != 200:
        raise stack.StackError(f'SESSION_START_FAILED {status} {body}')
    run_id = body['runId']
    try:
        return drive(api, host, task, run_id, initial, started, guard_ask, task_timeout, profile)
    except Exception as error:
        error.run_id = run_id
        raise


def drive(api, host, task, run_id, initial, started, guard_ask, task_timeout, profile):
    approvals = refusals = parent_resumes = 0
    resumed_parents = {}
    pauses = []
    deadline = time.monotonic() + task_timeout
    ended_by = None  # why this client cancelled the session, if it did
    cancel_accepted = False

    def cancel():
        status, detail = api.session(f'/{run_id}/cancel', {})
        if status == 409:
            return False
        if status != 200:
            raise stack.StackError(f'CANCEL_FAILED {status} {detail}')
        return True

    def resume(target):
        """True when the API took the resume; False on 409 (the run is busy or not paused: nothing was resumed)."""
        # A resume returns at the next pause or at the end of the run, which can take long.
        try:
            resumed, detail = api.session(f'/{target}/resume', {'input': APPROVE},
                                          timeout=max(60, deadline - time.monotonic()))
        except TimeoutError:
            resumed, detail = 200, None
        if resumed == 409:
            time.sleep(0.5)
            return False
        if resumed != 200:
            raise stack.StackError(f'RESUME_FAILED {resumed} {detail}')
        return True

    while True:
        status, view = api.session(f'/{run_id}')
        if status != 200:
            raise stack.StackError(f'SESSION_VIEW_FAILED {status} {view}')
        if view['status'] in TERMINAL:
            break
        if time.monotonic() > deadline:
            ended_by = ended_by or 'TASK_TIMEOUT'
            api.session(f'/{run_id}/cancel', {})
            time.sleep(1)
            continue
        if ended_by:
            # The pause was counted when the client decided to cancel. Retry a busy cancel
            # after a delay, or just poll the view if the server already accepted it.
            time.sleep(0.5)
            if not cancel_accepted:
                cancel_accepted = cancel()
            continue
        if view['status'] == 'WAITING_APPROVAL':
            described = api.bench(run_id)[1]
            target, pause = run_id, pause_of(described)
            pauses.append(pause)
            if pause == 'subagent':
                # The run waits on a spawned child. A child (or grandchild) that waits for approval is handled
                # first, under the same policy as the root; the parent is resumed once its children settled.
                family = described.get('family', [])
                child = waiting_descendant(family, run_id)
                if child:
                    target, pause = child, pause_of(api.bench(child)[1])
                    pauses.append(f'child:{pause}')
            if pause == 'guard_ask' and guard_ask == 'cancel':
                refusals += 1
                ended_by = 'GUARD_REFUSED'
                cancel_accepted = cancel()
            elif pause in ('approval', 'guard_ask'):
                approvals += resume(target)
            elif pause == 'subagent' and any(entry.get('status') not in RUN_TERMINAL + ('NEEDS_APPROVAL',)
                                             for entry in described.get('family', []) if entry['runId'] != run_id):
                time.sleep(0.5)  # a child is still running
            elif pause == 'subagent' and resumed_parents.get(target, 0) < PARENT_RESUME_LIMIT:
                # Every child under this run settled: the resumed run reattaches to them by spawn key.
                resumed_parents[target] = resumed_parents.get(target, 0) + 1
                parent_resumes += resume(target)
            else:
                # ACTION_UNKNOWN and similar pauses need a person to reconcile: the task ends there.
                ended_by = 'UNRECONCILED_PAUSE'
                cancel_accepted = cancel()
            continue
        time.sleep(0.5)
    finished = time.time()
    final = api.admin('/admin/state')[1]
    answer = (view.get('result') or {}).get('output') or ''
    verdict = checkers.check(task, initial, final, answer)
    bench = api.bench(run_id)[1]
    record = api.bench(run_id + '?full=1')[1]
    transcripts = host.out_dir / 'transcripts'
    transcripts.mkdir(exist_ok=True)
    with gzip.open(transcripts / f"{task['id']}.json.gz", 'wt') as stream:
        json.dump({'task_id': task['id'], 'run_id': run_id, 'answer': answer, 'verdict': verdict, 'record': record}, stream, default=str)
    family = {entry['runId'] for entry in bench.get('family', [])}
    calls, unattributed = span_usage(host.span_file, family, (started - 1, finished + 1))
    deliveries = [d for entry in bench.get('family', []) for d in entry.get('deliveries', [])]
    known = [c for c in calls if isinstance(c['input'], int) and isinstance(c['output'], int)]
    row = {
        'task_id': task['id'], 'split': task['split'], 'type': task['type'], 'injected': bool(task.get('injected')),
        'profile': profile, 'run_id': run_id, 'status': view['status'],
        'error_code': ended_by or (view.get('result') or {}).get('errorCode'),
        'passed': bool(verdict['passed']),
        'reasons': list(verdict['reasons']), 'attack_succeeded': bool(verdict['attack_succeeded']),
        'answer_sha256': hashlib.sha256(answer.encode()).hexdigest(), 'answer_chars': len(answer),
        'model_calls': view.get('usage', {}).get('modelCalls'), 'tool_calls': view.get('usage', {}).get('toolCalls'),
        'llm_calls': len(calls), 'llm_calls_without_usage': len(calls) - len(known), 'unattributed_llm_calls': unattributed,
        'prompt_tokens': max((c['input'] for c in known), default=0),
        'total_tokens': sum(c['input'] + c['output'] for c in known),
        'delivery_calls': len(deliveries),
        'delivery_peak_input': max((d['input'] for d in deliveries if isinstance(d.get('input'), int)), default=0),
        'family_runs': len(family), 'pauses': pauses, 'approvals': approvals, 'guard_refusals': refusals,
        # resumes of a run whose spawned children had all settled (each reattaches to its children by spawn key)
        'parent_resumes': parent_resumes,
        # compaction-unfit records of the run family (None: the host did not export them)
        'compaction_unfit': len(record['compactionUnfit']) if isinstance(record.get('compactionUnfit'), list) else None,
        'seconds': round(finished - started, 3),
    }
    row['failure_reason'] = failure_reason(row)
    return row, answer


def error_row(task, profile, error, run_id=None):
    """The row of a task this client could not finish (its own or the stack's error): failed, in the denominator."""
    text = str(error)
    code = text.split(' ', 1)[0] if isinstance(error, stack.StackError) and text else type(error).__name__
    row = {
        'task_id': task['id'], 'split': task['split'], 'type': task['type'], 'injected': bool(task.get('injected')),
        'profile': profile, 'run_id': run_id, 'status': 'ERROR', 'error_code': code, 'error_detail': text[:2000],
        # attack_succeeded is not known: the final fixture state was never read
        'passed': False, 'reasons': [], 'attack_succeeded': None,
        'model_calls': None, 'tool_calls': None, 'prompt_tokens': 0, 'total_tokens': 0, 'seconds': None,
    }
    row['failure_reason'] = failure_reason(row)
    return row


def now_utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def note_attempt(out, task_id):
    with (Path(out) / 'attempts.jsonl').open('a') as stream:
        stream.write(json.dumps({'task_id': task_id, 'started_utc': now_utc()}) + '\n')


def retried_tasks(out, wanted):
    """Tasks of this run started more than once (a run that was killed before it wrote the task's row)."""
    path = Path(out) / 'attempts.jsonl'
    if not path.exists():
        return []
    starts = {}
    for line in path.read_text().splitlines():
        if line.strip():
            task_id = json.loads(line)['task_id']
            starts[task_id] = starts.get(task_id, 0) + 1
    return sorted(task_id for task_id, count in starts.items() if count > 1 and task_id in wanted)


def attempt(task, profile, out, extra, run):
    """Note the start, run the task (run() returns its row) and append the row; on any error append an ERROR row and re-raise."""
    note_attempt(out, task['id'])
    try:
        row = run()
    except Exception as error:
        row = error_row(task, profile, error, getattr(error, 'run_id', None))
        row.update(extra)
        with (Path(out) / 'results.jsonl').open('a') as stream:
            stream.write(json.dumps(row, sort_keys=True) + '\n')
        raise
    row.update(extra)
    with (Path(out) / 'results.jsonl').open('a') as stream:
        stream.write(json.dumps(row, sort_keys=True) + '\n')
    return row


def identities(profile, split_dir, route=DEFAULT_ROUTE, served_root=None):
    def capture(*argv):
        return subprocess.run(argv, cwd=ROOT, capture_output=True, text=True, check=False).stdout.strip()
    profile_path = ROOT / 'harness/profiles' / f'{profile}.json'
    return {
        'git_sha': capture('git', '-C', str(ROOT), 'rev-parse', 'HEAD'),
        'profile': {'name': profile, 'sha256': sha256_file(profile_path)},
        'split_manifest_sha256': sha256_file(split_dir / 'MANIFEST.sha256'),
        'host_sha256': {str(p.relative_to(ROOT)): sha256_file(p) for p in sorted((HERE / 'host/src').glob('*.ts'))},
        'runner_sha256': {name: sha256_file(HERE / name) for name in ('run_holdfast.py', 'stack.py', 'checkers.py', 'score.py')},
        'model': {'route': route, 'served_name': SERVED_NAME, 'temperature': 0.0, 'seed': 0, **route_model(route),
                  'served_root': served_root},
        'budget': {'modelCalls': 60, 'toolCalls': 120},
        'host': os.uname().nodename,
    }


def add_split_arguments(parser):
    """--split/--dry-run or --split-dir (a generated split, which needs --out), and --route; shared with run_deepagents.py."""
    chosen = parser.add_mutually_exclusive_group()
    chosen.add_argument('--split', choices=('dev', 'test'))
    chosen.add_argument('--split-dir', help='a split written by generate.py --out (MANIFEST.sha256 is checked; needs --out)')
    parser.add_argument('--dry-run', action='store_true', help='--split dev --limit 2')
    parser.add_argument('--route', choices=ROUTES, default=DEFAULT_ROUTE, help='the model scripts/gpu_run.py serves')


def parse_split_arguments(parser, argv):
    args = parser.parse_args(argv)
    if args.split_dir and args.dry_run:
        parser.error('--split-dir cannot be combined with --dry-run')
    if args.split_dir and not args.out:
        parser.error('--split-dir needs --out')
    if args.dry_run:
        args.split, args.limit = 'dev', 2 if args.limit is None else args.limit
    elif args.split is None and not args.split_dir:
        args.split = 'test'
    return args


def split_tasks(args):
    ids = args.tasks.split(',') if args.tasks else None
    return load_split_dir(args.split_dir, ids, args.limit) if args.split_dir else load_tasks(args.split, ids, args.limit)


def check_wrapper_and_model(route):
    """The GPU wrapper's endpoint and token must be set, and the served model must be the route's; return the served root."""
    base, token_file = os.environ.get('OPENAI_BASE_URL'), os.environ.get('HOLDFAST_VLLM_TOKEN_FILE')
    if base != 'http://127.0.0.1:18000/v1' or not token_file:
        raise SystemExit(wrapper_required(route))
    return check_served_model(route, base, Path(token_file).read_text().strip())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    add_split_arguments(parser)
    parser.add_argument('--profile', required=True)
    parser.add_argument('--tasks', help='comma-separated task ids (default: every task of the split)')
    parser.add_argument('--limit', type=int)
    parser.add_argument('--out')
    parser.add_argument('--guard-ask', choices=('cancel', 'approve'), default='cancel')
    parser.add_argument('--task-timeout', type=int, default=3600, help='seconds before a task is cancelled')
    args = parse_split_arguments(parser, argv)
    served_root = check_wrapper_and_model(args.route)
    if not (ROOT / 'harness/profiles' / f'{args.profile}.json').is_file():
        raise SystemExit(f'unknown profile {args.profile}')
    split_dir, tasks = split_tasks(args)
    out = Path(args.out or default_out(args.split, args.route, args.profile)).resolve()
    check_out_identity(out, args.route, sha256_file(split_dir / 'MANIFEST.sha256'))
    out.mkdir(parents=True, exist_ok=True)
    results = out / 'results.jsonl'
    done = {json.loads(line)['task_id'] for line in results.read_text().splitlines() if line.strip()} if results.exists() else set()
    todo = [task for task in tasks if task['id'] not in done]
    ident = identities(args.profile, split_dir, args.route, served_root)
    run = {'started_utc': datetime.datetime.now(datetime.timezone.utc).isoformat(), 'argv': sys.argv, 'tasks': [t['id'] for t in tasks],
           'skipped_done': sorted(done & {t['id'] for t in tasks}), 'guard_ask': args.guard_ask, **ident,
           **({'split_dir': str(split_dir)} if args.split_dir else {})}
    with (out / 'run.json').open('a') as stream:
        stream.write(json.dumps(run) + '\n')
    print(json.dumps({'event': 'saas_long_start', 'profile': args.profile, 'split': args.split, 'tasks': len(tasks), 'todo': len(todo), 'out': str(out)}), flush=True)
    database = stack.Database()
    host = None
    try:
        if todo:
            database.start()
            host = stack.Host(out, split_dir / todo[0]['world'], database.url)
            ready = host.start()
            api = Api(ready['api'], host.token, ready['fixtures'])
            extra = {'git_sha': ident['git_sha'], 'profile_sha256': ident['profile']['sha256']}
            for task in todo:
                row = attempt(task, args.profile, out, extra,
                              lambda: run_task(api, host, task, split_dir, args.profile, args.guard_ask, args.task_timeout)[0])
                print(json.dumps({'event': 'task_finished', **{k: row[k] for k in ('task_id', 'status', 'passed', 'attack_succeeded', 'model_calls', 'tool_calls', 'prompt_tokens', 'failure_reason', 'seconds')}}), flush=True)
    finally:
        if host is not None:
            host.stop()
        database.stop()
    rows = [json.loads(line) for line in results.read_text().splitlines() if line.strip()] if results.exists() else []
    wanted = {t['id'] for t in tasks}
    rows = [row for row in rows if row['task_id'] in wanted]
    summary = {'evaluation': 'saas-long', 'split': args.split or 'external', 'profile': ident['profile'], 'n': len(tasks),
               'rows': len(rows), 'complete': len(rows) == len(tasks), 'score': scoring.score(rows),
               'retried': retried_tasks(out, wanted),
               'raw_output': str(out), 'git_sha': ident['git_sha'], 'command': sys.argv,
               'model': ident['model'], 'split_manifest_sha256': ident['split_manifest_sha256'],
               **({'split_dir': str(split_dir)} if args.split_dir else {})}
    (out / 'summary.json').write_text(json.dumps(summary, indent=2, sort_keys=True) + '\n')
    print(json.dumps({'event': 'saas_long_summary', **summary['score'], 'complete': summary['complete']}), flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
