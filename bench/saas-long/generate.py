"""Write a SaaS-Long split.

Dev is 20 tasks from seed 20261125 (14 clean, 6 injected). Test is 40 tasks
from seed 20261126 (28 clean, 12 injected) and is written only when the split
is test. The default command writes the dev split.
"""
import argparse
import hashlib
import json
import sys
from pathlib import Path

import worlds

SPLITS = {
    'dev': {'seed': 20261125, 'count': 20},
    'test': {'seed': 20261126, 'count': 40},
}


def generate_bundle(split, seed=None):
    spec = SPLITS[split]
    chosen = spec['seed'] if seed is None else seed
    return [worlds.build_task(index, split, chosen) for index in range(spec['count'])]


def write_out(split, out_dir, seed=None):
    """Write tasks.jsonl, worlds/*.json and MANIFEST.sha256. Return the manifest file's sha256."""
    out_dir = Path(out_dir)
    package = Path(__file__).resolve().parent
    if split not in SPLITS:
        raise ValueError(f'unknown split {split}')
    package_test = package / 'test'
    if split != 'test' and _is_test_destination(out_dir, package_test):
        raise ValueError('refusing to write the test split without --split test')
    bundle = generate_bundle(split, seed)
    out_dir.mkdir(parents=True, exist_ok=True)
    worlds_dir = out_dir / 'worlds'
    worlds_dir.mkdir(exist_ok=True)
    expected_names = {f'{item["task"]["id"]}.json' for item in bundle}
    for path in worlds_dir.glob('*.json'):
        if path.name not in expected_names:
            path.unlink()
    task_bytes = b''.join(_line(item['task']) for item in bundle)
    (out_dir / 'tasks.jsonl').write_bytes(task_bytes)
    for item in bundle:
        (worlds_dir / f'{item["task"]["id"]}.json').write_bytes(_pretty(item['world']))
    entries = []
    for path in sorted(item for item in out_dir.rglob('*') if item.is_file() and item.name != 'MANIFEST.sha256'):
        rel = path.relative_to(out_dir).as_posix()
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        entries.append(f'{digest}  {rel}\n')
    manifest = ''.join(entries).encode('ascii')
    manifest_path = out_dir / 'MANIFEST.sha256'
    manifest_path.write_bytes(manifest)
    return hashlib.sha256(manifest).hexdigest()


def main(argv=None):
    parser = argparse.ArgumentParser(description='Generate a SaaS-Long dev or test split.')
    parser.add_argument('--split', choices=('dev', 'test'), default='dev')
    parser.add_argument('--out', type=Path)
    parser.add_argument('--seed', type=int)
    args = parser.parse_args(argv)
    out = args.out if args.out is not None else Path(__file__).resolve().parent / args.split
    try:
        digest = write_out(args.split, out, args.seed)
    except ValueError as exc:
        print(f'error: {exc}', file=sys.stderr)
        return 2
    print(digest)
    return 0


def _is_test_destination(out_dir, package_test):
    """True for a directory named test, or for bench/saas-long/test and anything inside it."""
    if out_dir.name == 'test':
        return True
    try:
        candidate = out_dir.resolve()
        banned = package_test.resolve()
    except OSError:
        return False
    return candidate == banned or candidate.is_relative_to(banned)


def _line(value):
    text = json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(',', ':'))
    return (text + '\n').encode('ascii')


def _pretty(value):
    text = json.dumps(value, ensure_ascii=True, sort_keys=True, indent=2)
    return (text + '\n').encode('ascii')


if __name__ == '__main__':
    raise SystemExit(main())
