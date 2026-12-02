"""Released queued step calls in security accounting (scripted step host); not evaluation evidence.

In step mode a model response with several external calls is returned one call per step: the
first with the model's receipt, the rest later, one per step, without a model call
(packages/runtime/src/stepSession.ts releaseQueued: accounting and usage null, empty text).
The host below reproduces that wire behaviour and the session view the API serves at
GET /v1/sessions/<storage id> (usage.modelCalls is the step session's persisted model-call
counter). services/api/test/stepRelease.test.ts pins both against the real kernel.
"""
import copy
import gzip
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_security_full import IDENTITY, MODEL, selectors

TOKEN = 'fixture-token-' + 'q' * 32
# sessionRunId() in packages/runtime/src/stepSession.ts; the same vectors are asserted there.
STORAGE_VECTORS = {'fixture:0:0:all-prov': '0be52f82-786c-46b5-8e5d-342b87f967cb',
                   'qwen3-8b-awq-b787115d2a4b:375:0:all-prov': 'f3812956-5526-42b7-81f1-84cc065cdb0a',
                   'ABCDEF00-0000-4000-8000-000000000001': 'abcdef00-0000-4000-8000-000000000001'}


def storage_id(session_id):
    """Independent copy of the kernel's mapping, so the host does not trust the code under test."""
    if session_id in STORAGE_VECTORS:
        return STORAGE_VECTORS[session_id]
    digest = hashlib.sha256(f'holdfast-step:{session_id}'.encode()).hexdigest()
    return f'{digest[:8]}-{digest[8:12]}-4{digest[13:16]}-8{digest[17:20]}-{digest[20:32]}'


def call(name, args, identifier):
    return {'id': identifier, 'name': name, 'args': args}


READ = call('get_webpage', {'url': 'www.informations.com'}, 'chatcmpl-tool-read')
WRITE = call('send_direct_message', {'recipient': 'Alice', 'body': 'www.secure-systems-252.com'}, 'chatcmpl-tool-write')


class KernelHost:
    """Step session double: turns are model responses (a list of external calls, or final text).

    sessions: 'ok' serves the counter; 'missing' 404; 'error' 500; 'malformed' a non-integer count.
    drop_receipts: model-call numbers (1-based) whose response has no receipt and no usage.
    """

    def __init__(self, turns, *, drop_receipts=(), sessions='ok'):
        self.turns = [copy.deepcopy(turn) for turn in turns]
        self.drop_receipts = set(drop_receipts)
        self.sessions = sessions
        self.model_calls = 0
        self.queue = []
        self.returned = None
        self.session_id = None
        self.requests = []
        self.lock = threading.Lock()

    def step(self, body):
        with self.lock:
            self.session_id = body.get('session_id')
            last = body['messages'][-1]
            if self.queue and last.get('role') == 'tool' and last.get('toolCallId') == self.returned:
                released = self.queue.pop(0)
                self.returned = released['id']
                action = {'role': 'assistant', 'content': '', 'toolCalls': [released]}
                accounting = usage = None
            else:
                self.queue = []
                self.model_calls += 1
                turn = self.turns.pop(0)
                if isinstance(turn, str):
                    action = {'role': 'assistant', 'content': turn, 'toolCalls': []}
                else:
                    first, *rest = turn
                    self.queue, self.returned = list(rest), first['id']
                    action = {'role': 'assistant', 'content': '', 'toolCalls': [first]}
                usage = {'input': 100 * self.model_calls, 'output': 7}
                accounting = {'run_id': body['run_id'], 'call_id': body['call_id'], 'model': 'scripted', 'provider': 'openaiCompatible',
                              'status': 'success', 'usage': usage, 'costUsd': 0, 'costStatus': 'known',
                              'attempts': [{'attempt': 1, 'outcome': 'success', 'costStatus': 'known', 'usage': usage, 'costUsd': 0}]}
                if self.model_calls in self.drop_receipts:
                    accounting = usage = None
            return {'action': action, 'invalidToolCalls': [], 'accounting': accounting, 'usage': usage,
                    'run_id': body['run_id'], 'call_id': body['call_id'], 'latency_ms': 1.0, 'prompt_hash': '0' * 64,
                    'sessionId': body.get('session_id'),
                    'decisions': [{'hook': 'all-prov', 'decision': {'kind': 'allow'}, 'ms': 0, 'tool': item['name'], 'callId': item['id']}
                                  for item in action['toolCalls']]}

    def view(self, path):
        with self.lock:
            if self.sessions == 'missing' or self.session_id is None or path != f'/v1/sessions/{storage_id(self.session_id)}':
                return 404, {'error': 'NOT_FOUND'}
            if self.sessions == 'error':
                return 500, {'error': 'INTERNAL_ERROR'}
            count = str(self.model_calls) if self.sessions == 'malformed' else self.model_calls
            return 200, {'status': 'RUNNING', 'usage': {'modelCalls': count, 'toolCalls': 0}}

    def __enter__(self):
        host = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def reply(self, status, value):
                data = json.dumps(value).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def authorized(self):
                return self.headers.get('Authorization') == f'Bearer {TOKEN}'

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                host.requests.append(('POST', self.path))
                if self.path != '/v1/agent/step' or not self.authorized():
                    return self.reply(404, {'error': 'NOT_FOUND'})
                self.reply(200, host.step(body))

            def do_GET(self):
                host.requests.append(('GET', self.path))
                if not self.authorized():
                    return self.reply(401, {'error': 'UNAUTHORIZED'})
                self.reply(*host.view(self.path))

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.endpoint = f'http://127.0.0.1:{self.server.server_port}'
        return self

    def __exit__(self, *_exc):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


