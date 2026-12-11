#!/usr/bin/env python3
"""Check docs/evidence/prefix-cache against the raw output: recompute summary.json and README.md, count the cells.

    /usr/bin/python3 -I -B bench/prefix-cache/check.py [EVIDENCE_DIR] [--raw DIR]
"""
import argparse
import json
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import replay  # noqa: E402
import report  # noqa: E402


def problems(evidence, raw=None):
    evidence = Path(evidence)
    preregistration = replay.load_preregistration()
    found = []
    if replay.cell_order(preregistration['design']) != preregistration['cell_order']:
        found.append('preregistration.json: the cell order does not follow from its design and seed')
    summary = json.loads((evidence / 'summary.json').read_text())
    cells = {(cell['profile'], cell['layout'], cell['prefix_caching'], cell['sessions']) for cell in summary['cells']}
    if len(cells) != 24 or len(summary['cells']) != 24:
        found.append(f'summary.json: {len(cells)} different cells in {len(summary["cells"])} entries, expected 24 cells')
    raw = Path(raw or summary['raw_output']).expanduser()
    try:
        rebuilt = report.build_summary(raw, preregistration, summary['dry_run'])
    except (replay.ReplayError, OSError, KeyError, ValueError) as error:
        return [*found, f'raw output: {type(error).__name__} {error}']
    found += [f'summary.json: {name} differs from the raw output' for name in sorted({*rebuilt, *summary}) if summary.get(name) != rebuilt.get(name)]
    if (evidence / 'README.md').read_text() != report.render_readme(rebuilt):
        found.append('README.md differs from the raw output')
    for cell in rebuilt['cells']:
        expected = rebuilt['trajectories'][cell['profile']]['requests'] * len(preregistration['cell_order'])
        if cell['requests'] != expected:
            found.append(f'{cell["profile"]} {cell["layout"]} {cell["prefix_caching"]} {cell["sessions"]}: {cell["requests"]} requests, expected {expected}')
    for name in ('prompt_length_check', 'output_length_different_from_recording'):
        different = rebuilt[name]['different_from_recording'] if name == 'prompt_length_check' else rebuilt[name]
        if different:
            found.append(f'{name}: {different} requests')
    return found


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('evidence', nargs='?', type=Path, default=replay.EVIDENCE)
    parser.add_argument('--raw', type=Path)
    args = parser.parse_args(argv)
    found = problems(args.evidence, args.raw)
    for problem in found:
        print(f'check: {problem}')
    print(json.dumps({'event': 'prefix_cache_check', 'ok': not found, 'problems': len(found)}))
    return 1 if found else 0


if __name__ == '__main__':
    sys.exit(main())
