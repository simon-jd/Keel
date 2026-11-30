"""Keep local step-comparison batches isolated by the published configuration."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import gzip
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

ADAPTERS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ADAPTERS))

import profile_database
import provenance
import run_matrix
import security_matrix
from test_security_full import IDENTITY, MODEL, selectors


def binding(profile):
    path = ADAPTERS.parents[1] / 'harness' / 'profiles' / (profile + '.json')
    return {'name': profile, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}


class DatabaseAdmissionTests(unittest.TestCase):
    def test_database_has_a_counted_hard_limit_and_removes_its_volume(self):
        calls = []

        def run(command, **kwargs):
            from subprocess import CompletedProcess
            calls.append(command)
            return CompletedProcess(command, 0, '127.0.0.1:54321\n', '')

        with patch.object(profile_database.subprocess, 'run', side_effect=run):
            profile_database.start_profile_database(ADAPTERS.parents[1])
            profile_database.stop_profile_database()
        start = next(command for command in calls if command[:2] == ['docker', 'run'])
        self.assertIn('project=holdfast', start)
        self.assertIn('--memory', start)
        self.assertEqual(start[start.index('--memory') + 1], '512m')
        self.assertTrue('--rm' in start or '-v' in calls[-1])


    def test_migrations_wait_for_a_query_on_the_final_tcp_database(self):
        from subprocess import CompletedProcess
        attempts = []
        def run(command, **kwargs):
            if 'psql' in command and '-c' in command:
                for flag, value in [('-h', '127.0.0.1'), ('-d', 'holdfast'), ('-U', 'postgres')]:
                    self.assertEqual(command[command.index(flag) + 1], value)
                self.assertEqual(command[command.index('-c') + 1].upper(), 'SELECT 1')
                attempts.append('query')
                return CompletedProcess(command, int(len(attempts) < 3), '', '')
            if kwargs.get('input'):
                self.assertGreaterEqual(len(attempts), 3)
            return CompletedProcess(command, 0, '127.0.0.1:54321', '')
        with patch.object(profile_database.subprocess, 'run', side_effect=run), patch.object(profile_database.time, 'sleep'):
            profile_database.start_profile_database(ADAPTERS.parents[1])
        self.assertEqual(len(attempts), 3)

    def test_interrupted_migrations_release_the_owned_database(self):
        with patch.object(profile_database, 'stop_profile_database') as stop, \
                patch.object(profile_database.subprocess, 'run') as docker, \
                patch.object(profile_database, '_published_port', return_value='54321'), \
                patch.object(profile_database, '_apply_migrations', side_effect=KeyboardInterrupt):
            docker.return_value.returncode = 0
            with self.assertRaises(KeyboardInterrupt):
                profile_database.start_profile_database(ADAPTERS.parents[1])
            self.assertEqual(stop.call_count, 2)


class BatchProfileTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.directory = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.stack.enter_context(patch.object(provenance, 'execution_identity', return_value=IDENTITY))
        self.stack.enter_context(patch.object(run_matrix, 'execution_identity', return_value=IDENTITY))
        self.stack.enter_context(patch.object(security_matrix, 'execution_identity', return_value=IDENTITY))

    def matrix_manifest(self, profile=None, count=0):
        target = self.directory / f'matrix-{profile}-{count}.json'
        argv = ['run_matrix.py', 'prepare', str(target), '--per-domain', '0', '--bfcl-count', str(count)]
        if profile is not None:
            argv += ['--profile', profile]
        with patch.object(sys, 'argv', argv):
            runpy.run_module('run_matrix', run_name='__main__')
        return target

    def full_manifest(self, profile=None):
        target = self.directory / f'full-{profile}.json.gz'
        spec = {'model': MODEL, 'selectors': selectors()[:1], 'policies': ['all-prov'],
                'policy_cases': {'all-prov': None}, 'per_job_requests': 8}
        argv = ['security_matrix.py', 'prepare-full', '--input', str(self.directory / 'spec.json'),
                '--output', str(target)]
        if profile is not None:
            argv += ['--profile', profile]
            spec['profile'] = profile
        (self.directory / 'spec.json').write_text(json.dumps(spec))
        with patch.object(sys, 'argv', argv):
            security_matrix.main()
        with gzip.open(target, 'rt') as stream:
            return json.load(stream)

    def test_prepare_binds_the_exact_file_for_both_targets(self):
        for create in [lambda p: json.loads(self.matrix_manifest(p).read_text()), self.full_manifest]:
            with self.subTest(create=create):
                first, second, legacy = [create(name) for name in ('C1', 'C2', None)]
                self.assertEqual(first['profile'], binding('C1'))
                self.assertEqual(second['profile'], binding('C2'))
                self.assertEqual(first['jobs'], second['jobs'])
                self.assertNotIn('profile', legacy)
                with self.assertRaisesRegex(ValueError, 'PROFILE'):
                    create('unknown-profile')

    def test_matrix_rejects_mismatch_missing_identity_and_drift_before_output(self):
        path = self.matrix_manifest('C1', count=1)
        legacy = self.matrix_manifest(count=1)
        results = self.directory / 'results.jsonl'
        with patch.object(run_matrix, 'MatrixClient') as client:
            for candidate, actual in [(path, 'C2'), (path, None), (legacy, 'C1')]:
                with self.subTest(actual=actual), self.assertRaisesRegex(ValueError, 'PROFILE'):
                    run_matrix.run(candidate, results, 1, profile=actual)
            changed = json.loads(path.read_text())
            changed['profile'] = {'name': 'C1', 'sha256': '0' * 64}
            path.write_text(json.dumps(changed))
            with self.assertRaisesRegex(ValueError, 'PROFILE'):
                run_matrix.run(path, results, 1, profile='C1')
            client.assert_not_called()
            self.assertFalse(results.exists())

    def test_matrix_rows_carry_the_binding_and_validate_it_on_resume(self):
        path = self.matrix_manifest('C1', count=1)
        result = self.directory / 'matrix-rows.jsonl'
        manifest = json.loads(path.read_text())
        # The finite host normally supplies this transient local token.
        (self.directory / '.secrets').mkdir()
        (self.directory / '.secrets' / 'benchmark-token').write_text('fixture-only')
        plan = run_matrix.released_plan()
        with patch.object(run_matrix, 'ROOT', self.directory), patch.object(run_matrix, 'released_plan', return_value=plan), \
                patch.object(run_matrix, 'run_bfcl', return_value={'success': True, 'reward': 1}), \
                patch('artifacts.current_disk_usage', return_value=0):
            run_matrix.run(path, result, 1, self.directory / 'artifacts', 'C1')
        row = json.loads(result.read_text())
        self.assertEqual(row['profile'], binding('C1'))
        self.assertEqual(provenance.validate_resume(manifest, [row])[0], {0})
        for wrong in [{**row, 'profile': binding('C2')}, {k: v for k,v in row.items() if k != 'profile'}]:
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                provenance.validate_resume(manifest, [wrong])

    def test_profile_file_changed_during_a_job_cannot_label_a_result(self):
        manifest = self.full_manifest('C1')
        path = self.directory / 'harness' / 'profiles' / 'C1.json'
        path.parent.mkdir(parents=True)
        source = ADAPTERS.parents[1] / 'harness' / 'profiles' / 'C1.json'
        path.write_bytes(source.read_bytes())
        def change_profile(*args, **kwargs):
            path.write_bytes(path.read_bytes() + b'\n')
            return {'jobId': manifest['jobs'][0]['jobId']}

        out = self.directory / 'changed'
        with patch.object(provenance, 'ROOT', self.directory), ThreadPoolExecutor(1) as executor:
            with self.assertRaisesRegex(ValueError, 'PROFILE_MANIFEST_DRIFT'):
                security_matrix.run_full(manifest, endpoint='fixture', token='fixture', output=out, workers=1,
                    deadline_seconds=10, profile='C1', executor=executor, execute=change_profile)
        self.assertEqual((out / 'rows.jsonl').read_bytes(), b'')
        self.assertFalse(list(out.glob('run-*.json')))

    def test_full_resume_checks_even_a_completed_or_foreign_row(self):
        manifest = self.full_manifest('C1')
        second = self.full_manifest('C2')
        old = self.full_manifest()
        out = self.directory / 'results'
        calls = []
        def execute(meta, case, job, endpoint, token, directory, profile=None):
            calls.append(profile)
            return {**job, 'manifestHash': meta['manifestHash'], 'status': 'completed'}

        def run(candidate, name):
            with ThreadPoolExecutor(1) as executor:
                return security_matrix.run_full(candidate, endpoint='fixture', token='fixture', output=out,
                    workers=1, deadline_seconds=10, profile=name, executor=executor, execute=execute)

        for candidate, actual in [(manifest, 'C2'), (manifest, None), (old, 'C1')]:
            with self.assertRaisesRegex(ValueError, 'PROFILE'):
                run(candidate, actual)
        self.assertFalse(out.exists())
        self.assertEqual(run(manifest, 'C1')['completedThisBatch'], 1)
        rows = out / 'rows.jsonl'
        original = rows.read_bytes()
        self.assertEqual(json.loads(original)['profile'], binding('C1'))
        self.assertEqual(run(manifest, 'C1')['completedThisBatch'], 0)
        for candidate, name in [(second, 'C2'), (old, None)]:
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                run(candidate, name)
            self.assertEqual(rows.read_bytes(), original)
        self.assertEqual(calls, ['C1'])

    def copy_profile(self, name='C1'):
        source = ADAPTERS.parents[1] / 'harness' / 'profiles' / (name + '.json')
        path = self.directory / 'harness' / 'profiles' / source.name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(source.read_bytes())
        return path

    def test_rejects_unpublished_file_and_host_invalid_document_at_prepare_and_dispatch(self):
        manifest = self.full_manifest('C1')
        path = self.copy_profile()
        original = json.loads(path.read_text())
        foreign = path.with_name('ReviewOnly.json')
        foreign.write_text(json.dumps({**original, 'name': 'ReviewOnly'}))
        valid_profile = manifest['profile']
        with patch.object(provenance, 'ROOT', self.directory), patch.object(security_matrix, '_spawn_executor') as spawn:
            for name, document in [('ReviewOnly', json.loads(foreign.read_text())),
                                   ('C1', {'name': 'C1', 'hooks': original['hooks']}),
                                   ('C1', {**original, 'budget': {'modelCalls': True, 'toolCalls': 1}}),
                                   ('C1', {**original, 'extra': False})]:
                with self.subTest(name=name, keys=list(document)):
                    selected = path if name == 'C1' else foreign
                    selected.write_text(json.dumps(document))
                    (self.directory / f'matrix-{name}-0.json').unlink(missing_ok=True)
                    with self.assertRaisesRegex(ValueError, 'PROFILE'):
                        self.matrix_manifest(name)
                    candidate = {**manifest, 'profile': {**valid_profile, 'name': name,
                                 'sha256': hashlib.sha256(selected.read_bytes()).hexdigest()}}
                    candidate['bindingHash'] = security_matrix.digest(security_matrix._full_body(candidate))
                    with self.assertRaisesRegex(ValueError, 'PROFILE'):
                        security_matrix.run_full(candidate, profile=name, output=self.directory / 'results',
                            endpoint='fixture', token='fixture', workers=1, deadline_seconds=1)
            spawn.assert_not_called()

    def run_fixture(self, manifest, out, **kwargs):
        with ThreadPoolExecutor(1) as executor:
            return security_matrix.run_full(manifest, profile=manifest['profile']['name'], output=out, workers=1,
                deadline_seconds=20, endpoint='http://127.0.0.1:1', token='fixture', executor=executor, **kwargs)

    @staticmethod
    def clean_reply(client, **kwargs):
        agent = client.client
        agent.calls = 1
        agent.records.append({'call_id': agent.run_id + ':1', 'accounting': {
            'model': MODEL['name'], 'provider': MODEL['provider'], 'costStatus': 'known', 'costUsd': 0}})
        return {'utility': True, 'messages': []}

    def test_real_worker_publishes_identical_bound_success_and_failure_rows(self):
        manifest = self.full_manifest('C1')
        for status, reply in [('completed', self.clean_reply), ('failed', ValueError('OFFLINE_FIXTURE'))]:
            out = self.directory / status
            with self.subTest(status=status), patch('agentdojo_agent.run_agentdojo_case', side_effect=reply) as case:
                self.run_fixture(manifest, out)
                stored, = out.glob('jobs/*/evidence.json.gz')
                with gzip.open(stored, 'rt') as stream:
                    raw_row = json.load(stream)['row']
                row = json.loads((out / 'rows.jsonl').read_text())
                self.assertEqual(raw_row, row)
                self.assertEqual((row['status'], row['profile']), (status, binding('C1')))
                self.assertEqual(self.run_fixture(manifest, out)['submitted'], 0)
                case.assert_called_once()

    def test_real_worker_drift_leaves_no_published_result_and_keeps_directory_ownership(self):
        first, second = self.full_manifest('C1'), self.full_manifest('C2')
        path = self.copy_profile()
        self.copy_profile('C2')
        out = self.directory / 'interrupted'
        def change(client, **kwargs):
            path.write_bytes(path.read_bytes() + b'\n')
            return self.clean_reply(client)
        with patch.object(provenance, 'ROOT', self.directory), patch('agentdojo_agent.run_agentdojo_case', side_effect=change) as case:
            with self.assertRaisesRegex(ValueError, 'PROFILE'):
                self.run_fixture(first, out)
            self.assertFalse(list(out.glob('jobs/*/evidence.json.gz')))
            self.assertEqual((out / 'rows.jsonl').read_bytes(), b'')
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                self.run_fixture(second, out)
            case.assert_called_once()

    def test_reconciles_raw_only_legacy_directory_without_a_second_execution(self):
        manifest, other = self.full_manifest('C1'), self.full_manifest('C2')
        out = self.directory / 'legacy'
        with patch('agentdojo_agent.run_agentdojo_case', side_effect=self.clean_reply) as case:
            self.run_fixture(manifest, out)
            original = (out / 'rows.jsonl').read_bytes()
            # Recreate the old layout at the interruption between the gzip and JSONL writes.
            for path in out.iterdir():
                if path.is_file():
                    path.unlink()
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                self.run_fixture(other, out)
            self.assertEqual(self.run_fixture(manifest, out)['submitted'], 0)
            self.assertEqual((out / 'rows.jsonl').read_bytes(), original)
            self.assertEqual(len(list(out.glob('jobs/*/evidence.json.gz'))), 1)
            case.assert_called_once()

    def test_rejects_wrong_summary_profile_and_every_changed_job_field(self):
        manifest = self.full_manifest('C1')
        out = self.directory / 'validation'
        with patch('agentdojo_agent.run_agentdojo_case', side_effect=self.clean_reply) as case:
            self.run_fixture(manifest, out)
            summary = out / 'run-1.json'
            saved = summary.read_bytes()
            summary.write_text(json.dumps({**json.loads(saved), 'profile': binding('C2')}))
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                self.run_fixture(manifest, out)
            summary.write_bytes(saved)
            rows = out / 'rows.jsonl'
            original = json.loads(rows.read_text())
            for field in [*manifest['jobs'][0], 'status']:
                for candidate in [{k: v for k, v in original.items() if k != field},
                                  {**original, field: False if field == 'caseIndex' else 'wrong'}]:
                    with self.subTest(field=field), self.assertRaisesRegex(ValueError, 'DRIFT'):
                        rows.write_text(json.dumps(candidate) + '\n')
                        self.run_fixture(manifest, out)
            case.assert_called_once()

    def test_only_repairs_a_torn_row_proven_by_the_durable_evidence(self):
        manifest = self.full_manifest('C1')
        out = self.directory / 'torn'
        with patch('agentdojo_agent.run_agentdojo_case', side_effect=self.clean_reply) as case:
            self.run_fixture(manifest, out)
            rows = out / 'rows.jsonl'
            original = rows.read_bytes()
            for cut in [1, len(original) // 2, len(original) - 1]:
                with self.subTest(cut=cut):
                    rows.write_bytes(original[:cut])
                    self.assertEqual(self.run_fixture(manifest, out)['submitted'], 0)
                    self.assertEqual(rows.read_bytes(), original)
            rows.write_bytes(b'{"suite":"foreign')
            with self.assertRaises(ValueError):
                self.run_fixture(manifest, out)
            self.assertEqual(rows.read_bytes(), b'{"suite":"foreign')
            case.assert_called_once()

    def test_unclaimed_journal_with_explicit_profile_rejects_a_legacy_resume(self):
        manifest = self.full_manifest()
        for name in ('agent-transport.json', 'agent-transport.pending'):
            with self.subTest(journal=name):
                out = self.directory / name
                host = out / 'jobs/0-old/host'
                host.mkdir(parents=True)
                journal = host / name
                journal.write_text(json.dumps({'calls': 1, 'records': [], 'pending': None,
                    'exchanges': [{'request': {'profile': 'C1'}}]}))
                with patch.object(security_matrix, '_spawn_executor', side_effect=AssertionError('unexpected dispatch')) as spawn:
                    with self.assertRaisesRegex(ValueError, 'DRIFT'):
                        security_matrix.run_full(manifest, output=out, endpoint='fixture', token='fixture',
                            workers=1, deadline_seconds=5)
                    spawn.assert_not_called()
                self.assertFalse((out / 'batch-identity.json').exists())

    def test_failed_worker_retains_receipt_and_unconfirmed_request(self):
        import defense_report
        manifest = self.full_manifest('C1')
        out = self.directory / 'failed-worker'
        received = {'call_id': 'test:1', 'accounting': {'costUsd': 0.1}}
        journal = {'runId': 'test', 'calls': 1, 'records': [received],
                   'exchanges': [{'request': {'call_id': 'test:1', 'profile': 'C1'},
                                  'response': {'usage': {'input': 4, 'output': 1}}}],
                   'pending': {'callId': 'test:2', 'messages': [], 'tools': []}}
        def interrupted(meta, case, job, endpoint, token, directory, profile):
            host = Path(directory) / 'host'
            host.mkdir(parents=True)
            (host / 'agent-transport.json').write_text(json.dumps(journal))
            raise RuntimeError('interrupted')
        summary = self.run_fixture(manifest, out, execute=interrupted)
        row = json.loads((out / 'rows.jsonl').read_bytes())
        raw = json.loads(gzip.decompress(next(out.glob('jobs/*/evidence.json.gz')).read_bytes()))
        self.assertEqual((summary['completed'], row['status'], raw['records']), (1, 'failed', [received]))
        self.assertEqual(raw['transportSnapshots']['agent-transport.json'], journal)
        self.assertEqual(raw['usage'], [{'input': 4, 'output': 1}])
        self.assertEqual((row['calls'], row['pendingCallId']), (1, 'test:2'))
        self.assertEqual(defense_report.cost([row])['inputTokensPerEpisode'], 4)
        self.assertEqual(self.run_fixture(manifest, out)['submitted'], 0)

    def test_completed_batch_needs_evidence_and_a_supported_summary(self):
        manifest = self.full_manifest('C1')
        for remove_rows in (False, True):
            out = self.directory / str(remove_rows)
            with self.subTest(remove_rows=remove_rows), patch('agentdojo_agent.run_agentdojo_case', side_effect=self.clean_reply) as case:
                self.run_fixture(manifest, out)
                next(out.glob('jobs/*/evidence.json.gz')).unlink()
                if remove_rows:
                    (out / 'rows.jsonl').unlink()
                with self.assertRaisesRegex(ValueError, 'DRIFT'):
                    self.run_fixture(manifest, out)
                self.assertFalse((out / 'run-2.json').exists())
                case.assert_called_once()

    def matrix_job_fixture(self, count=1):
        import artifacts
        first, second = (self.matrix_manifest(arm, count=count) for arm in ('C1', 'C2'))
        path = self.copy_profile()
        self.copy_profile('C2')
        (self.directory / '.secrets').mkdir()
        (self.directory / '.secrets/benchmark-token').write_text('fixture-only')
        plan = run_matrix.released_plan()
        self.stack.enter_context(patch.object(run_matrix, 'released_plan', return_value=plan))
        self.stack.enter_context(patch.object(run_matrix, 'ROOT', self.directory))
        self.stack.enter_context(patch.object(provenance, 'ROOT', self.directory))
        self.stack.enter_context(patch.object(artifacts, 'current_disk_usage', return_value=0))
        job = self.stack.enter_context(patch.object(run_matrix, 'run_bfcl', return_value={'reward': 1, 'success': True}))
        return first, second, path, job

    def test_matrix_rechecks_profile_after_disk_admission_and_before_append(self):
        import artifacts
        first, _, path, _ = self.matrix_job_fixture()
        original = path.read_bytes()
        def drift():
            path.write_bytes(original + b'\n')
            return 0
        rows = self.directory / 'rows.jsonl'
        store = self.directory / 'artifacts'
        with patch.object(artifacts, 'current_disk_usage', side_effect=drift):
            with self.assertRaisesRegex(ValueError, 'PROFILE'):
                run_matrix.run(first, rows, 1, store, 'C1')
        self.assertFalse(list(store.glob('*.json.gz')))
        self.assertFalse(rows.exists() and rows.read_bytes())

    def test_matrix_recovers_published_attempt_with_a_rotated_shared_store(self):
        first, second, _, job = self.matrix_job_fixture()
        rows = self.directory / 'rows.jsonl'
        store = self.directory / 'artifacts'
        rotated = self.directory / 'rotated'
        original = run_matrix.ArtifactStore.write
        class Interrupted(BaseException):
            pass
        def interrupted(*args, **kwargs):
            original(*args, **kwargs)
            raise Interrupted
        with patch.object(run_matrix.ArtifactStore, 'write', interrupted), self.assertRaises(Interrupted):
            run_matrix.run(first, rows, 1, store, 'C1')
        with self.assertRaisesRegex(ValueError, 'DRIFT'):
            run_matrix.run(second, rows, 1, rotated, 'C2')
        run_matrix.run(first, rows, 1, rotated, 'C1')
        job.assert_called_once()
        row = json.loads(rows.read_bytes())
        archive = store / row['artifact']['file']
        self.assertEqual(row['artifact']['sha256'], hashlib.sha256(archive.read_bytes()).hexdigest())
        self.assertEqual(json.loads(gzip.decompress(archive.read_bytes()))['metadata']['run_id'], row['run_id'])
        # Another logical results file may use that same store independently.
        run_matrix.run(second, self.directory / 'other.jsonl', 1, store, 'C2')
        self.assertEqual(len(list(store.glob('*.json.gz'))), 2)

    def test_matrix_drift_after_gzip_publication_blocks_jsonl_and_recovers_matching_prefix(self):
        first, _, path, job = self.matrix_job_fixture()
        original_profile = path.read_bytes()
        rows = self.directory / 'rows.jsonl'
        store = self.directory / 'artifacts'
        promote = run_matrix.promote_artifact
        def change_after_publish(*args):
            promote(*args)
            path.write_bytes(original_profile + b'\n')
        with patch.object(run_matrix, 'promote_artifact', change_after_publish):
            with self.assertRaisesRegex(ValueError, 'PROFILE'):
                run_matrix.run(first, rows, 1, store, 'C1')
        self.assertEqual(rows.read_bytes(), b'')
        archive, = store.glob('*.json.gz')
        path.write_bytes(original_profile)
        rows.write_bytes(b'{"job_id":99')
        with self.assertRaisesRegex(ValueError, 'EVIDENCE_DRIFT'):
            run_matrix.run(first, rows, 1, store, 'C1')
        self.assertEqual(rows.read_bytes(), b'{"job_id":99')
        rows.write_bytes(b'{"benchmark": "bf')
        run_matrix.run(first, rows, 1, store, 'C1')
        row = json.loads(rows.read_bytes())
        self.assertEqual(row['artifact']['file'], archive.name)
        self.assertEqual(row['status'], 'completed')
        job.assert_called_once()

    def test_matrix_capacity_attempt_survives_store_rotation(self):
        first, _, _, job = self.matrix_job_fixture()
        rows = self.directory / 'rows.jsonl'
        store = self.directory / 'full'
        store.mkdir()
        with (store / 'prior-artifact').open('wb') as stream:
            stream.truncate(64_000_000)
        run_matrix.run(first, rows, 1, store, 'C1')
        initial = json.loads(rows.read_bytes())
        self.assertEqual((initial['attempt'], initial['status'], initial['error_code']),
                         (1, 'incomplete', 'ARTIFACT_CAPACITY'))
        self.assertFalse(list(store.glob('*.json.gz')))
        # Interrupt the JSONL append of the capacity-limited attempt itself.
        rows.write_bytes(rows.read_bytes()[:32])
        store.rename(self.directory / 'archive')
        rotated = self.directory / 'rotated'
        run_matrix.run(first, rows, 1, rotated, 'C1')
        attempts = [json.loads(line) for line in rows.read_bytes().splitlines()]
        self.assertEqual(attempts[0], initial)
        self.assertEqual((attempts[1]['attempt'], attempts[1]['status']), (2, 'completed'))
        self.assertEqual(job.call_count, 2)

    def test_unclaimed_first_pending_call_cannot_be_attributed_to_a_legacy_batch(self):
        manifest = self.full_manifest()
        out = self.directory / 'legacy'
        host = out / 'jobs/0-old/host'
        host.mkdir(parents=True)
        journal = {'calls': 0, 'records': [], 'exchanges': [],
                   'pending': {'callId': 'old:1', 'messages': [], 'tools': []}}
        (host / 'agent-transport.json').write_text(json.dumps(journal))
        with patch.object(security_matrix, '_spawn_executor', side_effect=AssertionError('unexpected dispatch')):
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                security_matrix.run_full(manifest, output=out, endpoint='fixture', token='fixture',
                                         workers=1, deadline_seconds=5)
        self.assertFalse((out / 'batch-identity.json').exists())

    def test_aliases_cannot_claim_a_published_matrix_attempt(self):
        first, second, _, job = self.matrix_job_fixture()
        rows = self.directory / 'rows.jsonl'
        store = self.directory / 'store'
        with patch.object(run_matrix.MatrixResults, 'append', side_effect=InterruptedError), self.assertRaises(InterruptedError):
            run_matrix.run(first, rows, 1, store, 'C1')
        for kind in ('symlink', 'hardlink'):
            alias = self.directory / kind
            if kind == 'symlink':
                alias.symlink_to(rows)
            else:
                os.link(rows, alias)
            with self.subTest(kind=kind), self.assertRaisesRegex(ValueError, 'DRIFT'):
                run_matrix.run(second, alias, 1, store, 'C2')
            self.assertFalse(alias.with_suffix('.batch.json').exists())
        run_matrix.run(first, rows, 1, store, 'C1')
        self.assertEqual(json.loads(rows.read_bytes())['profile'], binding('C1'))
        job.assert_called_once()

    def test_pre_rename_gzip_recovers_and_partial_attempt_retains_receipts(self):
        first, _, _, job = self.matrix_job_fixture()
        def evaluate(item, client, variant):
            client.calls = 1
            client.records.append({'call_id': client.run_id + ':1', 'accounting': {'costStatus': 'known', 'costUsd': 0}})
            return {'success': True, 'reward': 1}
        job.side_effect = evaluate
        for partial in (False, True):
            out = self.directory / str(partial)
            out.mkdir()
            rows, store = out / 'rows', out / 'store'
            def copy_before_rename(src, dst):
                # Recreate the bytes a killed compressor leaves before its final rename.
                data = Path(src).read_bytes()
                self.assertEqual(json.loads(gzip.decompress(data))['metadata']['status'], 'completed')
                saved.append((Path(src), data if not partial else data[:len(data)//2]))
                raise InterruptedError
            with self.subTest(partial=partial):
                saved = []
                with patch.object(os, 'rename', copy_before_rename), self.assertRaises(InterruptedError):
                    run_matrix.run(first, rows, 1, store, 'C1')
                temporary, data = saved[0]
                temporary.write_bytes(data)
                count = job.call_count
                run_matrix.run(first, rows, 0, store, 'C1')
                row = json.loads(rows.read_bytes())
                self.assertEqual(row['run_id'], temporary.stem)
                self.assertEqual(row['calls'][0]['call_id'], temporary.stem + ':1')
                self.assertEqual(row['status'], 'incomplete' if partial else 'completed')
                self.assertEqual(job.call_count, count)
                run_matrix.run(first, rows, 1, store, 'C1')
                attempts = [json.loads(line)['attempt'] for line in rows.read_bytes().splitlines()]
                self.assertEqual(attempts, [1, 2] if partial else [1])

    def test_full_recovers_pre_link_gzip_only_with_matching_transport(self):
        manifest = self.full_manifest('C1')
        out = self.directory / 'out'
        with patch('agentdojo_agent.run_agentdojo_case', side_effect=self.clean_reply) as case:
            self.run_fixture(manifest, out)
            rows = out / 'rows.jsonl'
            data = rows.read_bytes()
            rows.write_bytes(b'')
            (out / 'run-1.json').unlink()
            final, = out.glob('jobs/*/evidence.json.gz')
            staged = final.with_name('.pending-interrupted')
            final.rename(staged)
            payload = json.loads(gzip.decompress(staged.read_bytes()))
            journal = final.parent / 'host/agent-transport.json'
            expected = {'exchanges': [], 'records': payload['records'], 'pending': None, 'calls': 1}
            payload['transportSnapshots'][journal.name] = expected
            staged.write_bytes(security_matrix.compress_evidence(payload))
            journal.write_text(json.dumps({**expected, 'calls': 2}))
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                self.run_fixture(manifest, out)
            self.assertFalse(final.exists())
            journal.write_text(json.dumps(expected))
            self.assertEqual(self.run_fixture(manifest, out)['submitted'], 0)
            self.assertEqual(data, rows.read_bytes())
            self.assertTrue(final.is_file())
            self.assertFalse(staged.exists())
            case.assert_called_once()

    def test_resume_verifies_scores_and_archives_for_all_profiled_rows(self):
        first, _, _, job = self.matrix_job_fixture(count=2)
        rows = self.directory / 'rows.jsonl'
        store = self.directory / 'store'
        run_matrix.run(first, rows, 2, store, 'C1')
        start, last = rows.read_bytes().splitlines(keepends=True)
        changed = start.replace(b'"reward": 1', b'"reward": 0')
        self.assertNotEqual(start, changed)
        rows.write_bytes(changed + last)
        with self.assertRaisesRegex(ValueError, 'DRIFT'):
            run_matrix.run(first, rows, 1, store, 'C1')
        rows.write_bytes(start + last)
        archive = store / json.loads(start)['artifact']['file']
        archive.rename(store / 'missing')
        with self.assertRaisesRegex(ValueError, 'DRIFT'):
            run_matrix.run(first, rows, 1, store, 'C1')
        (store / 'missing').rename(archive)
        # Even when both copies of the last completed result disappear, it must
        # not turn back into an interrupted attempt that can be run again.
        (store / json.loads(last)['artifact']['file']).unlink()
        rows.write_bytes(start)
        with self.assertRaisesRegex(ValueError, 'DRIFT'):
            run_matrix.run(first, rows, 1, store, 'C1')
        self.assertEqual(job.call_count, 2)

    def test_rotated_prefix_checks_original_store_and_new_store(self):
        first, _, _, job = self.matrix_job_fixture(count=2)
        rows = self.directory / 'rows'
        old = self.directory / 'old'
        run_matrix.run(first, rows, 1, old, 'C1')
        with (old / 'full').open('wb') as stream:
            stream.truncate(64_000_000)
        run_matrix.run(first, rows, 1, old, 'C1')
        archived = self.directory / 'archived'
        old.rename(archived)
        new = self.directory / 'new'
        run_matrix.run(first, rows, 1, new, 'C1')
        run_matrix.run(first, rows, 1, new, 'C1')
        attempts = [json.loads(line) for line in rows.read_bytes().splitlines()]
        self.assertEqual([(r['job_id'], r['attempt'], r['status']) for r in attempts],
                         [(0, 1, 'completed'), (1, 1, 'incomplete'), (1, 2, 'completed')])
        archive = archived / attempts[0]['artifact']['file']
        raw = json.loads(gzip.decompress(archive.read_bytes()))
        raw['metadata']['reward'] = 0
        archive.write_bytes(gzip.compress(json.dumps(raw).encode()))
        with self.assertRaisesRegex(ValueError, 'DRIFT'):
            run_matrix.run(first, rows, 1, new, 'C1')
        self.assertEqual(job.call_count, 3)

    def test_matrix_checkpoints_sent_call_before_transport_and_keeps_its_receipt(self):
        from io import BytesIO
        first, _, _, job = self.matrix_job_fixture()
        rows = self.directory / 'rows'
        marker = rows.with_name(rows.name + '.batch.json')
        def pending():
            return json.loads(marker.read_bytes())['pending']['interrupted']

        class Interrupted(BaseException):
            pass

        def evaluate(item, client, variant):
            call_id = client.run_id + ':1'
            def reply(request, **kwargs):
                self.assertEqual(pending()['pending_call_ids'], [call_id])
                body = {'call_id': call_id, 'action': {}, 'accounting': {'costStatus': 'known', 'costUsd': 0.01}}
                return BytesIO(json.dumps(body).encode())
            with patch.object(client.opener, 'open', side_effect=reply):
                client.step([])
            self.assertEqual(pending()['calls'][0]['call_id'], call_id)
            self.assertNotIn('pending_call_ids', pending())
            raise Interrupted
        job.side_effect = evaluate
        store = self.directory / 'store'
        with self.assertRaises(Interrupted):
            run_matrix.run(first, rows, 1, store, 'C1')
        run_matrix.run(first, rows, 0, store, 'C1')
        row = json.loads(rows.read_bytes())
        self.assertEqual((row['status'], row['cost_known_usd'], len(row['calls'])), ('incomplete', 0.01, 1))
        job.assert_called_once()