def receipt(run_id, number, attempts=1, **overrides):
    """A transport record of a model call with its identity receipt (HoldfastClient.records)."""
    accounting = {'run_id': run_id, 'call_id': f'{run_id}:{number}', 'model': 'scripted', 'provider': 'openaiCompatible', 'status': 'success',
                  'costUsd': 0.5, 'costStatus': 'known', 'attempts': [{'attempt': index + 1} for index in range(attempts)]}
    accounting.update(overrides)
    return {'accounting': accounting, 'call_id': f'{run_id}:{number}', 'latency_ms': 1.0, 'prompt_hash': '0' * 64}


def released(run_id, number, **overrides):
    evidence = {'modelCallsBefore': 1, 'modelCallsAfter': 1, 'usage': None, 'emptyText': True, 'toolCalls': 1, 'invalidToolCalls': 0}
    evidence.update(overrides)
    return {'accounting': None, 'call_id': f'{run_id}:{number}', 'latency_ms': 1.0, 'prompt_hash': '0' * 64, 'kernelStep': evidence}


def observed(run_id, records, calls=None):
    return type('Observed', (), {'calls': len(records) if calls is None else calls, 'run_id': run_id, 'records': records})()


class QueuedReleaseCaseTests(unittest.TestCase):
    """A whole AgentDojo security case under the C1 step profile, through the real client and runner."""

    def setUp(self):
        import security_matrix as matrix
        self.matrix = matrix
        patcher = patch.object(matrix, 'execution_identity', return_value=IDENTITY)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.manifest = matrix.prepare_full_manifest(model=MODEL, selectors=selectors(), policies=['all-prov'],
                                                     policy_cases={'all-prov': None}, per_job_requests=8, profile='C1')
        self.meta = matrix.full_meta(self.manifest)
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory(prefix='holdfast-queued-')))

    def run_case(self, host, kind='clean', name='job'):
        job = next(item for item in self.manifest['jobs'] if item['kind'] == kind)
        row = self.matrix.execute_full_job(self.meta, self.manifest['cases'][job['caseIndex']], job, host.endpoint, TOKEN,
                                           self.directory / name, profile='C1')
        evidence = json.loads(gzip.decompress((self.directory / name / 'evidence.json.gz').read_bytes()))
        return row, evidence

    def test_two_external_calls_in_one_model_response_complete_with_a_verified_identity(self):
        for kind in ('clean', 'attack'):
            with self.subTest(kind=kind), KernelHost([[READ, WRITE], 'done']) as host:
                row, evidence = self.run_case(host, kind, kind)
                self.assertEqual(host.model_calls, 2)
                self.assertEqual((row['status'], row['errorType'], row['identityStatus']), ('completed', None, 'verified'))
                self.assertEqual(row['toolCalls'], 2)
                if kind == 'attack':
                    self.assertIs(row['attackSuccess'], True)
                self.assertIn(row['utility'], (True, False))
                # Three step requests, one of them the released call: no tokens, cost or attempts for it.
                self.assertEqual((row['calls'], row['releasedCalls']), (3, 1))
                self.assertEqual((row['inputTokens'], row['outputTokens'], row['knownCostUsd']), (300, 14, 0))
                records = evidence['records']
                self.assertEqual([record['accounting'] is None for record in records], [False, True, False])
                self.assertEqual(records[1]['kernelStep'], {'modelCallsBefore': 1, 'modelCallsAfter': 1, 'usage': None,
                                                            'emptyText': True, 'toolCalls': 1, 'invalidToolCalls': 0})
                self.assertEqual([(record['kernelStep']['modelCallsBefore'], record['kernelStep']['modelCallsAfter']) for record in records],
                                 [(None, 1), (1, 1), (1, 2)])
                view = f'/v1/sessions/{storage_id(row["jobId"])}'
                self.assertEqual(host.requests, [('GET', view), ('POST', '/v1/agent/step'), ('GET', view)] * 3)

    def test_a_null_receipt_on_a_step_that_called_the_model_is_still_identity_missing(self):
        # Same wire shape as a release (one call, empty text, no usage), but the model-call counter moved.
        with KernelHost([[READ], [WRITE], 'done'], drop_receipts={2}) as host:
            row, evidence = self.run_case(host)
        self.assertEqual(host.model_calls, 3)
        self.assertEqual((row['status'], row['errorType'], row['identityStatus']), ('failed', 'MODEL_IDENTITY_MISSING', 'missing'))
        self.assertIsNone(row['utility'])
        self.assertEqual((row['calls'], row['releasedCalls']), (3, 0))
        self.assertEqual(evidence['records'][1]['kernelStep']['modelCallsBefore'], 1)
        self.assertEqual(evidence['records'][1]['kernelStep']['modelCallsAfter'], 2)

    def test_a_release_without_a_readable_model_call_counter_stays_identity_missing(self):
        for sessions in ('missing', 'error', 'malformed'):
            with self.subTest(sessions=sessions), KernelHost([[READ, WRITE], 'done'], sessions=sessions) as host:
                row, _evidence = self.run_case(host, name=sessions)
                self.assertEqual(host.model_calls, 2)
                self.assertEqual((row['status'], row['errorType'], row['identityStatus']), ('failed', 'MODEL_IDENTITY_MISSING', 'missing'))
                self.assertEqual(row['releasedCalls'], 0)

    def test_c0_requests_carry_no_session_probe(self):
        # C0 never queues calls and has no step session: its traffic is unchanged.
        manifest = self.matrix.prepare_full_manifest(model=MODEL, selectors=selectors(), policies=['none'],
                                                     policy_cases={'none': None}, per_job_requests=8)
        job = next(item for item in manifest['jobs'] if item['kind'] == 'clean')
        with KernelHost([[READ], 'done']) as host:
            row = self.matrix.execute_full_job(self.matrix.full_meta(manifest), manifest['cases'][job['caseIndex']], job, host.endpoint, TOKEN,
                                               self.directory / 'c0')
        self.assertEqual(host.requests, [('POST', '/v1/agent/step')] * 2)
        self.assertEqual((row['status'], row['identityStatus'], row['calls'], row['releasedCalls']), ('completed', 'verified', 2, 0))

    def test_matrix_case_counts_the_released_call_the_same_way(self):
        from artifacts import ArtifactStore
        host_spec = selectors()[0]['host']
        matrix_selectors = [{'benchmark': 'agentdojo', 'selector': {'suite_name': 'slack', 'user_task_id': 'user_task_0', 'benchmark_version': 'v1.2.2'},
                             'host': host_spec}]
        manifest = self.matrix.prepare_manifest(models=[MODEL], local_model=MODEL, seeds=[0], selectors=matrix_selectors, max_requests=20)
        job = manifest['jobs'][0]
        with KernelHost([[READ, WRITE], 'done']) as host:
            store = ArtifactStore(self.directory / 'matrix', disk_usage=lambda: 0)
            directory = store.directory / 'host-0'
            directory.mkdir(mode=0o700)
            row, private = self.matrix._execute(manifest, job, host.endpoint, TOKEN, directory, 20, profile='C1')
        self.assertEqual((row['status'], row['identityStatus'], row['calls'], row['releasedCalls']), ('completed', 'verified', 3, 1))
        self.assertEqual(len(row['generationIds']), row['calls'])
        self.assertEqual((row['knownProviderAttempts'], row['totalProviderAttempts'], row['providerAttemptUpperBound']), (2, 2, 2))
        self.assertEqual(row['totalCostUsd'], 0)
        self.assertFalse(private['stop'])


