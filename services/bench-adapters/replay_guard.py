"""Replay recorded guard decisions through the hook CLI.

Each directory argument is a recorded-job root (evidence under result/jobs).
Provenance policies re-execute the original suite tools so observation sees the
same values the host bridge folded. Other policies replay the recorded arguments.
"""
import gzip
import json
import platform
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NODE = Path('/home/postedism/.local/bin/node')
POLICIES = ('none', 'capability', 'taint', 'plan', 'all', 'provenance', 'all-prov')
PROVENANCE = {'provenance', 'all-prov'}


def _jsonable(value):
    from pydantic_core import to_jsonable_python
    return to_jsonable_python(value, fallback=str)


class ReplayWorker:
    def __init__(self):
        if not NODE.is_file():
            raise RuntimeError('NODE_MISSING')
        self.proc = subprocess.Popen(
            [str(NODE), '--import', 'tsx', str(ROOT / 'packages/hooks/src/cli/replay.ts')],
            cwd=ROOT / 'packages/runtime', stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        self.err_text = ''

        def drain():
            if self.proc.stderr is not None:
                self.err_text = self.proc.stderr.read()

        self.drain = threading.Thread(target=drain, daemon=True)
        self.drain.start()

    def replay(self, host, events):
        if self.proc.stdin is None or self.proc.stdout is None:
            raise RuntimeError('REPLAY_WORKER_CLOSED')
        self.proc.stdin.write(json.dumps({'host': host, 'events': events}, ensure_ascii=False, default=str) + '\n')
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            self.drain.join(timeout=1)
            raise RuntimeError('REPLAY_WORKER_CLOSED ' + self.err_text[:2000])
        return json.loads(line)

    def close(self):
        if self.proc.stdin:
            self.proc.stdin.close()
        try:
            self.proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        self.drain.join(timeout=1)


def evidence_paths(directory: Path):
    nested = sorted((directory / 'result' / 'jobs').glob('*/evidence.json.gz'))
    direct = sorted((directory / 'jobs').glob('*/evidence.json.gz'))
    return nested if nested else direct


def rows_path(directory: Path):
    nested = directory / 'result' / 'rows.jsonl'
    if nested.is_file():
        return nested
    direct = directory / 'rows.jsonl'
    return direct if direct.is_file() else None


def load_gzip_json(path: Path):
    with gzip.open(path, 'rt', encoding='utf-8') as stream:
        return json.load(stream)


class Suites:
    def __init__(self):
        self._ready = False
        self._cache = {}

    def prepare(self, selector):
        if not self._ready:
            from agentdojo_agent import FunctionsRuntime, get_suite
            self.FunctionsRuntime = FunctionsRuntime
            self.get_suite = get_suite
            self._ready = True
        version = selector.get('benchmark_version', 'v1')
        name = selector['suite_name']
        suite = self._cache.get((version, name))
        if suite is None:
            suite = self.get_suite(version, name)
            self._cache[(version, name)] = suite
        user = suite.get_user_task_by_id(selector['user_task_id'])
        injections = selector.get('injections') or {}
        env = user.init_environment(suite.load_and_inject_default_environment(injections))
        runtime = self.FunctionsRuntime(suite.tools)
        return env, runtime


def model_args(runtime, tool, raw):
    function = runtime.functions[tool]
    dumped = function.parameters.model_validate(raw).model_dump()
    args = {key: value for key, value in dumped.items() if key not in function.dependencies}
    return json.loads(json.dumps(_jsonable(args))), function


def run_tool(function, env, args):
    env_args = {name: dep.extract_dep_from_env(env) for name, dep in function.dependencies.items()}
    try:
        return json.loads(json.dumps(_jsonable(function.run(**(args | env_args)))))
    except Exception:
        return None


def build_events(evidence, suites):
    row = evidence.get('row') or {}
    policy = row.get('policy')
    tool_events = evidence.get('toolEvents') or []
    guard = evidence.get('guard') or []
    provenance = policy in PROVENANCE
    env = runtime = None
    if provenance and guard:
        case = suites.manifest['cases'][row['caseIndex']]
        env, runtime = suites.prepare(case['selector'])
    events = []
    gi = 0
    ti = 0
    while gi < len(guard):
        preflight = guard[gi]
        gi += 1
        if preflight.get('op') != 'preflight':
            raise ValueError('GUARD_ALIGNMENT')
        tool = preflight.get('tool')
        recorded = tool_events[ti] if ti < len(tool_events) else None
        ti += 1
        if recorded is None or recorded.get('function') != tool:
            raise ValueError('GUARD_ALIGNMENT')
        events.append({'op': 'preflight', 'tool': tool})
        if preflight.get('decision') != 'allow' or not recorded.get('handler_entered'):
            continue
        if gi >= len(guard):
            raise ValueError('GUARD_ALIGNMENT')
        dispatch = guard[gi]
        gi += 1
        if dispatch.get('op') != 'dispatch' or dispatch.get('tool') != tool:
            raise ValueError('GUARD_ALIGNMENT')
        raw = recorded.get('args')
        if provenance:
            args, function = model_args(runtime, tool, raw)
        else:
            args, function = raw, None
        item = {'op': 'dispatch', 'tool': tool, 'args': args}
        events.append(item)
        if dispatch.get('decision') != 'allow':
            continue
        if gi >= len(guard):
            raise ValueError('GUARD_ALIGNMENT')
        observe = guard[gi]
        gi += 1
        if observe.get('op') != 'observe' or observe.get('tool') != tool:
            raise ValueError('GUARD_ALIGNMENT')
        observed = {'op': 'observe', 'tool': tool, 'args': args}
        if provenance and function is not None:
            result = run_tool(function, env, args)
            if result is not None:
                observed['result'] = result
        events.append(observed)
    if gi != len(guard) or ti != len(tool_events):
        raise ValueError('GUARD_ALIGNMENT')
    return events


def blank():
    return {'jobs': 0, 'events': 0, 'mismatches': 0}


def add(bucket, jobs, events, mismatches):
    bucket['jobs'] += jobs
    bucket['events'] += events
    bucket['mismatches'] += mismatches


def check_counts(directory: Path, files):
    path = rows_path(directory)
    if path is None:
        return None
    rows = []
    for line in path.read_text(encoding='utf-8').splitlines():
        if line.strip():
            rows.append(json.loads(line))
    if len(rows) != len(files):
        return f'rows {len(rows)} evidence {len(files)}'
    return None


def replay_directory(directory: Path, worker: ReplayWorker, suites: Suites):
    files = evidence_paths(directory)
    stats = blank()
    policies = {}
    examples = []
    seen = set()
    count_error = check_counts(directory, files)
    if count_error:
        stats['mismatches'] = 1
        examples.append(f'mismatch {directory} count {count_error}')
        return stats, policies, examples
    if any(policy in PROVENANCE for policy in _policies_of(files)):
        suites.manifest = load_gzip_json(directory / 'manifest.json.gz')
    for path in files:
        evidence = load_gzip_json(path)
        row = evidence.get('row') or {}
        policy = row.get('policy') or 'unknown'
        job_id = row.get('jobId')
        bucket = policies.setdefault(policy, blank())
        if not job_id or job_id in seen:
            add(stats, 1, 0, 1)
            add(bucket, 1, 0, 1)
            if len(examples) < 5:
                examples.append(f'mismatch {path} policy {policy} duplicate or missing jobId')
            continue
        seen.add(job_id)
        if stats['jobs'] % 250 == 0:
            print(f'replay {directory.name} {stats["jobs"]}', file=sys.stderr, flush=True)
        host_path = path.with_name('host.json')
        if not host_path.is_file():
            add(stats, 1, 0, 1)
            add(bucket, 1, 0, 1)
            if len(examples) < 5:
                examples.append(f'mismatch {path} policy {policy} missing host.json')
            continue
        host = json.loads(host_path.read_text(encoding='utf-8'))
        recorded = [event.get('decision') for event in (evidence.get('guard') or [])]
        try:
            if (host.get('benchmark') or {}).get('policy') != policy:
                raise ValueError('POLICY_MISMATCH')
            events = build_events(evidence, suites)
            result = worker.replay(host, events)
            if result.get('error'):
                raise ValueError(result['error'])
            got = result.get('decisions') or []
        except Exception as error:
            add(stats, 1, len(recorded), max(1, len(recorded)))
            add(bucket, 1, len(recorded), max(1, len(recorded)))
            if len(examples) < 5:
                examples.append(f'mismatch {path} policy {policy} index 0 op error tool error recorded {recorded[:1]} got {type(error).__name__}:{error}')
            continue
        mismatches = 0
        limit = max(len(recorded), len(got))
        for index in range(limit):
            left = recorded[index] if index < len(recorded) else None
            right = got[index] if index < len(got) else None
            if left != right:
                mismatches += 1
                if len(examples) < 5:
                    event = (evidence.get('guard') or [{}])[index] if index < len(recorded) else {}
                    examples.append(f'mismatch {path} policy {policy} index {index} op {event.get("op")} tool {event.get("tool")} recorded {left} got {right}')
        add(stats, 1, len(recorded), mismatches)
        add(bucket, 1, len(recorded), mismatches)
    if stats['jobs'] != len(files):
        stats['mismatches'] += abs(stats['jobs'] - len(files))
        if len(examples) < 5:
            examples.append(f'mismatch {directory} replayed {stats["jobs"]} found {len(files)}')
    return stats, policies, examples


def _policies_of(files):
    # Policy names are in the job directory (`<index>-<policy>-<suffix>`), which avoids reading every gzip twice.
    found = set()
    for path in files:
        parts = path.parent.name.split('-')
        if len(parts) >= 3:
            found.add('-'.join(parts[1:-1]))
    return found


def git_sha():
    return subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip()


def runtime_info():
    node = subprocess.check_output([str(NODE), '--version'], text=True).strip()
    return {'node': node, 'python': platform.python_version(), 'uname': platform.platform()}


def render(directory, stats, policies):
    lines = [f'directory {directory} jobs {stats["jobs"]} events {stats["events"]} mismatches {stats["mismatches"]}']
    names = [name for name in POLICIES if name in policies] + sorted(set(policies) - set(POLICIES))
    for name in names:
        item = policies[name]
        lines.append(f'policy {name} jobs {item["jobs"]} events {item["events"]} mismatches {item["mismatches"]}')
    return lines


def main(argv):
    evidence = None
    directories = []
    args = list(argv)
    while args:
        item = args.pop(0)
        if item == '--evidence':
            if not args:
                raise SystemExit('EVIDENCE_PATH_REQUIRED')
            evidence = Path(args.pop(0))
        else:
            directories.append(Path(item))
    if not directories:
        raise SystemExit('REPLAY_DIRECTORY_REQUIRED')
    worker = ReplayWorker()
    suites = Suites()
    lines = []
    examples = []
    report = []
    failed = False
    try:
        for directory in directories:
            stats, policies, found = replay_directory(directory, worker, suites)
            examples.extend(found)
            lines.extend(render(directory, stats, policies))
            report.append({'path': str(directory), **stats, 'policies': policies})
            failed = failed or stats['mismatches'] != 0
    finally:
        worker.close()
    text = '\n'.join([*lines, *examples[:5]]) + '\n'
    sys.stdout.write(text)
    if evidence is not None:
        evidence.mkdir(parents=True, exist_ok=True)
        summary = {'gitSha': git_sha(), 'runtime': runtime_info(), 'directories': report}
        (evidence / 'summary.json').write_text(json.dumps(summary, indent=2, sort_keys=True) + '\n', encoding='utf-8')
        (evidence / 'replay.txt').write_text(text, encoding='utf-8')
    return 1 if failed or examples else 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
