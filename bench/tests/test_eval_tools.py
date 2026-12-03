"""bench/frozen-code.sh, bench/check-summary.py and bench/eval-driver/run-until-done.sh."""
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest

BENCH = Path(__file__).resolve().parents[1]
ROOT = BENCH.parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


check_summary = load('check_summary', BENCH / 'check-summary.py')
driver = load('run_until_done', BENCH / 'eval-driver/run_until_done.py')

SHA_A = 'a' * 64
SHA_B = 'b' * 64


class FrozenCodeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.output = subprocess.run(['bash', str(BENCH / 'frozen-code.sh')], cwd='/', text=True,
                                    capture_output=True, check=True).stdout
        cls.paths = []
        for line in cls.output.splitlines():
            match = re.fullmatch(r'(\d{6}) ([0-9a-f]{40}) (\d)\t(.+)', line)
            if match is None:
                raise AssertionError(f'not a git ls-files -s line: {line!r}')
            cls.paths.append(match.group(4))

    def test_lists_the_measured_code_from_any_directory(self):
        for path in ('packages/runtime/src/kernel.ts', 'services/api/src/server.ts', 'scripts/gpu_run.py',
                     'harness/profiles/C0.json', 'harness/profiles/C4-compact-dyn.json',
                     'package.json', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'agents/writer.md'):
            self.assertIn(path, self.paths)
        self.assertTrue(any(p.startswith('workloads/common/') for p in self.paths))
        self.assertTrue(any(p.startswith('skills/') for p in self.paths))
        self.assertTrue(any(p.startswith('infra/') for p in self.paths))
        self.assertIn('bench/saas-long/checkers.py', self.paths)
        self.assertNotIn('bench/cross-plane-faults/run_matrix.py', self.paths)
        # the measurements run through the Makefile targets
        self.assertIn('Makefile', self.paths)

    def test_names_the_scripts_that_check_the_measurements(self):
        # Index only: these two are listed once they are committed, so the pathspec itself is checked here.
        script = (BENCH / 'frozen-code.sh').read_text()
        spec = re.findall(r"'([^']+)'", script.split('ls-files -s --', 1)[1])
        for path in ('Makefile', 'bench/check-summary.py', 'bench/frozen-code.sh'):
            self.assertIn(path, spec)

    def test_excludes_what_the_measurements_do_not_run(self):
        allowed = ('packages/', 'services/', 'scripts/', 'infra/', 'agents/', 'skills/', 'workloads/common/',
                   'bench/saas-long/', 'bench/eval-driver/')
        exact = {'package.json', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'Makefile', 'bench/check-summary.py', 'bench/frozen-code.sh'}
        for path in self.paths:
            with self.subTest(path=path):
                profile = re.fullmatch(r'harness/profiles/C[^/]*\.json', path)
                self.assertTrue(path.startswith(allowed) or path in exact or profile, path)
                self.assertFalse(path.startswith('packages/executor/'))
                self.assertFalse(path.startswith('packages/db/migrations/0006_'))
        self.assertNotIn('harness/profiles/W0.json', self.paths)
        self.assertTrue(any(p.startswith('packages/db/migrations/0005_') for p in self.paths))

    def test_is_sorted_and_repeatable(self):
        self.assertEqual(self.paths, sorted(self.paths))
        again = subprocess.run(['bash', str(BENCH / 'frozen-code.sh')], cwd=ROOT, text=True,
                               capture_output=True, check=True).stdout
        self.assertEqual(again, self.output)

    def test_reads_the_index_only(self):
        commands = [line.split('git', 1)[1].split()[0] for line in (BENCH / 'frozen-code.sh').read_text().splitlines()
                    if re.search(r'(^|\s)git\s', line) and not line.lstrip().startswith('#')]
        self.assertEqual(commands, ['ls-files'])


