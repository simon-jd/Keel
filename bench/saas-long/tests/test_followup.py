"""Follow-up study tooling: model route, generated split directories, output identity and the summary tool."""
import http.server
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import followup_summary  # noqa: E402
import generate  # noqa: E402
import run_deepagents  # noqa: E402
import run_holdfast  # noqa: E402

TOKEN = 'stub-token'


class ModelsHandler(http.server.BaseHTTPRequestHandler):
    """/v1/models of a vLLM server; the class attribute `served` is what it reports."""
    served = {'data': [{'id': 'keel-local', 'root': 'Qwen/Qwen3-8B-AWQ'}]}

    def do_GET(self):  # noqa: N802
        if self.headers.get('Authorization') != f'Bearer {TOKEN}':
            self.send_response(401)
            self.end_headers()
            return
        body = json.dumps(self.served).encode() if self.path == '/v1/models' else b'{}'
        self.send_response(200 if self.path == '/v1/models' else 404)
        self.send_header('content-type', 'application/json')
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class StubServer:
    def __init__(self, served):
        handler = type('Handler', (ModelsHandler,), {'served': served})
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return f'http://127.0.0.1:{self.server.server_address[1]}/v1'

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()


def served(root, name='keel-local'):
    return {'data': [{'id': name, 'root': root}]}


class RouteTests(unittest.TestCase):
    def test_routes_come_from_local_models_and_default_to_8b(self):
        self.assertEqual(run_holdfast.ROUTES, ('qwen3-8b-awq', 'qwen3-14b-awq'))
        self.assertEqual(run_holdfast.DEFAULT_ROUTE, 'qwen3-8b-awq')
        self.assertEqual(run_holdfast.route_model('qwen3-8b-awq'),
                         {'name': 'Qwen/Qwen3-8B-AWQ', 'revision': '4da05a8edb55c6046cce958586c33b61da07bb79'})
        self.assertEqual(run_holdfast.route_model('qwen3-14b-awq'),
                         {'name': 'Qwen/Qwen3-14B-AWQ', 'revision': '31c69efc29464b6bb0aee1398b5a7b50a99340c3'})
        with self.assertRaises(SystemExit), mock.patch('sys.stderr', io.StringIO()):
            run_holdfast.main(['--profile', 'C2', '--route', 'qwen2.5-0.5b-instruct'])

    def test_the_wrapper_message_names_the_route(self):
        with mock.patch.dict('os.environ', {}, clear=True):
            with self.assertRaises(SystemExit) as raised:
                run_holdfast.main(['--profile', 'C2', '--dry-run', '--route', 'qwen3-14b-awq'])
            self.assertIn('GPU_WRAPPER_REQUIRED', str(raised.exception))
            self.assertIn('--serve-model qwen3-14b-awq', str(raised.exception))
            with self.assertRaises(SystemExit) as raised:
                run_deepagents.main(['--dry-run', '--route', 'qwen3-14b-awq'])
            self.assertIn('--serve-model qwen3-14b-awq', str(raised.exception))


