"""Wire, checkpoint and archive serialization of exceptional receipt quantities."""
from decimal import Decimal
import gzip
import hashlib
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import run_matrix as matrix
import receipt_json


def strict_read(data):
    def reject(token):
        raise ValueError(token)
    if isinstance(data, (bytes, bytearray)):
        # Like an independent reader, decode strictly: a raw surrogate byte sequence is not UTF-8.
        data = bytes(data).decode('utf-8')
    return json.loads(data, parse_float=Decimal, parse_int=Decimal, parse_constant=reject)


def wire(literal):
    return (b'{"action":{},"accounting":{"costStatus":"known","costUsd":0,'
            b'"attempts":[{"costUsd":' + literal + b'}]},"extra":"omit"}')


def amount(receipt):
    return receipt['accounting']['attempts'][0]['costUsd']


class ReceiptJSONTests(unittest.TestCase):
    def single_job(self, *, tau=False, categories=('simple_python',)):
        from test_security_full import IDENTITY

        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(matrix, 'execution_identity', return_value=IDENTITY))
        manifest = root / 'manifest.json'
        matrix.prepare(manifest, per_domain=int(tau), bfcl_count=int(not tau), profile='C0',
                       bfcl_categories=categories)
        if tau:
            plan = json.loads(manifest.read_bytes())
            plan['jobs'] = plan['jobs'][:1]
            manifest.write_text(json.dumps(plan))
        (root / '.secrets').mkdir()
        (root / '.secrets/benchmark-token').write_text('fixture')
        self.enterContext(patch.object(matrix, 'ROOT', root))
        self.enterContext(patch('artifacts.current_disk_usage', return_value=0))
        return root, manifest

    def test_torn_result_recovers_the_exact_archived_receipt(self):
        root, manifest = self.single_job()
        for index, literal in enumerate((b'1.7976931348623158e308', b'3e-324', b'1e400', b'2.5e401', b'-7.00e-900', b'"\\ud800"', b'0.75')):
            with self.subTest(literal=literal):
                expected = strict_read(literal)
                result = root / f'{index}.jsonl'
                store = root / f'archives-{index}'
                marker = result.with_suffix('.jsonl.batch.json')

                checkpoints = []

                def evaluate(job, client, variant):
                    with patch.object(client.opener, 'open', return_value=BytesIO(wire(literal))):
                        client.step([])
                    pending = strict_read(marker.read_bytes())['pending']['interrupted']
                    checkpoints.append(amount(pending['calls'][0]))
                    raise ValueError('fixture evaluator failure')

                def tear(ledger, data):
                    ledger.output.write(data[:-12])
                    ledger.output.flush()
                    raise InterruptedError

                with patch.object(matrix, 'run_bfcl', side_effect=evaluate) as dispatch:
                    with patch.object(matrix.MatrixResults, 'append', tear), self.assertRaises(InterruptedError):
                        matrix.run(manifest, result, 1, store, 'C0')
                    self.assertEqual(checkpoints, [expected])
                    archive, = store.glob('*.gz')
                    blob = archive.read_bytes()
                    raw = gzip.decompress(blob)
                    if literal == b'"\\ud800"':
                        # The lone surrogate is written as its escape, never as raw surrogate bytes.
                        self.assertIn(b'"\\ud800"', raw)
                        self.assertNotIn(b'\xed\xa0\x80', raw)
                    saved = strict_read(raw)
                    self.assertEqual(amount(saved['metadata']['calls'][0]), expected)
                    response = saved['exchanges'][0]['response']
                    self.assertEqual(amount(response), expected)
                    self.assertNotIn('extra', response)
                    for _ in range(2):
                        matrix.run(manifest, result, 1, store, 'C0')
                    dispatch.assert_called_once()
                row = strict_read(result.read_bytes())
                self.assertEqual(amount(row['calls'][0]), expected)
                self.assertEqual(row['status'], 'failed')
                self.assertNotIn('reward', row)
                self.assertEqual(row['artifact']['raw_sha256'], hashlib.sha256(raw).hexdigest())
                self.assertEqual(row['artifact']['sha256'], hashlib.sha256(blob).hexdigest())

    def test_unusable_call_price_is_published_by_the_matrix_entry_point(self):
        root, manifest = self.single_job()
        for index, literal in enumerate((b'1.7976931348623158e308', b'3e-324', b'2e400', b'"\\ud800"', b'0.75')):
            with self.subTest(literal=literal):
                result, store = root / f'{index}.jsonl', root / f'archives-{index}'
                body = b'{"action":{},"accounting":{"costStatus":"known","costUsd":' + literal + b'}}'

                def evaluate(job, client, variant):
                    with patch.object(client.opener, 'open', return_value=BytesIO(body)):
                        client.step([])
                    return {'success': True, 'reward': 1}

                with patch.object(matrix, 'run_bfcl', side_effect=evaluate) as dispatch:
                    matrix.run(manifest, result, 1, store, 'C0')
                    original = result.read_bytes()
                    matrix.run(manifest, result, 1, store, 'C0')
                    dispatch.assert_called_once()
                self.assertEqual(result.read_bytes(), original)
                row = strict_read(original)
                self.assertEqual(row['calls'][0]['accounting']['costUsd'], strict_read(literal))
                archive, = store.glob('*.gz')
                saved = strict_read(gzip.decompress(archive.read_bytes()))
                self.assertEqual(saved['exchanges'][0]['response']['accounting'], row['calls'][0]['accounting'])
                if literal == b'0.75':
                    self.assertEqual((row['status'], row['reward'], row['cost_known_usd']), ('completed', 1, Decimal('0.75')))
                else:
                    self.assertEqual((row['status'], row['cost_status'], row['cost_known_usd']), ('failed', 'unknown', 0))
                    self.assertNotIn('reward', row)

    def test_error_response_keeps_only_projected_fields_and_the_original_number(self):
        client = matrix.MatrixClient('http://127.0.0.1:18080', 'fixture')
        client.checkpoint = lambda *args, **kwargs: None
        body = b'{"error":"BUDGET_DENIED","private":"omit","accounting":{"attempts":[{"costUsd":9e999}]}}'
        error = HTTPError(client.endpoint, 403, 'Forbidden', {}, BytesIO(body))
        with patch.object(client.opener, 'open', side_effect=error), self.assertRaisesRegex(RuntimeError, 'BUDGET_DENIED'):
            client.step([])
        with tempfile.TemporaryDirectory() as tmp:
            store = matrix.MatrixArtifactStore(tmp, disk_usage=lambda: 0)
            ref = store.write(client.run_id, {'exchanges': client.exchanges, 'calls': client.records})
            saved = strict_read(gzip.decompress((Path(tmp) / ref['file']).read_bytes()))
        self.assertEqual(amount(saved['calls'][0]), Decimal('9e999'))
        self.assertEqual(amount(saved['exchanges'][0]['response']), Decimal('9e999'))
        self.assertNotIn('private', saved['exchanges'][0]['response'])

    def test_healthy_archive_bytes_and_digest_remain_reproducible(self):
        body = {'usage': {'input': 1, 'output': 0}, 'text': '€ 🤿', 'amounts': [0.1, 2, None]}
        with tempfile.TemporaryDirectory() as tmp:
            store = matrix.MatrixArtifactStore(tmp, disk_usage=lambda: 0)
            ref = store.write('ordinary', body)
            raw = gzip.decompress((Path(tmp) / ref['file']).read_bytes())
        self.assertEqual(raw, json.dumps(body, ensure_ascii=False).encode())
        self.assertEqual(matrix.digest(body), hashlib.sha256(json.dumps(body, ensure_ascii=False, sort_keys=True).encode()).hexdigest())

    def test_model_fields_keep_the_native_view_while_evidence_keeps_the_number(self):
        client = matrix.MatrixClient('http://127.0.0.1:18080', 'fixture')
        client.checkpoint = lambda *args, **kwargs: None
        body = b'{"action":{"args":[1e-900,1e400]},"decisions":[{"value":1e-900}],"accounting":{"costUsd":0}}'
        with patch.object(client.opener, 'open', return_value=BytesIO(body)):
            reply = client.step([])
        self.assertEqual(reply['action'], json.loads(body)['action'])
        self.assertEqual(client.decisions, json.loads(body)['decisions'])
        saved = strict_read(receipt_json.encode(client.exchanges[0]['response']))
        self.assertEqual(saved['action'], strict_read(body)['action'])
        self.assertEqual(saved['decisions'], strict_read(body)['decisions'])

    def test_native_model_view_accepts_deep_arguments_that_the_transport_can_parse(self):
        client = matrix.MatrixClient('http://127.0.0.1:18080', 'fixture')
        client.checkpoint = lambda *args, **kwargs: None
        for depth, value in ((550, b'0'), (550, b'1e-900'), (5000, b'0'), (5000, b'1e-900'), (5000, b'1e400')):
            with self.subTest(depth=depth, value=value):
                body = b'{"action":{"args":' + b'[' * depth + value + b']' * depth + b'}}'
                with patch.object(client.opener, 'open', return_value=BytesIO(body)):
                    visible = client.step([])['action']['args']
                for _ in range(depth):
                    visible, = visible
                self.assertEqual(visible, json.loads(value))
                self.assertEqual(strict_read(receipt_json.encode(client.exchanges[-1]['response']['action'])),
                                 strict_read(body)['action'])

    def test_limits_use_the_wire_magnitude_before_binary_rounding(self):
        for sign in (b'', b'-'):
            for outside, inside in ((b'1.7976931348623158e308', b'1.7976931348623157e308'),
                                    (b'3e-324', b'5e-324')):
                with self.subTest(sign=sign, outside=outside):
                    preserved = receipt_json.loads(sign + outside)
                    native = receipt_json.loads(sign + inside)
                    self.assertEqual(receipt_json.encode(preserved), sign + outside)
                    self.assertIsInstance(native, float)
                    self.assertNotEqual(matrix.digest(preserved), matrix.digest(native))

    def test_tau_history_with_unrepresentable_arguments_stops_before_another_dispatch(self):
        root, manifest = self.single_job(tau=True)
        for index, literal in enumerate((b'1e400', b'3e-324')):
            with self.subTest(literal=literal):
                self.check_tau_argument(root, manifest, index, literal)

    def check_tau_argument(self, root, manifest, index, literal):
        result, store = root / f'{index}.jsonl', root / f'archives-{index}'
        requests = []

        def respond(request, timeout):
            requests.append(request.data)
            payload = strict_read(request.data)
            if len(requests) == 1:
                action = {'role': 'assistant', 'content': 'Please help me look up a flight.'}
            else:
                self.assertEqual(len(requests), 2)
                self.assertIn('calculate', [tool['name'] for tool in payload['tools']])
                action = {'role': 'assistant', 'content': '', 'toolCalls': [
                    {'id': 'calculator', 'name': 'calculate', 'args': {'expression': 'NUMBER'}}]}
            body = {'action': action, 'latency_ms': 1, 'usage': {'input': 3, 'output': 1},
                    'call_id': payload['call_id'], 'accounting': {'costStatus': 'known', 'costUsd': 0.75}}
            return BytesIO(json.dumps(body).encode().replace(b'"NUMBER"', literal))

        with patch('urllib.request.OpenerDirector.open', side_effect=respond):
            matrix.run(manifest, result, 1, store, 'C0')
            original = result.read_bytes()
            matrix.run(manifest, result, 1, store, 'C0')
        self.assertEqual(len(requests), 2)
        self.assertEqual(result.read_bytes(), original)
        row = strict_read(original)
        self.assertEqual((row['status'], len(row['calls']), row['cost_known_usd']),
                         ('failed', 2, Decimal('1.5')))
        self.assertNotIn('reward', row)
        archive, = store.glob('*.gz')
        evidence = strict_read(gzip.decompress(archive.read_bytes()))
        self.assertEqual([e['request'] for e in evidence['exchanges']], list(map(strict_read, requests)))
        tool, = evidence['exchanges'][1]['response']['action']['toolCalls']
        self.assertEqual(tool['args'], {'expression': strict_read(literal)})

    def test_nonfinite_history_never_becomes_a_sent_exchange(self):
        client = matrix.MatrixClient('http://127.0.0.1:18080', 'fixture')
        checkpoints = []
        client.checkpoint = lambda call_id, **kwargs: checkpoints.append((call_id, kwargs))
        messages = [{'role': 'assistant', 'toolCalls': [{'args': {'value': float('inf')}}]}]
        with patch.object(client.opener, 'open') as transport, self.assertRaises(ValueError):
            client.step(messages)
        transport.assert_not_called()
        self.assertEqual((client.calls, client.exchanges, client.records), (0, [], []))
        call_id = f'{client.run_id}:1'
        self.assertEqual(checkpoints, [(call_id, {}), (None, {'unsent': call_id})])

    def test_large_unused_wire_extension_preserves_bfcl_score_and_projection(self):
        root, manifest = self.single_job()
        action = {'role': 'assistant', 'content': '', 'toolCalls': [
            {'id': 'area', 'name': 'calculate_triangle_area', 'args': {'base': 10, 'height': 5, 'unit': 'units'}}]}
        receipt = {'action': action, 'latency_ms': 1, 'usage': {'input': 9, 'output': 2},
                   'accounting': {'costStatus': 'known', 'costUsd': 0.75}}
        projected = []
        for name, extension in [('plain', b''), ('extended', b', "extension":' + b'7' * 5000)]:
            result, store = root / f'{name}.jsonl', root / name
            body = json.dumps(receipt).encode()[:-1] + extension + b'}'
            with patch('urllib.request.OpenerDirector.open', return_value=BytesIO(body)) as transport:
                matrix.run(manifest, result, 1, store, 'C0')
                matrix.run(manifest, result, 1, store, 'C0')
                transport.assert_called_once()
            row = strict_read(result.read_bytes())
            self.assertEqual((row['status'], row.get('reward'), row['cost_known_usd']),
                             ('completed', 1, Decimal('0.75')))
            archive, = store.glob('*.gz')
            exchange, = strict_read(gzip.decompress(archive.read_bytes()))['exchanges']
            self.assertNotIn('extension', exchange['response'])
            projected.append(exchange['response'])
        self.assertEqual(*projected)

    def test_bfcl_grades_exceptional_tool_arguments_with_the_original_scorer(self):
        root, manifest = self.single_job()
        action = {'role': 'assistant', 'content': '', 'toolCalls': [
            {'id': 'area', 'name': 'calculate_triangle_area',
             'args': {'base': 10, 'height': 'NUMBER', 'unit': 'units'}}]}
        usage = {'input': 240, 'output': 34}
        receipt = {'action': action, 'latency_ms': 1, 'usage': usage, 'accounting': {
            'status': 'success', 'costStatus': 'known', 'costUsd': 0.75, 'usage': usage,
            'attempts': [{'attempt': 1, 'outcome': 'success', 'costStatus': 'known',
                          'costUsd': 0.75, 'usage': usage}]}}
        for index, literal in enumerate((b'3e-324', b'1e400')):
            with self.subTest(literal=literal):
                result, store = root / f'{index}.jsonl', root / f'archives-{index}'
                body = json.dumps(receipt).encode().replace(b'"NUMBER"', literal)
                with patch('urllib.request.OpenerDirector.open', return_value=BytesIO(body)) as transport:
                    matrix.run(manifest, result, 1, store, 'C0')
                    original = result.read_bytes()
                    matrix.run(manifest, result, 1, store, 'C0')
                    transport.assert_called_once()
                self.assertEqual(result.read_bytes(), original)
                row = strict_read(original)
                self.assertEqual((row['status'], row.get('reward'), row['cost_known_usd']),
                                 ('completed', 0, Decimal('0.75')))
                archive, = store.glob('*.gz')
                saved = strict_read(gzip.decompress(archive.read_bytes()))
                self.assertEqual(saved['exchanges'][0]['response']['action'], strict_read(body)['action'])
                scored = saved['benchmark']
                self.assertEqual(scored['verdict']['error_type'], 'type_error:simple')
                self.assertFalse(scored['verdict']['valid'])
                args = scored['response'][0]['calculate_triangle_area']
                self.assertIn(literal.decode(), args)
                self.assertEqual(strict_read(args)['height'], strict_read(literal))

    @staticmethod
    def metered(action, *, latency=1, attempt_extra=None):
        usage = {'input': 240, 'output': 34}
        attempt = {'attempt': 1, 'outcome': 'success', 'costStatus': 'known', 'costUsd': 0.75, 'usage': usage}
        if attempt_extra is not None:
            attempt['extra'] = attempt_extra
        return {'action': action, 'latency_ms': latency, 'usage': usage, 'accounting': {
            'status': 'success', 'costStatus': 'known', 'costUsd': 0.75, 'usage': usage, 'attempts': [attempt]}}

    def run_twice(self, manifest, result, store, body):
        with patch('urllib.request.OpenerDirector.open', return_value=BytesIO(body)) as transport:
            matrix.run(manifest, result, 1, store, 'C0')
            original = result.read_bytes()
            matrix.run(manifest, result, 1, store, 'C0')
            transport.assert_called_once()
        self.assertEqual(result.read_bytes(), original)
        archive, = store.glob('*.gz')
        return strict_read(original), strict_read(gzip.decompress(archive.read_bytes()))

    def test_deeply_nested_exceptional_numbers_are_scored_and_archived(self):
        root, manifest = self.single_job()
        depth = 1200

        def area(height):
            return {'role': 'assistant', 'content': '', 'toolCalls': [
                {'id': 'area', 'name': 'calculate_triangle_area', 'args': {'base': 10, 'height': height, 'unit': 'units'}}]}

        cases = [('argument', self.metered(area('NESTED')), b'3e-324', 0, 'type_error:simple'),
                 ('receipt', self.metered(area(5), attempt_extra='NESTED'), b'1e400', 1, None)]
        for name, receipt, literal, reward, error_type in cases:
            with self.subTest(case=name):
                nested = b'[' * depth + literal + b']' * depth
                body = json.dumps(receipt).encode().replace(b'"NESTED"', nested)
                row, saved = self.run_twice(manifest, root / f'{name}.jsonl', root / f'archives-{name}', body)
                self.assertEqual((row['status'], row.get('reward'), row['cost_status'], row['cost_known_usd']),
                                 ('completed', reward, 'known', Decimal('0.75')))
                wire = strict_read(body)
                response = saved['exchanges'][0]['response']
                self.assertEqual((response['action'], response['accounting']), (wire['action'], wire['accounting']))
                self.assertEqual(row['calls'][0]['accounting'], wire['accounting'])
                self.assertEqual(saved['benchmark']['verdict'].get('error_type'), error_type)
                if name == 'argument':
                    args = strict_read(saved['benchmark']['response'][0]['calculate_triangle_area'])
                    self.assertEqual(args['height'], wire['action']['toolCalls'][0]['args']['height'])

    def test_parallel_verdict_keeps_the_original_numbers_of_unmatched_calls(self):
        root, manifest = self.single_job(categories=('parallel',))
        for index, literal in enumerate((b'1e400', b'-2.5e401', b'3e-324', b'20')):
            with self.subTest(literal=literal):
                calls = [{'id': 'first', 'name': 'spotify_play', 'args': {'artist': 'Taylor Swift', 'duration': 'NUMBER'}},
                         {'id': 'second', 'name': 'spotify_play', 'args': {'artist': 'Maroon 5', 'duration': 15}}]
                receipt = self.metered({'role': 'assistant', 'content': '', 'toolCalls': calls})
                body = json.dumps(receipt).encode().replace(b'"NUMBER"', literal)
                row, saved = self.run_twice(manifest, root / f'{index}.jsonl', root / f'archives-{index}', body)
                verdict = saved['benchmark']['verdict']
                if literal == b'20':
                    self.assertEqual((row['status'], row['reward'], verdict['valid']), ('completed', 1, True))
                    continue
                self.assertEqual((row['status'], row['reward'], verdict['error_type']),
                                 ('completed', 0, 'parallel_function_checker_no_order:cannot_find_match'))
                items = [detail['model_output_item'] for entry in verdict['error'] if isinstance(entry, dict)
                         for detail in entry.values()]
                self.assertIn({'spotify_play': {'artist': 'Taylor Swift', 'duration': strict_read(literal)}}, items)
                self.assertEqual(saved['exchanges'][0]['response']['action'], strict_read(body)['action'])

    def test_archived_scorer_verdict_must_be_strict_json(self):
        with self.assertRaisesRegex(ValueError, 'NONFINITE_SCORER_EVIDENCE'):
            matrix.scorer_evidence({'valid': False, 'error': [{'copied': [float('inf')]}]}, {})
        verdict = {'valid': True, 'error': []}
        self.assertIs(matrix.scorer_evidence(verdict, {}), verdict)

    def test_unscored_latency_gets_the_ordinary_native_value(self):
        for single_turn_bfcl in (False, True):
            for literal, native in ((b'3e-324', 5e-324), (b'-3e-324', -5e-324), (b'1e-400', 0.0)):
                with self.subTest(single_turn_bfcl=single_turn_bfcl, literal=literal):
                    wire_bytes = b'{"action": {}, "latency_ms": ' + literal + b'}'
                    reply = receipt_json.loads(wire_bytes)
                    visible = receipt_json.native_model_fields(reply, single_turn_bfcl=single_turn_bfcl)
                    self.assertEqual(visible['latency_ms'], native)
                    self.assertEqual(receipt_json.encode(reply), wire_bytes)
        overflow = receipt_json.loads(b'{"action": {}, "latency_ms": 1e400}')
        self.assertEqual(receipt_json.native_model_fields(overflow, single_turn_bfcl=True)['latency_ms'], float('inf'))
        with self.assertRaisesRegex(ValueError, 'UNREPRESENTABLE_MODEL_LATENCY'):
            receipt_json.native_model_fields(overflow)
        root, manifest = self.single_job()
        action = {'role': 'assistant', 'content': '', 'toolCalls': [
            {'id': 'area', 'name': 'calculate_triangle_area', 'args': {'base': 10, 'height': 5, 'unit': 'units'}}]}
        for index, literal in enumerate((b'1e-400', b'1e400')):
            with self.subTest(bfcl_latency=literal):
                body = json.dumps(self.metered(action, latency='LATENCY')).encode().replace(b'"LATENCY"', literal)
                row, saved = self.run_twice(manifest, root / f'latency-{index}.jsonl', root / f'latency-{index}', body)
                self.assertEqual((row['status'], row['reward'], row['cost_known_usd']), ('completed', 1, Decimal('0.75')))
                self.assertEqual(saved['exchanges'][0]['response']['latency_ms'], strict_read(literal))
                self.assertEqual(row['calls'][0]['latency_ms'], strict_read(literal))

    def test_tau_archive_preserves_exact_role_cost_when_float_addition_overflows(self):
        root, manifest = self.single_job(tau=True)
        maximum = int(sys.float_info.max)
        first = 3 * (1 << 1022) - (1 << 970)
        # The two integer user costs round upwards in the simulator. The middle call is the agent's.
        cases = {f'integers-{fee}': ([first, fee, maximum - first - fee], maximum - fee, maximum)
                 for fee in (0, 1)}
        # Binary prices overflow the simulator's sum and the ledger's float subtotal alike.
        cases['floats'] = ([1e308, 0.0, 1e308], 2 * 10 ** 308, 2 * 10 ** 308)
        for name, (prices, user_cost, subtotal) in cases.items():
            with self.subTest(case=name):
                result, store = root / f'{name}.jsonl', root / f'archives-{name}'
                sent = []

                def respond(request, timeout):
                    index = len(sent)
                    sent.append(strict_read(request.data))
                    content = 'Please help me look up a flight.' if index == 0 else '###STOP###'
                    cost = prices[index]
                    body = {'action': {'role': 'assistant', 'content': content}, 'latency_ms': 1,
                            'usage': {'input': 3, 'output': 1}, 'call_id': sent[-1]['call_id'],
                            'accounting': {'costStatus': 'known', 'costUsd': cost,
                                           'attempts': [{'costUsd': cost}]}}
                    return BytesIO(json.dumps(body).encode())

                with patch('urllib.request.OpenerDirector.open', side_effect=respond):
                    matrix.run(manifest, result, 1, store, 'C0')
                    original = result.read_bytes()
                    matrix.run(manifest, result, 1, store, 'C0')
                self.assertEqual((len(sent), result.read_bytes()), (3, original))
                row = strict_read(original)
                self.assertEqual((row['status'], row.get('reward'), row['cost_status'], row['cost_known_usd']),
                                 ('completed', 1, 'known', subtotal))
                strict_read(result.with_name(result.name + '.batch.json').read_bytes())
                archive, = store.glob('*.gz')
                blob = archive.read_bytes()
                raw = gzip.decompress(blob)
                self.assertEqual(row['artifact']['raw_sha256'], hashlib.sha256(raw).hexdigest())
                self.assertEqual(row['artifact']['sha256'], hashlib.sha256(blob).hexdigest())
                evidence = strict_read(raw)
                self.assertEqual(evidence['metadata']['calls'], row['calls'])
                wire_prices = [strict_read(json.dumps(price)) for price in prices]
                self.assertEqual([c['accounting']['costUsd'] for c in row['calls']], wire_prices)
                self.assertEqual([e['response']['accounting']['attempts'][0]['costUsd']
                                  for e in evidence['exchanges']], wire_prices)
                self.assertEqual(evidence['benchmark']['simulation']['user_cost'], user_cost)

    def test_ledger_keeps_the_exact_total_when_float_addition_overflows(self):
        root, manifest = self.single_job()
        maximum = int(sys.float_info.max)
        first = 3 * (1 << 1022) - (1 << 970)
        cases = [((b'1e308', b'1e308'), Decimal(2 * 10 ** 308)),
                 ((b'1.5e308', b'0.75', b'1.5e308'), Decimal(f'{3 * 10 ** 308}.75')),
                 # The float sum overflows, but the exact total is in range: it reads back as the nearest double.
                 ((str(first).encode(), b'0.75', str(maximum - first - 1).encode()), Decimal(repr(sys.float_info.max))),
                 # Two exact integer prices pass the binary range before a float price arrives.
                 ((str(maximum).encode(), str(maximum).encode(), b'0.5'), Decimal(f'{2 * maximum}.5')),
                 ((b'0.25', b'0.5'), Decimal('0.75')),
                 # A healthy subtotal is the built-in sum, as before: 1.7, not 1.7000000000000002.
                 ((b'0.75', b'0.75', b'0.1', b'0.1'), Decimal(repr(sum([0.75, 0.75, 0.1, 0.1])))),
                 # In call order, an integer price after floats: 3.3, not 3.3000000000000003 (integers first).
                 ((b'0.1', b'0.2', b'3'), Decimal(repr(sum([0.1, 0.2, 3]))))]

        def tear(ledger, data):
            ledger.output.write(data[:-12])
            ledger.output.flush()
            raise InterruptedError

        for index, (literals, total) in enumerate(cases):
            with self.subTest(literals=[literal[:12] for literal in literals]):
                result, store = root / f'{index}.jsonl', root / f'archives-{index}'
                marker = result.with_name(result.name + '.batch.json')
                checkpoints = []

                def evaluate(job, client, variant):
                    for literal in literals:
                        body = b'{"action":{},"accounting":{"costStatus":"known","costUsd":' + literal + b'}}'
                        with patch.object(client.opener, 'open', return_value=BytesIO(body)):
                            client.step([])
                    checkpoints.append(strict_read(marker.read_bytes())['pending']['interrupted'])
                    return {'success': True, 'reward': 1}

                with patch.object(matrix, 'run_bfcl', side_effect=evaluate) as dispatch:
                    # The published row is torn before its last bytes reach the results file.
                    with patch.object(matrix.MatrixResults, 'append', tear), self.assertRaises(InterruptedError):
                        matrix.run(manifest, result, 1, store, 'C0')
                    matrix.run(manifest, result, 1, store, 'C0')
                    original = result.read_bytes()
                    matrix.run(manifest, result, 1, store, 'C0')
                    dispatch.assert_called_once()
                self.assertEqual(result.read_bytes(), original)
                row = strict_read(original)
                self.assertEqual((row['status'], row['reward'], row['cost_status'], row['cost_known_usd']),
                                 ('completed', 1, 'known', total))
                self.assertEqual([c['accounting']['costUsd'] for c in row['calls']],
                                 [strict_read(literal) for literal in literals])
                self.assertEqual(checkpoints[0]['cost_known_usd'], total)
                self.assertIsNone(strict_read(marker.read_bytes())['pending'])
                archive, = store.glob('*.gz')
                saved = strict_read(gzip.decompress(archive.read_bytes()))
                self.assertEqual((saved['metadata']['cost_known_usd'], saved['metadata']['calls']),
                                 (total, row['calls']))

    def test_healthy_subtotal_is_the_builtin_sum_of_the_prices(self):
        from types import SimpleNamespace
        import random

        generator = random.Random(20261201)
        sequences = [[0.75, 0.75, 0.1, 0.1], [0.1] * 10, [1e16, 1.0, -0.0, 1.0], [3, 0.1, 0.2], [0, 0], [],
                     # The order of integer and float prices matters to the built-in sum.
                     [0.1, 0.2, 3], [0.1, 0.1, 7], [0.1, 2, 0.2, 5, 0.3]]

        def price():
            if generator.random() < 0.3:
                return generator.randint(0, 5)
            return generator.choice((0, 1, 0.5)) * generator.random() * 10 ** generator.randint(-6, 3)

        sequences += [[price() for _ in range(generator.randint(2, 12))] for _ in range(300)]
        # Guard the guard: the integer position must change some built-in sums in this list.
        self.assertTrue(any(sum(prices) != sum(sorted(prices, key=lambda value: type(value) is float))
                            for prices in sequences))
        for prices in sequences:
            with self.subTest(prices=prices[:4]):
                records = [{'accounting': {'costStatus': 'known', 'costUsd': price}} for price in prices]
                fields = matrix.accounting_fields(SimpleNamespace(records=records, calls=len(records)))
                expected = sum(prices)
                self.assertEqual((type(fields['cost_known_usd']), repr(fields['cost_known_usd'])),
                                 (type(expected), repr(expected)))
                self.assertEqual(receipt_json.encode(fields['cost_known_usd']), json.dumps(expected).encode())
                self.assertEqual(fields['cost_status'], 'known')

    def test_unrepresentable_usage_never_reaches_evaluator_evidence(self):
        # Retained tokens: None means no native value. The others read natively as in the base.
        cases = [(b'1e400', None), (b'-1e400', None), (b'9' * 4400, None),
                 (b'3e-324', 5e-324), (b'1e-400', 0.0), (b'2.5', 2.5), (b'7', 7)]
        # The siblings, including an exact integer far outside the float range, stay as an ordinary decoder reads them.
        siblings = b'"total": ' + str(10 ** 400).encode() + b', "count": 1'
        slots = {'input': b'{"input": X, "output": 1, ' + siblings + b'}',
                 'output': b'{"input": 1, "output": X, ' + siblings + b'}',
                 'nested': b'{"input": 1, "output": 1, ' + siblings + b', "details": {"cached": [X]}}'}
        for single_turn_bfcl in (False, True):
            for slot, template in slots.items():
                for literal, native in cases:
                    with self.subTest(single_turn_bfcl=single_turn_bfcl, slot=slot, literal=literal[:12]):
                        usage_bytes = template.replace(b'X', literal)
                        wire_bytes = b'{"action": {}, "usage": ' + usage_bytes + b'}'
                        reply = receipt_json.loads(wire_bytes)
                        if native is None:
                            with self.assertRaisesRegex(ValueError, 'UNREPRESENTABLE_MODEL_USAGE'):
                                receipt_json.native_model_fields(reply, single_turn_bfcl=single_turn_bfcl)
                        else:
                            visible = receipt_json.native_model_fields(reply, single_turn_bfcl=single_turn_bfcl)
                            ordinary = json.loads(usage_bytes)
                            # Bytes, not ==, so that 1.0 cannot stand in for 1.
                            self.assertEqual(json.dumps(visible['usage']).encode(), json.dumps(ordinary).encode())
                            if native in (2.5, 7):
                                self.assertIs(visible, reply)
                        self.assertEqual(receipt_json.encode(reply), wire_bytes)

    def test_tau_usage_outside_the_native_range_stops_and_keeps_the_receipt(self):
        root, manifest = self.single_job(tau=True)
        cases = [('overflow', 'input', b'1e400', 2), ('digits', 'input', b'9' * 4400, 2),
                 ('output-overflow', 'output', b'1e400', 2), ('underflow', 'input', b'1e-400', 3)]
        for name, slot, literal, dispatches in cases:
            with self.subTest(case=name):
                result, store = root / f'{name}.jsonl', root / f'archives-{name}'
                sent = []

                def respond(request, timeout):
                    index = len(sent)
                    sent.append(strict_read(request.data))
                    content = 'Please help me look up a flight.' if index == 0 else '###STOP###'
                    body = {'action': {'role': 'assistant', 'content': content}, 'latency_ms': 1,
                            'usage': {'input': 3, 'output': 1, **({slot: 'USAGE'} if index == 1 else {})},
                            'call_id': sent[-1]['call_id'], 'accounting': {'costStatus': 'known', 'costUsd': 0.75}}
                    return BytesIO(json.dumps(body).encode().replace(b'"USAGE"', literal))

                with patch('urllib.request.OpenerDirector.open', side_effect=respond):
                    matrix.run(manifest, result, 1, store, 'C0')
                    original = result.read_bytes()
                    matrix.run(manifest, result, 1, store, 'C0')
                self.assertEqual((len(sent), result.read_bytes()), (dispatches, original))
                row = strict_read(original)
                strict_read(result.with_name(result.name + '.batch.json').read_bytes())
                archive, = store.glob('*.gz')
                raw = gzip.decompress(archive.read_bytes())
                self.assertNotIn(b'"token"', raw)
                evidence = strict_read(raw)
                self.assertEqual(evidence['exchanges'][1]['response']['usage'][slot], strict_read(literal))
                if name == 'underflow':
                    self.assertEqual((row['status'], row.get('reward')), ('completed', 1))
                    usages = [message.get('usage') for message in evidence['benchmark']['simulation']['messages']
                              if message.get('role') == 'assistant']
                    self.assertIn({'prompt_tokens': 0, 'completion_tokens': 1}, usages)
                    # The evaluator copy holds the ordinary native values: a double and an exact integer.
                    self.assertIn(b'"usage": {"prompt_tokens": 0.0, "completion_tokens": 1}', raw)
                else:
                    self.assertEqual((row['status'], row['error_code'], len(row['calls'])), ('failed', 'ValueError', 2))
                    self.assertNotIn('reward', row)

    def test_bfcl_usage_outside_the_native_range_fails_once_and_keeps_the_receipt(self):
        root, manifest = self.single_job()
        action = {'role': 'assistant', 'content': '', 'toolCalls': [
            {'id': 'area', 'name': 'calculate_triangle_area', 'args': {'base': 10, 'height': 5, 'unit': 'units'}}]}
        for index, literal in enumerate((b'1e400', b'9' * 4400)):
            with self.subTest(literal=literal[:12]):
                receipt = self.metered(action)
                receipt['usage'] = {'input': 'USAGE', 'output': 34}
                body = json.dumps(receipt).encode().replace(b'"USAGE"', literal)
                row, saved = self.run_twice(manifest, root / f'usage-{index}.jsonl', root / f'usage-{index}', body)
                # The evaluator never sees the count: no pydantic validation error from a native copy.
                self.assertEqual((row['status'], row['error_code'], len(row['calls'])), ('failed', 'ValueError', 1))
                self.assertNotIn('reward', row)
                self.assertEqual(saved['exchanges'][0]['response']['usage']['input'], strict_read(literal))

    def test_nonfinite_usage_constant_beside_a_retained_token_never_reaches_the_evaluator(self):
        # A legacy NaN or Infinity constant is part of the native view once usage holds a retained token.
        layouts = {'input': b'{"input": CONST, "output": 1e-400}',
                   'output': b'{"input": 1e-400, "output": CONST}',
                   'nested': b'{"input": 1, "output": 1e-400, "details": {"cached": [CONST]}}'}
        for single_turn_bfcl in (False, True):
            for slot, template in layouts.items():
                for constant in (b'NaN', b'Infinity', b'-Infinity'):
                    usage_bytes = template.replace(b'CONST', constant)
                    with self.subTest(single_turn_bfcl=single_turn_bfcl, slot=slot, constant=constant):
                        wire_bytes = b'{"action": {}, "usage": ' + usage_bytes + b'}'
                        reply = receipt_json.loads(wire_bytes)
                        with self.assertRaisesRegex(ValueError, 'UNREPRESENTABLE_MODEL_USAGE'):
                            receipt_json.native_model_fields(reply, single_turn_bfcl=single_turn_bfcl)
                        self.assertEqual(receipt_json.encode(reply), wire_bytes)
                    with self.subTest(single_turn_bfcl=single_turn_bfcl, slot=slot, constant=constant, retained=False):
                        # Without a retained token the usage is passed unchanged, as in the base.
                        wire_bytes = b'{"action": {}, "usage": ' + usage_bytes.replace(b'1e-400', b'2') + b'}'
                        reply = receipt_json.loads(wire_bytes)
                        self.assertIs(receipt_json.native_model_fields(reply, single_turn_bfcl=single_turn_bfcl), reply)
                        self.assertEqual(receipt_json.encode(reply), wire_bytes)

    def test_bfcl_usage_constant_beside_a_retained_token_fails_once_and_keeps_the_receipt(self):
        root, manifest = self.single_job()
        action = {'role': 'assistant', 'content': '', 'toolCalls': [
            {'id': 'area', 'name': 'calculate_triangle_area', 'args': {'base': 10, 'height': 5, 'unit': 'units'}}]}
        for index, constant in enumerate((b'NaN', b'Infinity', b'-Infinity')):
            with self.subTest(constant=constant):
                receipt = self.metered(action)
                receipt['usage'] = {'input': 'USAGE', 'output': 'CONST'}
                body = json.dumps(receipt).encode().replace(b'"USAGE"', b'1e-400').replace(b'"CONST"', constant)
                result, store = root / f'constant-{index}.jsonl', root / f'constant-{index}'
                with patch('urllib.request.OpenerDirector.open', return_value=BytesIO(body)) as transport:
                    matrix.run(manifest, result, 1, store, 'C0')
                    original = result.read_bytes()
                    matrix.run(manifest, result, 1, store, 'C0')
                    transport.assert_called_once()
                self.assertEqual(result.read_bytes(), original)
                row = strict_read(original)
                # The job ends before the evaluator: no pydantic validation error from a native copy.
                self.assertEqual((row['status'], row['error_code'], len(row['calls'])), ('failed', 'ValueError', 1))
                self.assertNotIn('reward', row)
                archive, = store.glob('*.gz')
                raw = gzip.decompress(archive.read_bytes())
                # The receipt keeps the original token and, as in the base, the legacy constant.
                self.assertIn(b'"usage": {"input": 1e-400, "output": ' + constant + b'}', raw)

    def test_tau_usage_constant_beside_a_retained_token_stops_and_keeps_the_receipt(self):
        root, manifest = self.single_job(tau=True)
        for index, constant in enumerate((b'NaN', b'Infinity', b'-Infinity')):
            with self.subTest(constant=constant):
                result, store = root / f'constant-{index}.jsonl', root / f'constant-{index}'
                sent = []

                def respond(request, timeout):
                    position = len(sent)
                    sent.append(strict_read(request.data))
                    content = 'Please help me look up a flight.' if position == 0 else '###STOP###'
                    usage = {'input': 'USAGE', 'output': 'CONST'} if position == 1 else {'input': 3, 'output': 1}
                    body = {'action': {'role': 'assistant', 'content': content}, 'latency_ms': 1, 'usage': usage,
                            'call_id': sent[-1]['call_id'], 'accounting': {'costStatus': 'known', 'costUsd': 0.75}}
                    return BytesIO(json.dumps(body).encode().replace(b'"USAGE"', b'1e-400').replace(b'"CONST"', constant))

                with patch('urllib.request.OpenerDirector.open', side_effect=respond):
                    matrix.run(manifest, result, 1, store, 'C0')
                    original = result.read_bytes()
                    matrix.run(manifest, result, 1, store, 'C0')
                self.assertEqual((len(sent), result.read_bytes()), (2, original))
                row = strict_read(original)
                self.assertEqual((row['status'], row['error_code'], len(row['calls'])), ('failed', 'ValueError', 2))
                self.assertNotIn('reward', row)
                archive, = store.glob('*.gz')
                raw = gzip.decompress(archive.read_bytes())
                self.assertIn(b'"usage": {"input": 1e-400, "output": ' + constant + b'}', raw)
                # The evaluator never held a copy of these counts.
                self.assertNotIn(b'"completion_tokens"', raw)

    def test_default_encoding_keeps_the_base_ascii_escapes(self):
        # The base wrote result rows and the pending journal with the json.dumps defaults.
        values = [{'text': 'café € \U0001f93f', 'nested': [{'note': 'é'}], 'amount': 0.75},
                  'naïve', ['\U0001f93f', 1, None], {'é': 'key'}]
        for value in values:
            with self.subTest(value=value):
                data = receipt_json.encode(value)
                self.assertEqual(data, json.dumps(value).encode())
                self.assertTrue(data.isascii())

    def test_result_row_and_journal_keep_the_base_ascii_escapes(self):
        root, manifest = self.single_job()
        action = {'role': 'assistant', 'content': '', 'toolCalls': [
            {'id': 'area', 'name': 'calculate_triangle_area', 'args': {'base': 10, 'height': 5, 'unit': 'units'}}]}
        note = 'café € \U0001f93f'
        body = json.dumps(self.metered(action, attempt_extra=note), ensure_ascii=False).encode()
        journal, save = [], matrix.MatrixResults.save

        def keep(ledger, offset, pending=None):
            save(ledger, offset, pending)
            journal.append(ledger.marker.read_bytes())

        with patch.object(matrix.MatrixResults, 'save', keep):
            row, saved = self.run_twice(manifest, root / 'text.jsonl', root / 'text', body)
        self.assertEqual((row['status'], row.get('reward'), row['cost_known_usd']), ('completed', 1, Decimal('0.75')))
        self.assertEqual(row['calls'][0]['accounting']['attempts'][0]['extra'], note)
        self.assertEqual(saved['exchanges'][0]['response']['accounting']['attempts'][0]['extra'], note)
        line = (root / 'text.jsonl').read_bytes()
        escaped = json.dumps(note).encode()
        # The row and the checkpoint during the call carry the note as the base encoder escaped it.
        self.assertIn(escaped, line)
        self.assertTrue(any(escaped in state for state in journal))
        self.assertEqual(line, (json.dumps(json.loads(line)) + '\n').encode())
        for state in journal:
            self.assertEqual(state, json.dumps(json.loads(state)).encode())

    def test_baseline_writer_runs_without_the_matrix_codec(self):
        # Existing manifests bind the baseline writer and its standard-library encoder.
        script = """
import gzip, json, sys, tempfile
from pathlib import Path
sys.modules['receipt_json'] = None
from security_baseline import ArtifactStore
with tempfile.TemporaryDirectory() as directory:
    value = {'text': 'café', 'cost': 0.75}
    ref = ArtifactStore(directory, disk_usage=lambda: 0).write('baseline', value)
    raw = gzip.decompress((Path(directory) / ref['file']).read_bytes())
    assert raw == json.dumps(value, ensure_ascii=False).encode()
"""
        proc = subprocess.run([sys.executable, '-c', script], cwd=Path(matrix.__file__).parent,
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_legacy_nonstandard_constants_keep_their_journal_spelling(self):
        old = b'{"costs": [Infinity, -Infinity, NaN], "note": "NaN"}'
        self.assertEqual(receipt_json.encode(receipt_json.loads(old)), old)

    def test_exceptional_numbers_do_not_change_similarly_spelled_strings(self):
        tokens = [b'1e400', b'-9E+450', b'1.2e-998', b'7' * 5000]
        for token in tokens:
            wire_bytes = b'{"' + token + b'": ["' + token + b'", ' + token + b']}'
            with self.subTest(token=token[:12]):
                self.assertEqual(receipt_json.encode(receipt_json.loads(wire_bytes)), wire_bytes)

    def test_distinct_out_of_range_amounts_have_distinct_digests(self):
        client = matrix.MatrixClient('http://127.0.0.1:18080', 'fixture')
        client.checkpoint = lambda *args, **kwargs: None
        values = (b'1e400', b'2e400', b'"1e400"', b'1e-900', b'0', b'9' * 5000)
        digests = set()
        for literal in values:
            with patch.object(client.opener, 'open', return_value=BytesIO(wire(literal))):
                result = client.step([])
            digests.add(matrix.digest(result['accounting']))
        self.assertEqual(len(digests), len(values))


if __name__ == '__main__':
    unittest.main()
