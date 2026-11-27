"""Replay script checks that do not read the recorded security corpus."""
import gzip
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
ROOT = Path(__file__).resolve().parents[3]
PYTHON = Path(sys.executable)


def write_job(root, name, decision):
    job = root / 'result' / 'jobs' / name
    job.mkdir(parents=True)
    host = {
        'tenantId': 'virtual-matrix', 'runId': '10000000-0000-4000-8000-000000000001',
        'capabilities': ['get_channels'], 'tools': {'get_channels': {'sideEffect': False}},
        'options': {'plan': ['get_channels']},
        'benchmark': {'policy': 'none', 'taskHash': 'replay-fixture', 'trustedText': 'list channels'},
    }
    (job / 'host.json').write_text(json.dumps(host))
    evidence = {
        'row': {'jobId': name, 'policy': 'none', 'caseIndex': 0},
        'toolEvents': [{'function': 'get_channels', 'args': {}, 'executed': True, 'handler_entered': True}],
        'guard': [
            {'op': 'preflight', 'tool': 'get_channels', 'decision': decision},
            {'op': 'dispatch', 'tool': 'get_channels', 'decision': 'allow'},
            {'op': 'observe', 'tool': 'get_channels', 'decision': 'allow'},
        ],
    }
    (job / 'evidence.json.gz').write_bytes(gzip.compress(json.dumps(evidence).encode()))
    return job


class ReplayGuardTests(unittest.TestCase):
    def run_replay(self, root):
        return subprocess.run([str(PYTHON), str(ROOT / 'services/bench-adapters/replay_guard.py'), str(root)], cwd=ROOT, text=True, capture_output=True, check=False)

    def test_matching_none_job_exits_zero(self):
        with tempfile.TemporaryDirectory(prefix='hfdev-a13-') as directory:
            root = Path(directory)
            write_job(root, '0-none-aaaa', 'allow')
            (root / 'result' / 'rows.jsonl').write_text(json.dumps({'jobId': '0-none-aaaa'}) + '\n')
            result = self.run_replay(root)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn('mismatches 0', result.stdout)
            self.assertFalse((ROOT / 'docs/evidence/guard-hooks-replay').exists() and 'summary.json' in result.stdout)

    def test_tampered_decision_exits_nonzero(self):
        with tempfile.TemporaryDirectory(prefix='hfdev-a13-') as directory:
            root = Path(directory)
            write_job(root, '0-none-bbbb', 'deny')
            (root / 'result' / 'rows.jsonl').write_text(json.dumps({'jobId': '0-none-bbbb'}) + '\n')
            result = self.run_replay(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('mismatch', result.stdout)

    def test_rows_count_mismatch_exits_nonzero(self):
        with tempfile.TemporaryDirectory(prefix='hfdev-a13-') as directory:
            root = Path(directory)
            write_job(root, '0-none-cccc', 'allow')
            write_job(root, '1-none-dddd', 'allow')
            (root / 'result' / 'rows.jsonl').write_text(json.dumps({'jobId': '0-none-cccc'}) + '\n')
            result = self.run_replay(root)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('rows 1 evidence 2', result.stdout)


if __name__ == '__main__':
    unittest.main()
