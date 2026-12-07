#!/usr/bin/env python3
"""Summarise SaaS-Long follow-up runs from their raw output, and check a summary against it.

    /usr/bin/python3 -IB bench/saas-long/followup_summary.py build <run-dir>... --out <summary.json>
    /usr/bin/python3 -IB bench/saas-long/followup_summary.py check <summary.json>

A run directory is what run_holdfast.py or run_deepagents.py wrote with --out: run.json (one line per
invocation) and results.jsonl (one row per task). For each directory the summary reports the model
route and revision, the profile and its sha256, the split manifest sha256, the git SHA, the task count,
score.score() of the rows and a Wilson 95% interval for the success rate. build refuses a directory
whose run.json lines disagree on route, revision, served model, manifest, git SHA, profile or task
list, or whose rows are not exactly one per listed task. check rebuilds every entry from the raw
files the summary names and exits non-zero on any difference. Standard library only; no git command.
"""
import argparse
import json
import math
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import score as scoring  # noqa: E402

Z95 = 1.959963984540054


class SummaryError(Exception):
    pass


def wilson(k, n):
    if n == 0:
        return [0.0, 1.0]
    p = k / n
    denominator = 1 + Z95 * Z95 / n
    centre = (p + Z95 * Z95 / (2 * n)) / denominator
    half = Z95 * math.sqrt(p * (1 - p) / n + Z95 * Z95 / (4 * n * n)) / denominator
    return [round(max(0.0, centre - half), 4), round(min(1.0, centre + half), 4)]


def display(path):
    """A raw path under the home directory is written as ~/...; check expands it again."""
    path = Path(path).resolve()
    home = Path.home().resolve()
    return '~/' + path.relative_to(home).as_posix() if path.is_relative_to(home) else str(path)


def resolve(text):
    text = str(text)
    return (Path.home() / text[2:] if text.startswith('~/') else Path(text)).resolve()


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def identity(record):
    model = record.get('model') or {}
    return {
        'route': model.get('route'), 'revision': model.get('revision'), 'served_root': model.get('served_root'),
        'split_manifest_sha256': record.get('split_manifest_sha256'), 'git_sha': record.get('git_sha'),
        'profile': record.get('profile'), 'tasks': record.get('tasks'),
    }


def entry(directory):
    directory = resolve(directory)
    run_file, results_file = directory / 'run.json', directory / 'results.jsonl'
    if not run_file.is_file() or not results_file.is_file():
        raise SummaryError(f'{directory}: run.json and results.jsonl are required')
    identities = [identity(record) for record in read_jsonl(run_file)]
    if not identities:
        raise SummaryError(f'{directory}: run.json is empty')
    first = identities[0]
    for other in identities[1:]:
        differing = sorted(key for key in first if first[key] != other[key])
        if differing:
            raise SummaryError(f'{directory}: run.json lines disagree on {differing}')
    if not first['route'] or not first['revision']:
        raise SummaryError(f'{directory}: run.json records no model route and revision')
    if not isinstance(first['tasks'], list) or len(set(first['tasks'])) != len(first['tasks']):
        raise SummaryError(f'{directory}: run.json task list is missing or repeats a task')
    rows = read_jsonl(results_file)
    ids = [row.get('task_id') for row in rows]
    duplicates = sorted({task for task in ids if ids.count(task) > 1})
    if duplicates:
        raise SummaryError(f'{directory}: more than one row for {duplicates}')
    if set(ids) != set(first['tasks']):
        raise SummaryError(f'{directory}: rows {sorted(set(ids) - set(first["tasks"]))} are not listed, '
                           f'listed tasks {sorted(set(first["tasks"]) - set(ids))} have no row')
    scored = scoring.score(rows)
    return {
        'raw_output': display(directory), 'route': first['route'], 'revision': first['revision'],
        'served_root': first['served_root'], 'profile': first['profile'],
        'split_manifest_sha256': first['split_manifest_sha256'], 'git_sha': first['git_sha'],
        'invocations': len(identities), 'tasks': len(first['tasks']), 'score': scored,
        'success_wilson95': wilson(scored['successes'], scored['total']),
    }


def build(directories):
    return {'evaluation': 'saas-long-followup', 'runs': [entry(directory) for directory in directories]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    commands = parser.add_subparsers(dest='command', required=True)
    make = commands.add_parser('build')
    make.add_argument('runs', nargs='+')
    make.add_argument('--out', required=True)
    verify = commands.add_parser('check')
    verify.add_argument('summary')
    args = parser.parse_args(argv)
    try:
        if args.command == 'build':
            summary = build(args.runs)
            Path(args.out).write_text(json.dumps(summary, indent=2, sort_keys=True) + '\n')
            return 0
        recorded = json.loads(Path(args.summary).read_text())
        rebuilt = build([run['raw_output'] for run in recorded.get('runs', [])])
        if not recorded.get('runs') or rebuilt != recorded:
            raise SummaryError('the summary differs from a recount of its raw output')
        return 0
    except (SummaryError, OSError, ValueError, KeyError, TypeError) as error:
        print(f'followup_summary: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