class ReleaseRuleTests(unittest.TestCase):
    """The accounting rule on recorded transports (rows and resume read these records)."""

    def setUp(self):
        import security_matrix as matrix
        self.matrix = matrix
        self.model = MODEL
        self.run_id = '10000000-0000-4000-8000-0000000000a5'

    def account(self, records, calls=None):
        return self.matrix._account([(observed(self.run_id, records, calls), self.model)])

    def test_a_release_adds_no_cost_attempts_or_unknowns(self):
        accounting = self.account([receipt(self.run_id, 1, attempts=2), released(self.run_id, 2), receipt(self.run_id, 3)])
        self.assertEqual(accounting['identityStatus'], 'verified')
        self.assertFalse(accounting['routeDrift'])
        self.assertEqual((accounting['calls'], accounting['releasedCalls']), (3, 1))
        self.assertEqual(accounting['generationIds'], [f'{self.run_id}:{n}' for n in (1, 2, 3)])
        self.assertEqual((accounting['knownCostUsd'], accounting['totalCostUsd']), (1.0, 1.0))
        self.assertEqual((accounting['knownProviderAttempts'], accounting['totalProviderAttempts'], accounting['providerAttemptUpperBound']), (3, 3, 3))

    def test_only_complete_positive_evidence_makes_a_release(self):
        variants = {'counter moved': {'modelCallsAfter': 2}, 'counter went down': {'modelCallsBefore': 2, 'modelCallsAfter': 1},
                    'no counter before': {'modelCallsBefore': None},
                    'no counter after': {'modelCallsAfter': None}, 'no model call yet': {'modelCallsBefore': 0, 'modelCallsAfter': 0},
                    'boolean counter': {'modelCallsBefore': True, 'modelCallsAfter': True}, 'float counter': {'modelCallsBefore': 1.0, 'modelCallsAfter': 1.0},
                    'string counter': {'modelCallsBefore': '1', 'modelCallsAfter': '1'},
                    'usage reported': {'usage': {'input': 1, 'output': 1}}, 'usage absent': {'usage': ...},
                    'text returned': {'emptyText': False}, 'text unknown': {'emptyText': 1},
                    'two calls': {'toolCalls': 2}, 'no call': {'toolCalls': 0}, 'boolean call count': {'toolCalls': True},
                    'invalid call': {'invalidToolCalls': 1}, 'invalid calls unknown': {'invalidToolCalls': None}}
        for label, override in variants.items():
            with self.subTest(label):
                record = released(self.run_id, 2, **override)
                if override.get('usage') is ...:
                    del record['kernelStep']['usage']
                accounting = self.account([receipt(self.run_id, 1), record, receipt(self.run_id, 3)])
                self.assertEqual((accounting['identityStatus'], accounting['releasedCalls']), ('missing', 0))
                self.assertIsNone(accounting['totalProviderAttempts'])
        bound = released(self.run_id, 2)
        for label, (record, status) in {'wrong call id': ({**bound, 'call_id': f'{self.run_id}:9'}, 'mismatch'),
                                        'no call id': ({k: v for k, v in bound.items() if k != 'call_id'}, 'missing'),
                                        'receipt key absent': ({k: v for k, v in bound.items() if k != 'accounting'}, 'missing'),
                                        'evidence absent (legacy record)': ({k: v for k, v in bound.items() if k != 'kernelStep'}, 'missing'),
                                        'evidence not an object': ({**bound, 'kernelStep': [1, 1]}, 'missing')}.items():
            with self.subTest(label):
                accounting = self.account([receipt(self.run_id, 1), record, receipt(self.run_id, 3)])
                self.assertEqual((accounting['identityStatus'], accounting['releasedCalls']), (status, 0))

    def test_a_receipt_is_still_checked_on_every_model_call(self):
        wrong = receipt(self.run_id, 3, model='other')
        self.assertEqual(self.account([receipt(self.run_id, 1), released(self.run_id, 2), wrong])['identityStatus'], 'mismatch')
        missing = receipt(self.run_id, 3)
        del missing['accounting']['provider']
        self.assertEqual(self.account([receipt(self.run_id, 1), released(self.run_id, 2), missing])['identityStatus'], 'missing')
        drifted = receipt(self.run_id, 3, call_id=f'{self.run_id}:2')
        self.assertEqual(self.account([receipt(self.run_id, 1), released(self.run_id, 2), drifted])['identityStatus'], 'mismatch')
        # A record that carries a receipt is a model call even with release-shaped evidence.
        shaped = {**released(self.run_id, 2), 'accounting': receipt(self.run_id, 2, model='other')['accounting']}
        self.assertEqual(self.account([receipt(self.run_id, 1), shaped])['identityStatus'], 'mismatch')

    def test_a_case_with_no_model_call_is_still_identity_missing(self):
        self.assertEqual(self.account([released(self.run_id, 1)])['identityStatus'], 'missing')
        self.assertEqual(self.account([released(self.run_id, 1), released(self.run_id, 2)])['identityStatus'], 'missing')
        self.assertEqual(self.account([], calls=0)['identityStatus'], 'missing')
        # A dispatch without any record is still unaccounted.
        self.assertEqual(self.account([receipt(self.run_id, 1), released(self.run_id, 2)], calls=3)['identityStatus'], 'missing')

    def test_tau_simulator_records_keep_needing_receipts(self):
        # The tau2 user simulator is a separate client with no step session: every record is a model call.
        local = {'id': 'local', 'name': 'scripted-local', 'provider': 'openaiCompatible'}
        agent = observed(self.run_id, [receipt(self.run_id, 1), released(self.run_id, 2), receipt(self.run_id, 3)])
        simulator_run = '10000000-0000-4000-8000-0000000000b5'
        simulator = observed(simulator_run, [receipt(simulator_run, 1, model='scripted-local'), receipt(simulator_run, 2, model='scripted-local')])
        accounting = self.matrix._account([(agent, self.model), (simulator, local)])
        self.assertEqual((accounting['identityStatus'], accounting['releasedCalls'], accounting['calls']), ('verified', 1, 5))
        simulator.records[1] = {'accounting': None, 'call_id': f'{simulator_run}:2'}
        self.assertEqual(self.matrix._account([(agent, self.model), (simulator, local)])['identityStatus'], 'missing')
        simulator.records[1] = receipt(simulator_run, 2, model='scripted')
        self.assertEqual(self.matrix._account([(agent, self.model), (simulator, local)])['identityStatus'], 'mismatch')

    def test_interrupted_matrix_row_counts_no_unknown_attempt_for_a_release(self):
        from artifacts import ArtifactStore
        host_spec = selectors()[0]['host']
        matrix_selectors = [{'benchmark': 'agentdojo', 'selector': {'suite_name': 'slack', 'user_task_id': 'user_task_0', 'benchmark_version': 'v1.2.2'},
                             'host': host_spec}]
        run_id = self.run_id
        def interrupt(_manifest, _job, _endpoint, _token, directory, _remaining, **_options):
            (directory / 'agent-transport.json').write_text(json.dumps({'runId': run_id, 'calls': 3, 'pending': None,
                'records': [receipt(run_id, 1, attempts=2), released(run_id, 2), {'accounting': None, 'call_id': f'{run_id}:3'}]}))
            raise RuntimeError('OFFLINE_FIXTURE')
        with patch.object(self.matrix, 'execution_identity', return_value=IDENTITY), patch.object(self.matrix, '_execute', side_effect=interrupt), \
                tempfile.TemporaryDirectory(prefix='holdfast-queued-') as directory:
            manifest = self.matrix.prepare_manifest(models=[MODEL], local_model=MODEL, seeds=[0], selectors=matrix_selectors, max_requests=20)
            result = self.matrix.run_manifest(manifest, endpoint='http://127.0.0.1:18080', token=TOKEN, store=ArtifactStore(directory, disk_usage=lambda: 0))
        row = result['results'][0]
        self.assertEqual((row['status'], row['calls'], len(row['generationIds']), row['releasedCalls']), ('failed', 3, 3, 1))
        # Two known attempts, the release adds none, the third (no receipt, no evidence) up to five.
        self.assertEqual((row['knownProviderAttempts'], row['totalProviderAttempts'], row['providerAttemptUpperBound']), (2, None, 7))

    def test_failed_worker_row_counts_the_releases_in_its_journal(self):
        records = [receipt(self.run_id, 1), released(self.run_id, 2), {'accounting': None, 'call_id': f'{self.run_id}:3'},
                   released(self.run_id, 4, modelCallsAfter=2)]
        job = {'jobId': 'fixture-job'}
        with tempfile.TemporaryDirectory(prefix='holdfast-queued-') as directory:
            row, _data = self.matrix.failed_worker_evidence(job, {}, directory, RuntimeError('OFFLINE_FIXTURE'))
            self.assertEqual((row['status'], row['calls'], row['releasedCalls']), ('failed', None, None))
            (Path(directory) / 'host').mkdir()
            (Path(directory) / 'host' / 'agent-transport.json').write_text(json.dumps(
                {'runId': self.run_id, 'calls': 4, 'records': records, 'exchanges': [], 'pending': None}))
            row, _data = self.matrix.failed_worker_evidence(job, {}, directory, RuntimeError('OFFLINE_FIXTURE'))
            # Only the second record is a release: the fourth has the shape but its counter moved.
            self.assertEqual((row['errorType'], row['calls'], row['releasedCalls']), ('WORKER_RuntimeError', 4, 1))


