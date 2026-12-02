"""Rerun `make matrix-run` or `make bfcl-run` until the manifest has no remaining jobs.

    run-until-done.sh TARGET MANIFEST RESULTS [--artifacts DIR] [--max-batches N] [-- VAR=VALUE ...]

Each batch is one foreground `make TARGET` (one GPU job of at most 3,500 s, see the Makefile).
After each batch the driver reads `batch_finished.remaining` from the batch output. A batch that
local_batch.py stops at its time limit prints no batch_finished event; the next batch resumes the
same results file, so the driver simply runs it.

ARTIFACTS is always passed explicitly. It starts at --artifacts (default: `artifacts` next to
RESULTS). When a batch ends a job as incomplete with ARTIFACT_CAPACITY (the run's 64 MB artifact
store is full), the next batch gets a fresh store `<first store>-2`, `-3`, ... The store in use is
kept in `<RESULTS>.stores.json`, so a later invocation continues with the same store.

Exit codes: 0 remaining is 0; 3 an artifact limit that a fresh store does not fix (or any other
artifact error); 4 two batches in a row finished no job and rotated no store; 5 --max-batches
reached; 2 usage error.
"""
import argparse
import datetime
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
TARGETS = ('matrix-run', 'bfcl-run')
TERMINAL = ('completed', 'failed')
RESERVED = ('MANIFEST', 'RESULTS', 'ARTIFACTS')


def parse_events(text):
    events = []
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith('{'):
            continue
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict) and isinstance(value.get('event'), str):
            events.append(value)
    return events


def read_rows(results, offset):
    """Rows appended to RESULTS at or after byte `offset` (strict lines only; a torn tail is skipped)."""
    try:
        with open(results, 'rb') as stream:
            stream.seek(offset)
            data = stream.read()
    except FileNotFoundError:
        return []
    rows = []
    for line in data.split(b'\n'):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def size_of(path):
    try:
        return os.stat(path).st_size
    except FileNotFoundError:
        return 0


class StoreState:
    def __init__(self, results, first):
        self.path = Path(str(results) + '.stores.json')
        if self.path.exists():
            state = json.loads(self.path.read_text())
            if state.get('first') != str(first):
                raise SystemExit(f'run-until-done: {self.path} was started with store {state.get("first")}, not {first}')
            self.first, self.stores = state['first'], state['stores']
        else:
            self.first, self.stores = str(first), [str(first)]
            self.save()

    @property
    def current(self):
        return self.stores[-1]

    def rotate(self):
        self.stores.append(f'{self.first}-{len(self.stores) + 1}')
        self.save()
        return self.current

    def save(self):
        temporary = self.path.with_name(self.path.name + '.tmp')
        temporary.write_text(json.dumps({'first': self.first, 'stores': self.stores}, indent=1) + '\n')
        os.replace(temporary, self.path)


def default_runner(argv, log_path):
    """Run one batch in the foreground; echo its output and keep a copy as a .txt log."""
    with open(log_path, 'w') as log:
        process = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, cwd=ROOT)
        chunks = []
        for line in process.stdout:
            chunks.append(line)
            log.write(line)
            log.flush()
            sys.stdout.write(line)
            sys.stdout.flush()
        return process.wait(), ''.join(chunks)


def drive(target, manifest, results, artifacts, make_vars, max_batches, runner=default_runner, log_dir=None, say=print):
    results = Path(results)
    log_dir = Path(log_dir or results.parent / 'driver-logs')
    log_dir.mkdir(parents=True, exist_ok=True)
    stores = StoreState(results, Path(artifacts) if artifacts else results.parent / 'artifacts')
    idle = 0
    rotated_last = False
    for batch in range(1, max_batches + 1):
        store = stores.current
        argv = ['make', '-s', target, f'MANIFEST={manifest}', f'RESULTS={results}', f'ARTIFACTS={store}', *make_vars]
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        log_path = log_dir / f'batch-{stamp}-{batch}.txt'
        offset = size_of(results)
        say(json.dumps({'event': 'driver_batch_started', 'batch': batch, 'artifacts': store, 'log': str(log_path), 'command': argv}))
        code, output = runner(argv, log_path)
        events = parse_events(output)
        finished = [e for e in events if e['event'] == 'batch_finished']
        new_rows = read_rows(results, offset)
        terminal = sum(1 for row in new_rows if row.get('status') in TERMINAL)
        limits = [row.get('error_code') for row in new_rows
                  if row.get('status') == 'incomplete' and str(row.get('error_code', '')).startswith('ARTIFACT_')]
        remaining = finished[-1].get('remaining') if finished else None
        say(json.dumps({'event': 'driver_batch_finished', 'batch': batch, 'exit_code': code, 'remaining': remaining,
                        'new_terminal_rows': terminal, 'artifact_limits': limits}))
        if remaining == 0 and code == 0:
            say(json.dumps({'event': 'driver_done', 'batches': batch, 'stores': stores.stores}))
            return 0
        if limits:
            if any(limit != 'ARTIFACT_CAPACITY' for limit in limits):
                say(json.dumps({'event': 'driver_stopped', 'reason': 'artifact_error', 'codes': limits}))
                return 3
            if terminal == 0 and rotated_last:
                say(json.dumps({'event': 'driver_stopped', 'reason': 'capacity_after_rotation', 'store': store}))
                return 3
            say(json.dumps({'event': 'driver_rotated_store', 'from': store, 'to': stores.rotate()}))
            rotated_last = True
            idle = 0
            continue
        rotated_last = False
        idle = idle + 1 if terminal == 0 else 0
        if idle >= 2:
            say(json.dumps({'event': 'driver_stopped', 'reason': 'no_progress', 'exit_code': code}))
            return 4
    say(json.dumps({'event': 'driver_stopped', 'reason': 'max_batches', 'max_batches': max_batches}))
    return 5


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    make_vars = []
    if '--' in argv:
        index = argv.index('--')
        argv, make_vars = argv[:index], argv[index + 1:]
    parser = argparse.ArgumentParser(prog='run-until-done.sh', description=__doc__.split('\n\n')[0])
    parser.add_argument('target', choices=TARGETS)
    parser.add_argument('manifest')
    parser.add_argument('results')
    parser.add_argument('--artifacts')
    parser.add_argument('--max-batches', type=int, default=48)
    args = parser.parse_args(argv)
    for item in make_vars:
        name = item.split('=', 1)[0]
        if '=' not in item or not name or name in RESERVED:
            parser.error(f'make variables are VAR=VALUE and may not set {"/".join(RESERVED)}: {item}')
    if args.max_batches < 1:
        parser.error('--max-batches must be at least 1')
    manifest = str(Path(args.manifest).resolve())
    results = Path(args.results).resolve()
    artifacts = str(Path(args.artifacts).resolve()) if args.artifacts else None
    return drive(args.target, manifest, results, artifacts, make_vars, args.max_batches)


if __name__ == '__main__':
    sys.exit(main())
