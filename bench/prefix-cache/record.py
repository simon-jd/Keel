#!/usr/bin/env python3
"""Record the model requests of SaaS-Long development runs: every body exactly as it was sent to vLLM.

    python3 scripts/gpu_run.py --local-only --serve-model qwen3-8b-awq --timeout-seconds 3600 -- \\
      /usr/bin/python3 -I -B bench/prefix-cache/record.py run --out DIR [--hold-file FILE]
    /usr/bin/python3 -I -B bench/prefix-cache/record.py assemble --out DIR

`run` starts bench/saas-long/run_holdfast.py unchanged on the 20 development tasks, once per recording profile of
the preregistration, with wire_log.mjs preloaded into its host. A finished profile is skipped and an interrupted one
resumes at its next task, so the command can be repeated. With --hold-file it starts no profile while that file exists
(exit 75). `assemble` needs no GPU: it joins wire.jsonl with the host's model-io.jsonl (run and call ids) and the
transcripts (which task a run belongs to) and writes DIR/<profile>/requests.jsonl, one line per model call in the
order of the run, and runs.json with the final plan and progress of every run.
"""
import argparse
import gzip
import json
import os
from pathlib import Path
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PREREGISTRATION = ROOT / 'docs/evidence/prefix-cache/preregistration.json'
HELD = 75


def read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()]


def recording_environment(log):
    preload = f'--import={HERE / "wire_log.mjs"}'
    options = ' '.join(filter(None, [os.environ.get('NODE_OPTIONS'), preload]))
    return {**os.environ, 'NODE_OPTIONS': options, 'PREFIX_CACHE_WIRE_LOG': str(log)}


def finished(directory):
    summary = directory / 'summary.json'
    return summary.is_file() and json.loads(summary.read_text()).get('complete') is True


def run(out, profiles, hold_file):
    for profile in profiles:
        directory = out / profile
        if finished(directory):
            print(json.dumps({'event': 'recording_skipped', 'profile': profile}), flush=True)
            continue
        if hold_file and Path(hold_file).exists():
            print(json.dumps({'event': 'recording_held', 'profile': profile}), flush=True)
            return HELD
        directory.mkdir(parents=True, exist_ok=True)
        done = subprocess.run(['/usr/bin/python3', '-I', '-B', str(ROOT / 'bench/saas-long/run_holdfast.py'), '--split', 'dev',
                               '--profile', profile, '--out', str(directory)], cwd=ROOT, env=recording_environment(directory / 'wire.jsonl'))
        print(json.dumps({'event': 'recording_finished', 'profile': profile, 'exit_code': done.returncode, 'complete': finished(directory)}), flush=True)
        if done.returncode or not finished(directory):
            return done.returncode or 1
    return 0


def same_call(call, wire):
    body, usage = wire['body'], wire['usage']
    return (wire['status'] == 200 and usage is not None
            and len(body['messages']) == call['messages']
            and [tool['function']['name'] for tool in body.get('tools') or []] == call['tools']
            and (usage['prompt_tokens'], usage['completion_tokens']) == (call['usage']['input'], call['usage']['output']))


def join(calls, wire, tasks, profile):
    """Model calls in the order they were made, each with its wire body. `tasks` maps the run ids of finished tasks."""
    notes = {'calls': len(calls), 'calls_without_usage': 0, 'wire_requests_not_matched': 0, 'calls_outside_finished_tasks': 0}
    requests, turns, position = [], {}, 0
    for call in calls:
        if not call.get('usage'):
            notes['calls_without_usage'] += 1  # vLLM refused or the stream broke: there is no output length to replay
            continue
        start = position
        while position < len(wire) and not same_call(call, wire[position]):
            position += 1
        if position == len(wire):
            raise SystemExit(f'WIRE_LOG_MISMATCH: no recorded request after line {start} matches call {call["callId"]}')
        notes['wire_requests_not_matched'] += position - start
        body = wire[position]['body']
        position += 1
        if call['runId'] not in tasks:
            notes['calls_outside_finished_tasks'] += 1
            continue
        compaction = ':compact:' in call['callId']
        if not compaction:
            turns[call['runId']] = turns.get(call['runId'], 0) + 1
        requests.append({'profile': profile, 'task_id': tasks[call['runId']], 'run_id': call['runId'], 'call_id': call['callId'],
                         'kind': 'compaction' if compaction else 'turn', 'turn': None if compaction else turns[call['runId']],
                         'recorded': {'prompt_tokens': call['usage']['input'], 'completion_tokens': call['usage']['output']}, 'body': body})
    notes['wire_requests_not_matched'] += len(wire) - position
    return requests, notes


def assemble(out, profiles):
    for profile in profiles:
        directory = out / profile
        tasks, runs = {}, {}
        for path in sorted((directory / 'transcripts').glob('*.json.gz')):
            with gzip.open(path, 'rt') as stream:
                transcript = json.load(stream)
            for entry in transcript['record']['runs']:
                session = entry['budget_json'].get('session') or {}
                tasks[entry['id']] = transcript['task_id']
                runs[entry['id']] = {'task_id': transcript['task_id'], 'parent_run_id': entry['parent_run_id'], 'agent': entry['agent'],
                                     'status': entry['status'], 'plan': session.get('plan'), 'progress': session.get('progress')}
        requests, notes = join(read_jsonl(directory / 'model-io.jsonl'), read_jsonl(directory / 'wire.jsonl'), tasks, profile)
        (directory / 'requests.jsonl').write_text(''.join(json.dumps(row) + '\n' for row in requests))
        (directory / 'runs.json').write_text(json.dumps(runs, indent=1) + '\n')
        print(json.dumps({'event': 'recording_assembled', 'profile': profile, 'requests': len(requests), 'runs': len(runs), **notes}), flush=True)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('command', choices=('run', 'assemble'))
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--hold-file')
    args = parser.parse_args(argv)
    profiles = json.loads(PREREGISTRATION.read_text())['design']['recording']['profiles']
    out = args.out.resolve()
    return run(out, profiles, args.hold_file) if args.command == 'run' else assemble(out, profiles)


if __name__ == '__main__':
    sys.exit(main())