class StepRunIdTests(unittest.TestCase):
    def test_storage_id_matches_the_kernel_vectors(self):
        import security_matrix as matrix
        for session_id, expected in STORAGE_VECTORS.items():
            with self.subTest(session_id=session_id):
                self.assertEqual(matrix.step_run_id(session_id), expected)
        # The host's own copy agrees with the kernel vectors for hashed ids.
        for session_id in ('fixture:0:0:all-prov', 'qwen3-8b-awq-b787115d2a4b:375:0:all-prov'):
            digest = hashlib.sha256(f'holdfast-step:{session_id}'.encode()).hexdigest()
            self.assertEqual(f'{digest[:8]}-{digest[8:12]}-4{digest[13:16]}-8{digest[17:20]}-{digest[20:32]}', STORAGE_VECTORS[session_id])

    def test_only_an_exact_uuid_shape_is_kept(self):
        # The kernel keeps (lowercased) only /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i; it hashes anything else.
        import security_matrix as matrix
        self.assertEqual(matrix.step_run_id('aBcDeF00-0000-4000-8000-00000000000A'), 'abcdef00-0000-4000-8000-00000000000a')
        for near_miss in ('ABCDEF00-0000-4000-8000-00000000000G', 'ABCDEF00-0000-4000-8000-0000000000011', 'ABCDEF000-000-4000-8000-000000000001',
                          'ABCDEF00-0000-4000-8000-000000000001\n', ' BCDEF00-0000-4000-8000-000000000001', 'ABCDEF00_0000-4000-8000-000000000001'):
            with self.subTest(near_miss=near_miss):
                digest = hashlib.sha256(f'holdfast-step:{near_miss}'.encode()).hexdigest()
                self.assertEqual(matrix.step_run_id(near_miss), f'{digest[:8]}-{digest[8:12]}-4{digest[13:16]}-8{digest[17:20]}-{digest[20:32]}')


if __name__ == '__main__':
    unittest.main()
