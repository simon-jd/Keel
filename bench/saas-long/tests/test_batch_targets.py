"""The dry run and the resumable driver must use the real measurement targets."""
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]


class BatchTargetTests(unittest.TestCase):
    def test_both_targets_accept_a_finite_job_count_and_a_private_store(self):
        for name in ('matrix-run', 'bfcl-run'):
            with self.subTest(name=name):
                command = subprocess.check_output(
                    ['make', '-n', name, 'MATRIX_MAX_JOBS=1', 'MAX_JOBS=1',
                     'ARTIFACTS=/tmp/explicit-store', 'PROFILE=C0'],
                    cwd=ROOT, text=True)
                words = command.replace('\\\n', ' ').split()
                self.assertEqual(words[words.index('--max-jobs') + 1], '1')
                self.assertEqual(words[words.index('--artifacts') + 1], '/tmp/explicit-store')
                self.assertIn('scripts/gpu_run.py', words)