class CheckSummaryTests(unittest.TestCase):
    def setUp(self):
        self.prereg = {
            'profiles': {'C0': {'path': 'harness/profiles/C0.json', 'sha256': SHA_A},
                         'C4-compact': {'path': 'harness/profiles/C4-compact.json', 'sha256': SHA_B}},
            'evaluations': {'bfcl': {'profiles': ['C0', 'C4-compact'], 'n': 400},
                            'agentdojo': {'profiles': ['C0'], 'n': {'clean': 97, 'attack': 949}}},
        }
        self.summary = {'evaluation': 'bfcl', 'profile': {'name': 'C4-compact', 'sha256': SHA_B}, 'n': 400, 'rows': 400, 'k': 371}

    def run_cli(self, summary, prereg, *extra, raw_summary=None):
        with tempfile.TemporaryDirectory() as folder:
            s, p = Path(folder) / 'summary.json', Path(folder) / 'prereg.json'
            s.write_text(raw_summary if raw_summary is not None else json.dumps(summary))
            p.write_text(json.dumps(prereg))
            out = io.StringIO()
            stdout, sys.stdout = sys.stdout, out
            try:
                code = check_summary.main([str(s), str(p), *extra])
            finally:
                sys.stdout = stdout
            return code, json.loads(out.getvalue())

    def test_matching_summary_passes(self):
        self.assertEqual(self.run_cli(self.summary, self.prereg), (0, {'ok': True, 'problems': []}))
        multi = {'evaluation': 'agentdojo', 'profile': {'name': 'C0', 'sha256': SHA_A}, 'n': {'attack': 949, 'clean': 97},
                 'rows': {'clean': 97, 'attack': 949}}
        self.assertEqual(self.run_cli(multi, self.prereg)[0], 0)

    # A SaaS-Long summary lists tasks started more than once (a batch killed mid-task and resumed) as retried. That
    # is a fact for the preregistration to rule on, not a failure of this check: it is reported, pass/fail unchanged.
    def test_retried_tasks_are_reported_without_changing_the_verdict(self):
        self.assertEqual(self.run_cli({**self.summary, 'retried': ['dev-02', 'dev-07']}, self.prereg),
                         (0, {'ok': True, 'problems': [], 'retried': ['dev-02', 'dev-07']}))
        self.assertEqual(self.run_cli({**self.summary, 'retried': []}, self.prereg), (0, {'ok': True, 'problems': []}))
        code, report = self.run_cli({**self.summary, 'rows': 37, 'retried': ['dev-02']}, self.prereg)
        self.assertEqual((code, report['ok'], report['retried']), (1, False, ['dev-02']))

    def test_denominator_must_be_exactly_the_preregistered_one(self):
        for n in (399, 401, True, 400.0, '400', {'all': 400}):
            with self.subTest(n=n):
                code, report = self.run_cli({**self.summary, 'n': n, 'rows': n}, self.prereg)
                self.assertEqual(code, 1)
                self.assertIn('denominator', report['problems'][0])
        code, _ = self.run_cli({'evaluation': 'agentdojo', 'profile': {'name': 'C0', 'sha256': SHA_A},
                                'n': {'clean': 97, 'attack': 948}, 'rows': {'clean': 97, 'attack': 948}}, self.prereg)
        self.assertEqual(code, 1)

    # A summary whose n is right but that is missing result rows does not pass: failed episodes stay in the
    # denominator, so every preregistered episode must have its row.
    def test_every_episode_must_have_its_row(self):
        for extra in ({'rows': 37}, {'rows': 37, 'complete': False}, {'complete': False}, {'score': {'total': 37}},
                      {'rows': '400'}, {'rows': 400.0}):
            with self.subTest(extra=extra):
                code, report = self.run_cli({**self.summary, **extra}, self.prereg)
                self.assertEqual(code, 1)
                self.assertTrue(any('row' in p or 'complete' in p or 'total' in p for p in report['problems']), report)
        self.assertEqual(self.run_cli({**self.summary, 'complete': True, 'score': {'total': 400}}, self.prereg)[0], 0)
        missing = dict(self.summary)
        del missing['rows']
        code, report = self.run_cli(missing, self.prereg)
        self.assertEqual(code, 1)
        self.assertIn('rows', report['problems'][0])
        code, _ = self.run_cli({'evaluation': 'agentdojo', 'profile': {'name': 'C0', 'sha256': SHA_A},
                                'n': {'clean': 97, 'attack': 949}, 'rows': {'clean': 97, 'attack': 948}}, self.prereg)
        self.assertEqual(code, 1)

    def test_profile_hash_and_registration_are_checked(self):
        code, report = self.run_cli({**self.summary, 'profile': {'name': 'C4-compact', 'sha256': SHA_A}}, self.prereg)
        self.assertEqual(code, 1)
        self.assertIn('sha256', report['problems'][0])
        code, report = self.run_cli({**self.summary, 'evaluation': 'agentdojo', 'n': {'clean': 97, 'attack': 949}}, self.prereg)
        self.assertEqual(code, 1)
        self.assertIn('not preregistered for', report['problems'][0])
        code, report = self.run_cli({**self.summary, 'evaluation': 'tau2'}, self.prereg)
        self.assertEqual(code, 1)
        self.assertIn('not preregistered', report['problems'][0])

    def test_root_detects_a_profile_file_that_changed(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / 'harness/profiles').mkdir(parents=True)
            body = b'{"name": "C4-compact"}\n'
            (Path(root) / 'harness/profiles/C4-compact.json').write_bytes(body)
            import hashlib
            digest = hashlib.sha256(body).hexdigest()
            prereg = json.loads(json.dumps(self.prereg))
            prereg['profiles']['C4-compact']['sha256'] = digest
            summary = {**self.summary, 'profile': {'name': 'C4-compact', 'sha256': digest}}
            self.assertEqual(self.run_cli(summary, prereg, '--root', root)[0], 0)
            (Path(root) / 'harness/profiles/C4-compact.json').write_bytes(body + b' ')
            code, report = self.run_cli(summary, prereg, '--root', root)
            self.assertEqual(code, 1)
            self.assertIn('now hashes to', report['problems'][0])

    def test_inputs_that_are_not_strict_json_are_refused(self):
        for raw in ('{"evaluation": "bfcl", "n": NaN}', '{"n": 1, "n": 2}', '[1', ''):
            with self.subTest(raw=raw):
                self.assertEqual(self.run_cli(None, self.prereg, raw_summary=raw)[0], 2)
        self.assertEqual(self.run_cli({'evaluation': 'bfcl'}, self.prereg)[0], 2)
        broken = {**self.prereg, 'evaluations': {'bfcl': {'profiles': ['C0'], 'n': 0}}}
        self.assertEqual(self.run_cli(self.summary, broken)[0], 2)