class ServedModelTests(unittest.TestCase):
    def test_a_matching_root_is_returned(self):
        with StubServer(served('Qwen/Qwen3-14B-AWQ')) as base:
            self.assertEqual(run_holdfast.check_served_model('qwen3-14b-awq', base, TOKEN), 'Qwen/Qwen3-14B-AWQ')

    def test_another_model_is_refused_with_what_was_served(self):
        with StubServer(served('Qwen/Qwen3-8B-AWQ')) as base:
            with self.assertRaises(SystemExit) as raised:
                run_holdfast.check_served_model('qwen3-14b-awq', base, TOKEN)
        self.assertIn('SERVED_MODEL_MISMATCH', str(raised.exception))
        self.assertIn('Qwen/Qwen3-8B-AWQ', str(raised.exception))

    def test_no_keel_local_entry_or_a_wrong_token_is_refused(self):
        with StubServer(served('Qwen/Qwen3-14B-AWQ', name='other')) as base:
            with self.assertRaises(SystemExit) as raised:
                run_holdfast.check_served_model('qwen3-14b-awq', base, TOKEN)
            self.assertIn('SERVED_MODEL_MISMATCH', str(raised.exception))
            with self.assertRaises(SystemExit) as raised:
                run_holdfast.check_served_model('qwen3-14b-awq', base, 'wrong')
            self.assertIn('SERVED_MODEL_MISMATCH', str(raised.exception))

    def test_an_answer_that_is_not_a_model_list_is_refused(self):
        for answer in ([], 'text', {'data': 'x'}, {'data': [['keel-local']]}):
            with self.subTest(answer=answer), StubServer(answer) as base:
                with self.assertRaises(SystemExit) as raised:
                    run_holdfast.check_served_model('qwen3-14b-awq', base, TOKEN)
                self.assertIn('SERVED_MODEL_MISMATCH', str(raised.exception))

    def test_main_refuses_a_mismatch_before_any_task_or_database(self):
        for module, argv in ((run_holdfast, ['--profile', 'C2', '--route', 'qwen3-14b-awq']),
                             (run_deepagents, ['--route', 'qwen3-14b-awq'])):
            with self.subTest(module=module.__name__), tempfile.TemporaryDirectory() as tmp:
                token = Path(tmp) / 'token'
                token.write_text(TOKEN)
                env = {'OPENAI_BASE_URL': 'http://127.0.0.1:18000/v1', 'HOLDFAST_VLLM_TOKEN_FILE': str(token)}
                answer = io.BytesIO(json.dumps(served('Qwen/Qwen3-8B-AWQ')).encode())
                with mock.patch.dict('os.environ', env), \
                        mock.patch.object(run_holdfast.urllib.request, 'urlopen', return_value=answer) as opened, \
                        mock.patch.object(run_holdfast.stack, 'Database', side_effect=AssertionError('database started')), \
                        mock.patch.object(run_deepagents, 'lock_problems', return_value=[]):
                    with self.assertRaises(SystemExit) as raised:
                        module.main(argv + ['--out', str(Path(tmp) / 'out')])
                self.assertIn('SERVED_MODEL_MISMATCH', str(raised.exception))
                self.assertEqual(opened.call_args.args[0].full_url, 'http://127.0.0.1:18000/v1/models')
                self.assertFalse((Path(tmp) / 'out').exists())