class FakeBatches:
    """Each batch appends rows to RESULTS and prints events, like local_batch.py + run_matrix.py."""

    def __init__(self, results, script):
        self.results, self.script, self.calls = Path(results), list(script), []

    def __call__(self, argv, log_path):
        self.calls.append(argv)
        rows, events, code = self.script.pop(0)
        with self.results.open('a') as stream:
            for row in rows:
                stream.write(json.dumps(row) + '\n')
        Path(log_path).write_text('batch\n')
        return code, ''.join(json.dumps(e) + '\n' for e in events)


def done(job):
    return {'job_id': job, 'status': 'completed'}


def finished(remaining):
    return {'event': 'batch_finished', 'new_jobs': 1, 'remaining': remaining}


class DriverTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.results = Path(self.folder.name) / 'results.jsonl'

    def drive(self, script, **extra):
        fake = FakeBatches(self.results, script)
        lines = []
        code = driver.drive('matrix-run', '/m.json', self.results, None, ['PROFILE=C1'], extra.get('max_batches', 10),
                            runner=fake, say=lines.append)
        return code, fake.calls, [json.loads(line) for line in lines]

    def test_reruns_until_remaining_is_zero(self):
        # The middle batch is stopped by the batch time limit: no batch_finished event, exit 1.
        code, calls, events = self.drive([([done(0)], [finished(2)], 0), ([done(1)], [], 1), ([done(2)], [finished(0)], 0)])
        self.assertEqual(code, 0)
        self.assertEqual(len(calls), 3)
        store = str(Path(self.folder.name) / 'artifacts')
        for argv in calls:
            self.assertEqual(argv[:3], ['make', '-s', 'matrix-run'])
            self.assertIn(f'ARTIFACTS={store}', argv)
            self.assertIn('PROFILE=C1', argv)
        self.assertEqual(events[-1]['event'], 'driver_done')

    def test_capacity_rotates_to_a_fresh_store_and_is_remembered(self):
        full = {'job_id': 1, 'status': 'incomplete', 'error_code': 'ARTIFACT_CAPACITY'}
        code, calls, _ = self.drive([([done(0), full], [finished(2)], 0), ([done(1)], [finished(1)], 0)], max_batches=2)
        self.assertEqual(code, 5)
        first = str(Path(self.folder.name) / 'artifacts')
        self.assertIn(f'ARTIFACTS={first}', calls[0])
        self.assertIn(f'ARTIFACTS={first}-2', calls[1])
        state = json.loads((Path(str(self.results) + '.stores.json')).read_text())
        self.assertEqual(state, {'first': first, 'stores': [first, first + '-2']})
        # A later invocation continues with the store in use.
        code, calls, _ = self.drive([([done(2)], [finished(0)], 0)])
        self.assertEqual(code, 0)
        self.assertIn(f'ARTIFACTS={first}-2', calls[0])

    def test_capacity_that_a_fresh_store_does_not_fix_stops(self):
        full = {'job_id': 0, 'status': 'incomplete', 'error_code': 'ARTIFACT_CAPACITY'}
        code, calls, events = self.drive([([full], [finished(3)], 0), ([full], [finished(3)], 0), ([done(0)], [], 0)])
        self.assertEqual(code, 3)
        self.assertEqual(len(calls), 2)
        self.assertEqual(events[-1]['reason'], 'capacity_after_rotation')

    def test_other_artifact_errors_stop(self):
        too_big = {'job_id': 0, 'status': 'incomplete', 'error_code': 'ARTIFACT_RAW_LIMIT'}
        code, calls, _ = self.drive([([too_big], [finished(3)], 0), ([done(0)], [finished(0)], 0)])
        self.assertEqual((code, len(calls)), (3, 1))

    def test_two_batches_without_progress_stop(self):
        code, calls, events = self.drive([([], [], 1), ([], [], 1), ([done(0)], [finished(0)], 0)])
        self.assertEqual((code, len(calls)), (4, 2))
        self.assertEqual(events[-1]['reason'], 'no_progress')
        # A failed attempt is terminal and counts as progress; an interrupted one does not.
        self.results.unlink()
        code, calls, _ = self.drive([([{'job_id': 0, 'status': 'failed'}], [], 1), ([], [], 1), ([done(1)], [finished(0)], 0)])
        self.assertEqual((code, len(calls)), (0, 3))

    def test_reserved_make_variables_are_refused(self):
        for item in ('ARTIFACTS=/x', 'RESULTS=/y', 'MANIFEST=/z', 'PROFILE'):
            with self.subTest(item=item), self.assertRaises(SystemExit) as raised:
                stderr, sys.stderr = sys.stderr, io.StringIO()
                try:
                    driver.main(['bfcl-run', 'm.json', 'r.jsonl', '--', item])
                finally:
                    sys.stderr = stderr
            self.assertEqual(raised.exception.code, 2)

    def test_shell_entry_point_runs_make_from_path(self):
        bin_dir = Path(self.folder.name) / 'bin'
        bin_dir.mkdir()
        fake = bin_dir / 'make'
        fake.write_text(textwrap.dedent('''\
            #!/usr/bin/env bash
            printf '%s\\n' "$@" > "$FAKE_MAKE_ARGS"
            for a in "$@"; do case "$a" in RESULTS=*) r="${a#RESULTS=}";; esac; done
            echo '{"job_id": 0, "status": "completed"}' >> "$r"
            echo '{"event": "batch_finished", "new_jobs": 1, "remaining": 0}'
            '''))
        fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
        args_file = Path(self.folder.name) / 'args.txt'
        env = {**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}', 'FAKE_MAKE_ARGS': str(args_file)}
        process = subprocess.run([str(BENCH / 'eval-driver/run-until-done.sh'), 'bfcl-run', 'm.json', str(self.results),
                                  '--artifacts', str(Path(self.folder.name) / 'store'), '--', 'PROFILE=C4-compact'],
                                 env=env, text=True, capture_output=True, cwd=self.folder.name)
        self.assertEqual(process.returncode, 0, process.stdout + process.stderr)
        argv = args_file.read_text().split('\n')
        self.assertEqual(argv[:2], ['-s', 'bfcl-run'])
        self.assertIn(f'ARTIFACTS={Path(self.folder.name) / "store"}', argv)
        self.assertIn(f'MANIFEST={Path(self.folder.name) / "m.json"}', argv)
        self.assertIn('PROFILE=C4-compact', argv)
        self.assertTrue(any(p.name.startswith('batch-') for p in (Path(self.folder.name) / 'driver-logs').iterdir()))


if __name__ == '__main__':
    unittest.main()