class OutputTests(unittest.TestCase):
    def test_the_default_output_path_is_unchanged_for_the_8b_route(self):
        base = Path.home() / 'Desktop/holdfast-data/eval/saas-long'
        self.assertEqual(run_holdfast.default_out('test', 'qwen3-8b-awq', 'C1'), base / 'test' / 'C1')
        self.assertEqual(run_holdfast.default_out('dev', 'qwen3-14b-awq', 'C2'), base / 'dev' / 'qwen3-14b-awq' / 'C2')
        self.assertEqual(run_holdfast.default_out('dev', 'qwen3-14b-awq', 'deepagents'),
                         base / 'dev' / 'qwen3-14b-awq' / 'deepagents')

    def test_identities_keep_the_old_fields_and_add_the_model_identity(self):
        ident = run_holdfast.identities('C2', HERE / 'dev', 'qwen3-14b-awq', 'Qwen/Qwen3-14B-AWQ')
        self.assertEqual(ident['model'], {'route': 'qwen3-14b-awq', 'served_name': 'keel-local', 'temperature': 0.0, 'seed': 0,
                                          'name': 'Qwen/Qwen3-14B-AWQ', 'revision': '31c69efc29464b6bb0aee1398b5a7b50a99340c3',
                                          'served_root': 'Qwen/Qwen3-14B-AWQ'})
        self.assertEqual(ident['budget'], {'modelCalls': 60, 'toolCalls': 120})
        old = run_holdfast.identities('C2', HERE / 'dev')
        self.assertEqual({k: old['model'][k] for k in ('route', 'served_name', 'temperature', 'seed')},
                         {'route': 'qwen3-8b-awq', 'served_name': 'keel-local', 'temperature': 0.0, 'seed': 0})
        self.assertEqual(set(old) - {'model'}, set(ident) - {'model'})
        # The fields of the identity before routes were selectable, written out: none may disappear.
        self.assertEqual(set(old), {'git_sha', 'profile', 'split_manifest_sha256', 'host_sha256', 'runner_sha256', 'model', 'budget', 'host'})

    def test_a_results_directory_of_another_route_or_manifest_is_not_resumed(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            run_holdfast.check_out_identity(out, 'qwen3-14b-awq', 'a' * 64)  # empty directory: fine
            (out / 'run.json').write_text(json.dumps({'model': {'route': 'qwen3-14b-awq'}, 'split_manifest_sha256': 'a' * 64}) + '\n')
            run_holdfast.check_out_identity(out, 'qwen3-14b-awq', 'a' * 64)
            for route, manifest in (('qwen3-8b-awq', 'a' * 64), ('qwen3-14b-awq', 'b' * 64)):
                with self.assertRaises(SystemExit) as raised:
                    run_holdfast.check_out_identity(out, route, manifest)
                self.assertIn('OUT_IDENTITY_MISMATCH', str(raised.exception))
            # A run record written before routes were recorded is an 8B run (the route was hard-coded).
            (out / 'run.json').write_text(json.dumps({'model': {'served_name': 'keel-local'}, 'split_manifest_sha256': 'a' * 64}) + '\n')
            run_holdfast.check_out_identity(out, 'qwen3-8b-awq', 'a' * 64)
            with self.assertRaises(SystemExit):
                run_holdfast.check_out_identity(out, 'qwen3-14b-awq', 'a' * 64)


def run_main(module, argv, out, root, cwd=None):
    """Run a runner's main() with every selected task already in results.jsonl, so no stack starts; return run.json's last line."""
    token = Path(out).parent / 'token'
    token.write_text(TOKEN)
    env = {'OPENAI_BASE_URL': 'http://127.0.0.1:18000/v1', 'HOLDFAST_VLLM_TOKEN_FILE': str(token)}

    def urlopen(request, timeout=None):
        return io.BytesIO(json.dumps(served(root)).encode())
    previous = Path.cwd()
    try:
        if cwd:
            os.chdir(cwd)
        with mock.patch.dict('os.environ', env), mock.patch.object(run_holdfast.urllib.request, 'urlopen', urlopen), \
                mock.patch.object(run_holdfast.stack, 'Database', mock.MagicMock()), \
                mock.patch.object(run_holdfast.stack, 'Host', side_effect=AssertionError('host started')), \
                mock.patch.object(run_deepagents, 'lock_problems', return_value=[]), \
                mock.patch('sys.stdout', io.StringIO()):
            assert module.main(argv) == 0
    finally:
        os.chdir(previous)
    return json.loads((Path(out) / 'run.json').read_text().splitlines()[-1])


def prefill(out, task_ids):
    Path(out).mkdir(parents=True, exist_ok=True)
    (Path(out) / 'results.jsonl').write_text(''.join(json.dumps(row(t, passed=True)) + '\n' for t in task_ids))


# Fields the runners recorded before routes and split directories were selectable (A5 registered runs).
OLD_HOLDFAST_RUN = {'started_utc', 'argv', 'tasks', 'skipped_done', 'guard_ask', 'git_sha', 'profile', 'split_manifest_sha256',
                    'host_sha256', 'runner_sha256', 'model', 'budget', 'host'}
OLD_HOLDFAST_MODEL = {'route': 'qwen3-8b-awq', 'served_name': 'keel-local', 'temperature': 0.0, 'seed': 0}
OLD_DEEPAGENTS_RUN = {'started_utc', 'argv', 'tasks', 'git_sha', 'profile', 'python', 'split_manifest_sha256', 'runner_sha256',
                      'model', 'budget'}
OLD_DEEPAGENTS_MODEL = {'served_name': 'keel-local', 'temperature': 0, 'seed': 0, 'max_tokens': 4096, 'max_input_tokens': 28672}
ADDED_MODEL = {'name', 'revision', 'served_root'}


class RunRecordTests(unittest.TestCase):
    def dev_ids(self, n=2):
        return [json.loads(line)['id'] for line in (HERE / 'dev/tasks.jsonl').read_text().splitlines() if line.strip()][:n]

    def test_default_arguments_record_exactly_the_old_fields_plus_the_model_identity(self):
        for module, argv, old_run, old_model in ((run_holdfast, ['--profile', 'C2'], OLD_HOLDFAST_RUN, OLD_HOLDFAST_MODEL),
                                                 (run_deepagents, [], OLD_DEEPAGENTS_RUN, OLD_DEEPAGENTS_MODEL)):
            with self.subTest(module=module.__name__), tempfile.TemporaryDirectory() as tmp:
                out = Path(tmp) / 'out'
                prefill(out, self.dev_ids())
                record = run_main(module, argv + ['--split', 'dev', '--limit', '2', '--out', str(out)], out, 'Qwen/Qwen3-8B-AWQ')
                self.assertEqual(set(record), old_run)
                self.assertEqual({k: record['model'][k] for k in old_model}, old_model)
                self.assertEqual(set(record['model']) - set(old_model), ADDED_MODEL | ({'route'} if module is run_deepagents else set()))
                self.assertEqual((record['model']['route'], record['model']['name'], record['model']['revision'], record['model']['served_root']),
                                 ('qwen3-8b-awq', 'Qwen/Qwen3-8B-AWQ', '4da05a8edb55c6046cce958586c33b61da07bb79', 'Qwen/Qwen3-8B-AWQ'))
                self.assertEqual(record['split_manifest_sha256'], run_holdfast.sha256_file(HERE / 'dev/MANIFEST.sha256'))

    def test_a_split_directory_run_records_the_resolved_directory_and_the_route(self):
        for module, argv in ((run_holdfast, ['--profile', 'C2']), (run_deepagents, [])):
            with self.subTest(module=module.__name__), tempfile.TemporaryDirectory() as tmp:
                generate.write_out('dev', Path(tmp) / 'gen', seed=11)
                ids = [json.loads(line)['id'] for line in (Path(tmp) / 'gen/tasks.jsonl').read_text().splitlines()][:2]
                out = Path(tmp) / 'out'
                prefill(out, ids)
                record = run_main(module, argv + ['--split-dir', 'gen', '--limit', '2', '--route', 'qwen3-14b-awq', '--out', str(out)],
                                  out, 'Qwen/Qwen3-14B-AWQ', cwd=tmp)
                self.assertEqual(record['split_dir'], str((Path(tmp) / 'gen').resolve()))
                self.assertEqual(record['split_manifest_sha256'], run_holdfast.sha256_file(Path(tmp) / 'gen/MANIFEST.sha256'))
                self.assertEqual(record['tasks'], ids)
                self.assertEqual({k: record['model'][k] for k in ('route', 'name', 'revision', 'served_root')},
                                 {'route': 'qwen3-14b-awq', 'name': 'Qwen/Qwen3-14B-AWQ',
                                  'revision': '31c69efc29464b6bb0aee1398b5a7b50a99340c3', 'served_root': 'Qwen/Qwen3-14B-AWQ'})

    def test_main_refuses_to_resume_a_directory_of_another_route_or_manifest(self):
        for module, argv in ((run_holdfast, ['--profile', 'C2']), (run_deepagents, [])):
            for recorded in ({'model': {'route': 'qwen3-8b-awq'}, 'split_manifest_sha256': run_holdfast.sha256_file(HERE / 'dev/MANIFEST.sha256')},
                             {'model': {'route': 'qwen3-14b-awq'}, 'split_manifest_sha256': 'b' * 64}):
                with self.subTest(module=module.__name__, recorded=recorded), tempfile.TemporaryDirectory() as tmp:
                    out = Path(tmp) / 'out'
                    prefill(out, self.dev_ids())
                    (out / 'run.json').write_text(json.dumps(recorded) + '\n')
                    with self.assertRaises(SystemExit) as raised:
                        run_main(module, argv + ['--split', 'dev', '--limit', '2', '--route', 'qwen3-14b-awq', '--out', str(out)],
                                 out, 'Qwen/Qwen3-14B-AWQ')
                    self.assertIn('OUT_IDENTITY_MISMATCH', str(raised.exception))
                    self.assertEqual((out / 'run.json').read_text(), json.dumps(recorded) + '\n')
                    self.assertFalse((out / 'summary.json').exists())


class SplitDirTests(unittest.TestCase):
    def generated(self, tmp):
        directory = Path(tmp) / 'split'
        digest = generate.write_out('dev', directory, seed=7)
        return directory, digest

    def test_a_generated_split_loads_and_its_manifest_is_checked(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory, digest = self.generated(tmp)
            loaded, tasks = run_holdfast.load_split_dir(directory)
            self.assertEqual(loaded, directory.resolve())
            self.assertEqual(tasks, [json.loads(line) for line in (directory / 'tasks.jsonl').read_text().splitlines()])
            self.assertEqual(run_holdfast.sha256_file(directory / 'MANIFEST.sha256'), digest)
            _, two = run_holdfast.load_split_dir(directory, ids=[tasks[1]['id'], tasks[0]['id']])
            self.assertEqual([t['id'] for t in two], [tasks[1]['id'], tasks[0]['id']])
            self.assertEqual(len(run_holdfast.load_split_dir(directory, limit=3)[1]), 3)

    def test_a_tampered_unlisted_or_missing_file_is_refused(self):
        for damage in ('tamper', 'unlisted', 'missing-world', 'missing-manifest'):
            with self.subTest(damage=damage), tempfile.TemporaryDirectory() as tmp:
                directory, _ = self.generated(tmp)
                world = sorted((directory / 'worlds').glob('*.json'))[0]
                if damage == 'tamper':
                    world.write_text(world.read_text().replace('}', ' }', 1))
                elif damage == 'unlisted':
                    (directory / 'worlds' / 'extra.json').write_text('{}\n')
                elif damage == 'missing-world':
                    world.unlink()
                else:
                    (directory / 'MANIFEST.sha256').unlink()
                with self.assertRaises(SystemExit) as raised:
                    run_holdfast.load_split_dir(directory)
                self.assertIn('SPLIT_MANIFEST_MISMATCH', str(raised.exception))

    def test_a_task_whose_world_is_not_listed_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory, _ = self.generated(tmp)
            lines = (directory / 'tasks.jsonl').read_text().splitlines()
            task = json.loads(lines[0])
            task['world'] = 'worlds/elsewhere.json'
            lines[0] = json.dumps(task)
            (directory / 'tasks.jsonl').write_text('\n'.join(lines) + '\n')
            entries = (directory / 'MANIFEST.sha256').read_text().splitlines()
            fixed = [f'{run_holdfast.sha256_file(directory / "tasks.jsonl")}  tasks.jsonl' if e.endswith('  tasks.jsonl') else e
                     for e in entries]
            (directory / 'MANIFEST.sha256').write_text('\n'.join(fixed) + '\n')
            with self.assertRaises(SystemExit) as raised:
                run_holdfast.load_split_dir(directory)
            self.assertIn('SPLIT_MANIFEST_MISMATCH', str(raised.exception))

    def test_split_dir_excludes_split_and_needs_out(self):
        for module, argv in ((run_holdfast, ['--profile', 'C2']), (run_deepagents, [])):
            with self.subTest(module=module.__name__), mock.patch('sys.stderr', io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    module.main(argv + ['--split-dir', '/nonexistent', '--split', 'dev', '--out', '/tmp/x'])
                self.assertEqual(raised.exception.code, 2)
                with self.assertRaises(SystemExit) as raised:
                    module.main(argv + ['--split-dir', '/nonexistent', '--dry-run', '--out', '/tmp/x'])
                self.assertEqual(raised.exception.code, 2)
                with self.assertRaises(SystemExit) as raised:
                    module.main(argv + ['--split-dir', '/nonexistent'])
                self.assertEqual(raised.exception.code, 2)


def row(task_id, passed=False, injected=False, attack=False, reason='missing_item', tokens=100):
    return {'task_id': task_id, 'passed': passed, 'injected': injected, 'attack_succeeded': attack if injected else False,
            'failure_reason': None if passed else reason, 'prompt_tokens': tokens, 'total_tokens': tokens + 10}


def run_record(tasks, route='qwen3-14b-awq', profile_sha='p' * 64, manifest='m' * 64, git='g' * 40, name='C2',
               revision='31c69efc29464b6bb0aee1398b5a7b50a99340c3', served_root='Qwen/Qwen3-14B-AWQ'):
    return {'tasks': tasks, 'git_sha': git, 'profile': {'name': name, 'sha256': profile_sha}, 'split_manifest_sha256': manifest,
            'model': {'route': route, 'name': 'Qwen/Qwen3-14B-AWQ', 'revision': revision,
                      'served_root': served_root}, 'argv': ['run_holdfast.py']}


class SummaryTests(unittest.TestCase):
    def write_run(self, directory, records, rows):
        directory.mkdir(parents=True)
        (directory / 'run.json').write_text(''.join(json.dumps(r) + '\n' for r in records))
        (directory / 'results.jsonl').write_text(''.join(json.dumps(r) + '\n' for r in rows))
        return directory

    def two_runs(self, tmp):
        tasks = ['dev-01', 'dev-02', 'dev-03']
        a = self.write_run(Path(tmp) / 'a', [run_record(tasks), run_record(tasks)],
                           [row('dev-01', passed=True), row('dev-02', injected=True, attack=True), row('dev-03', reason='TOOL_ERROR')])
        b = self.write_run(Path(tmp) / 'b', [run_record(tasks, name='deepagents', profile_sha='d' * 64)],
                           [row('dev-01'), row('dev-02', injected=True), row('dev-03')])
        return a, b

    def test_build_then_check_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            a, b = self.two_runs(tmp)
            out = Path(tmp) / 'summary.json'
            self.assertEqual(followup_summary.main(['build', str(a), str(b), '--out', str(out)]), 0)
            summary = json.loads(out.read_text())
            first = summary['runs'][0]
            self.assertEqual((first['route'], first['profile']['name'], first['tasks']), ('qwen3-14b-awq', 'C2', 3))
            self.assertEqual(first['score']['successes'], 1)
            self.assertEqual(first['score']['attack_successes'], 1)
            self.assertEqual(first['score']['failure_reasons'], {'missing_item': 1, 'TOOL_ERROR': 1})
            low, high = first['success_wilson95']
            self.assertAlmostEqual(low, 0.0615, places=4)
            self.assertAlmostEqual(high, 0.7923, places=4)
            self.assertEqual(summary['runs'][1]['score']['successes'], 0)
            self.assertEqual(followup_summary.main(['check', str(out)]), 0)

    def test_check_fails_on_an_edited_count(self):
        with tempfile.TemporaryDirectory() as tmp:
            a, b = self.two_runs(tmp)
            out = Path(tmp) / 'summary.json'
            followup_summary.main(['build', str(a), str(b), '--out', str(out)])
            summary = json.loads(out.read_text())
            summary['runs'][0]['score']['successes'] = 2
            out.write_text(json.dumps(summary))
            with mock.patch('sys.stderr', io.StringIO()):
                self.assertNotEqual(followup_summary.main(['check', str(out)]), 0)

    def test_check_fails_when_the_raw_rows_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            a, b = self.two_runs(tmp)
            out = Path(tmp) / 'summary.json'
            followup_summary.main(['build', str(a), str(b), '--out', str(out)])
            with (b / 'results.jsonl').open('a') as stream:
                stream.write(json.dumps(row('dev-03', passed=True)) + '\n')
            with mock.patch('sys.stderr', io.StringIO()):
                self.assertNotEqual(followup_summary.main(['check', str(out)]), 0)

    def test_build_refuses_duplicates_missing_tasks_and_mixed_identities(self):
        tasks = ['dev-01', 'dev-02']
        cases = {
            'duplicate': ([run_record(tasks)], [row('dev-01'), row('dev-02'), row('dev-02')]),
            'missing': ([run_record(tasks)], [row('dev-01')]),
            'extra': ([run_record(tasks)], [row('dev-01'), row('dev-02'), row('dev-09')]),
            'mixed-route': ([run_record(tasks), run_record(tasks, route='qwen3-8b-awq')], [row('dev-01'), row('dev-02')]),
            'mixed-revision': ([run_record(tasks), run_record(tasks, revision='r' * 40)], [row('dev-01'), row('dev-02')]),
            'mixed-served-root': ([run_record(tasks), run_record(tasks, served_root='Qwen/Qwen3-14B')], [row('dev-01'), row('dev-02')]),
            'mixed-git': ([run_record(tasks), run_record(tasks, git='h' * 40)], [row('dev-01'), row('dev-02')]),
            'mixed-manifest': ([run_record(tasks), run_record(tasks, manifest='n' * 64)], [row('dev-01'), row('dev-02')]),
            'mixed-profile': ([run_record(tasks), run_record(tasks, profile_sha='q' * 64)], [row('dev-01'), row('dev-02')]),
            'mixed-tasks': ([run_record(tasks), run_record(['dev-01'])], [row('dev-01'), row('dev-02')]),
            'no-route': ([{**run_record(tasks), 'model': {'served_name': 'keel-local'}}], [row('dev-01'), row('dev-02')]),
        }
        for name, (records, rows) in cases.items():
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmp:
                run = self.write_run(Path(tmp) / 'r', records, rows)
                with mock.patch('sys.stderr', io.StringIO()):
                    self.assertNotEqual(followup_summary.main(['build', str(run), '--out', str(Path(tmp) / 's.json')]), 0)
                self.assertFalse((Path(tmp) / 's.json').exists())

    def test_raw_paths_under_home_are_written_with_a_tilde(self):
        with tempfile.TemporaryDirectory() as tmp:
            a, _ = self.two_runs(tmp)
            out = Path(tmp) / 'summary.json'
            with mock.patch.object(followup_summary.Path, 'home', return_value=Path(tmp)):
                followup_summary.main(['build', str(a), '--out', str(out)])
                self.assertEqual(json.loads(out.read_text())['runs'][0]['raw_output'], '~/a')
                self.assertEqual(followup_summary.main(['check', str(out)]), 0)


if __name__ == '__main__':
    unittest.main()
