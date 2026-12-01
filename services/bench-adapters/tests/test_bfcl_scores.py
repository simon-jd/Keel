"""BFCL model-output failures are scored outcomes with their original receipts."""
import gzip
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from bfcl_eval.constants.enums import Language, ReturnFormat
from bfcl_eval.eval_checker.ast_eval.ast_checker import ast_checker
from bfcl_eval.eval_checker.eval_runner import _evaluate_single_ast_entry

from benchmark_summary import compact, summarize
from bfcl_runner import HoldfastBFCLHandler, evaluate_ast
from holdfast_client import HoldfastClient
import run_matrix


def successful_receipt(usage, cost_status, **ids):
    # As the model router reports one successful exchange: its price is unknown only
    # when an earlier failed attempt reported no usage (packages/models/src/router.ts).
    attempts = [{'attempt': 1, 'outcome': 'failed', 'costStatus': 'unknown'}] if cost_status == 'unknown' else []
    attempts.append({'attempt': len(attempts) + 1, 'outcome': 'success', 'usage': dict(usage),
                     'costStatus': 'known', 'costUsd': 0})
    return {**ids, 'model': 'keel-local', 'provider': 'openaiCompatible', 'status': 'success',
            'usage': dict(usage), 'costStatus': cost_status, 'costUsd': 0, 'attempts': attempts}


class BfclScoreTests(unittest.TestCase):
    def setUp(self):
        self.entry = run_matrix.load_jsonl(run_matrix.bfcl_data() / 'BFCL_v4_simple_python.json')[0]
        self.job = {'task_id': self.entry['id'], 'task_hash': run_matrix.digest(self.entry)}
        self.client = HoldfastClient('http://127.0.0.1:18080', 'fixture', profile='C4-compact')

    def test_text_reply_scores_zero_with_original_artifact_and_receipt(self):
        text = 'The area is 25 square units.'
        receipt = successful_receipt({'input': 1050, 'output': 12}, 'known',
                                     run_id=self.client.run_id, call_id=self.client.run_id + ':1')
        reply = {'action': {'role': 'assistant', 'content': text, 'toolCalls': []}, 'accounting': receipt,
                 'usage': receipt['usage'], 'call_id': self.client.run_id + ':1', 'latency_ms': 8}
        with patch.object(self.client.opener, 'open', return_value=io.BytesIO(json.dumps(reply).encode())):
            row = run_matrix.run_bfcl(self.job, self.client)
        self.assertFalse(row['success'])
        self.assertEqual(row['reward'], 0.0)
        self.assertEqual(row['error_type'], 'ast_decoder:decoder_failed')
        self.assertEqual(row['response_hash'], run_matrix.digest(text))
        self.assertEqual(row['_artifact']['response'], text)
        self.assertEqual(row['_artifact']['verdict']['error_type'], row['error_type'])
        self.assertEqual(self.client.calls, 1)
        self.assertEqual(self.client.records[0]['accounting'], receipt)
        self.assertEqual(self.client.exchanges[0]['request']['profile'], 'C4-compact')

    def test_verdict_matches_pinned_ast_runner_across_categories(self):
        handler = HoldfastBFCLHandler(None)
        fn = {'name': 'math.add', 'description': 'Add one.', 'parameters': {
            'type': 'dict', 'properties': {'x': {'type': 'integer'}}, 'required': ['x']}}
        for category in run_matrix.BFCL_CATEGORIES:
            entry = {'id': category + '_0', 'function': [fn]}
            truth = [{'math.add': {'x': [2]}}]
            for raw in ('A text answer', '', [], None, [{}], [{'math_add': '{'}],
                        [{'math_add': '\ufeff{}'}], [{'math_add': None}],
                        [{'math_add': 'null'}], [{'math_add': '[]'}],
                        [{'math_add': '{"x": 9}'}], [{'math_add': '{"x": 2}'}]):
                with self.subTest(category=category, raw=raw):
                    actual = evaluate_ast(handler, entry, raw, truth)
                    pinned = _evaluate_single_ast_entry(
                        handler, entry['id'], raw, truth, entry, handler.registry_name, category,
                        Language.PYTHON, ReturnFormat.PYTHON)
                    self.assertIs(actual['valid'], pinned['valid'])
                    if not pinned['valid']:
                        self.assertEqual(actual['error_type'], pinned['error_type'])
                        self.assertEqual(actual['error'], pinned['error'])
                    else:
                        self.assertEqual(actual['error'], [])

    def test_transport_and_missing_usage_are_still_failures(self):
        with patch.object(self.client.opener, 'open', side_effect=OSError('fixture disconnected')):
            with self.assertRaisesRegex(RuntimeError, 'HOLDFAST_REQUEST_FAILED'):
                run_matrix.run_bfcl(self.job, self.client)
        with patch.object(self.client, 'step', return_value={'action': {'role': 'assistant', 'content': 'An answer'}}):
            with self.assertRaisesRegex(RuntimeError, 'BFCL_USAGE_UNKNOWN'):
                run_matrix.run_bfcl(self.job, self.client)

    def test_scorer_infrastructure_errors_propagate(self):
        handler = HoldfastBFCLHandler(None)
        raw = [{'math_add': '{"x": 2}'}]
        with patch('bfcl_eval.eval_checker.ast_eval.ast_checker.ast_checker',
                   side_effect=RuntimeError('scorer unavailable')):
            with self.assertRaisesRegex(RuntimeError, 'scorer unavailable'):
                evaluate_ast(handler, self.entry, raw, [])

    def test_multiple_success_retains_all_checker_fields(self):
        data = run_matrix.bfcl_data()
        entry = run_matrix.load_jsonl(data / 'BFCL_v4_multiple.json')[0]
        answers = run_matrix.load_jsonl(data / 'possible_answer/BFCL_v4_multiple.json')[0]
        self.assertEqual(entry['id'], answers['id'])
        raw = [{'triangle_properties_get': '{"side1":5,"side2":4,"side3":3}'}]
        handler = HoldfastBFCLHandler(None)
        actual = evaluate_ast(handler, entry, raw, answers['ground_truth'])
        decoded = handler.decode_ast(raw, ReturnFormat.PYTHON, False)
        expected = ast_checker(entry['function'], decoded, answers['ground_truth'],
                               Language.PYTHON, 'multiple', handler.registry_name)
        self.assertTrue(expected['valid'])
        self.assertIn('error_type', expected)
        self.assertEqual(actual, expected)

    def test_bad_task_inputs_propagate_for_both_decoder_verdicts(self):
        handler = HoldfastBFCLHandler(None)
        for raw, reason in [('text', 'decoder_failed'), ([{'f': 'null'}], 'decoder_wrong_output_format')]:
            with self.subTest(raw=raw):
                self.assertEqual(evaluate_ast(handler, self.entry, raw, [])['error_type'], 'ast_decoder:' + reason)
                for field in ('function', 'id'):
                    damaged = dict(self.entry)
                    del damaged[field]
                    with self.subTest(field=field), self.assertRaisesRegex(KeyError, field):
                        evaluate_ast(handler, damaged, raw, [])

    def matrix_reply(self, action, change_reply=None):
        # Run the real single-job writer and resume it, substituting only the wire reply.
        identity = {'git_sha': 'offline', 'implementation': {'sha256': 'fixture'}}
        job = {**self.job, 'job_id': 0, 'benchmark': 'bfcl', 'category': 'simple_python', 'seed': 0}
        manifest = {**identity, 'model': run_matrix.MODEL, 'jobs': [job], 'dataset_commits': run_matrix.PINS,
                    'released_plan': run_matrix.released_plan().model_dump(mode='json')}
        usage = {'input': 10, 'output': 3}
        sent_replies = []

        def reply(request, timeout):
            sent = json.loads(request.data)
            ids = {key: sent[key] for key in ('call_id', 'run_id')}
            accounting = successful_receipt(usage, 'unknown', **ids)
            body = {**ids, 'action': action, 'usage': dict(usage), 'accounting': accounting, 'latency_ms': 2}
            if change_reply:
                change_reply(body)
            sent_replies.append(body)
            return io.BytesIO(json.dumps(body).encode())

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / '.secrets').mkdir()
            (root / '.secrets/benchmark-token').write_text('fixture')
            results, store = root / 'rows.jsonl', root / 'artifacts'
            with patch('holdfast_client.build_opener') as opener, patch('artifacts.current_disk_usage', return_value=0):
                wire = opener.return_value.open
                wire.side_effect = reply
                for _ in range(2):
                    with results.open('a+b') as stream:
                        ledger = run_matrix.MatrixResults(stream, results, manifest, None, {})
                        done, attempts = ledger.resume(store)
                        with patch.object(run_matrix, 'ROOT', root):
                            run_matrix.run_jobs(ledger, identity, done, attempts, 1, store)
                wire.assert_called_once()
            row = json.loads(results.read_text())
            artifact = json.loads(gzip.decompress((store / row['artifact']['file']).read_bytes()))
        exchange, = artifact['exchanges']
        body, = sent_replies
        stored = {key: exchange['response'][key] for key in body}
        self.assertEqual(json.dumps(stored, sort_keys=True), json.dumps(body, sort_keys=True))
        self.assertEqual(exchange['response']['action'], action)
        self.assertEqual(row['calls'][0]['accounting'], exchange['response']['accounting'])
        return row, summarize([compact(row)])['benchmarks']['bfcl']

    def test_matrix_decoder_failure_keeps_accounted_call_unscored(self):
        action = {'role': 'assistant', 'content': '', 'toolCalls': [{'id': 'c', 'name': 'calculate_triangle_area',
                                                'args': {'base': 10, 'height': 5, 'unit': 'units'}}]}
        row, _ = self.matrix_reply(action)
        self.assertEqual((row['status'], row['reward']), ('completed', 1.0))

        class DamagedHandler(HoldfastBFCLHandler):
            def __init__(self, client):
                super().__init__(client)
                del self.is_fc_model

        with patch.object(run_matrix, 'HoldfastBFCLHandler', DamagedHandler):
            row, metrics = self.matrix_reply(action)
        self.assertEqual(row['status'], 'failed')
        self.assertNotIn('reward', row)
        self.assertEqual((metrics['original_evaluations'], metrics['input_tokens'], metrics['output_tokens']), (0, 10, 3))

    def test_matrix_requires_matching_receipt_for_returned_text(self):
        action = {'role': 'assistant', 'content': 'an answer', 'toolCalls': []}
        for defect, mutate in [
            ('accounting', lambda r: r.pop('accounting')),
            ('usage', lambda r: r.pop('usage')),
            ('empty receipt', lambda r: r.update(accounting={})),
            ('missing status', lambda r: r['accounting'].pop('status')),
            ('failed status', lambda r: r['accounting'].update(status='failed')),
            ('negative cost', lambda r: r['accounting'].update(costUsd=-1.25)),
            ('missing cost status', lambda r: r['accounting'].pop('costStatus')),
            ('missing cost', lambda r: r['accounting'].pop('costUsd')),
            ('wrong usage', lambda r: r['accounting']['usage'].update(input=1)),
            ('wrong call', lambda r: r.update(call_id='unrelated:1')),
            ('wrong receipt', lambda r: r['accounting'].update(run_id='unrelated')),
        ]:
            with self.subTest(defect=defect):
                row, metrics = self.matrix_reply(action, mutate)
                self.assertEqual(row['status'], 'failed')
                self.assertNotIn('reward', row)
                self.assertEqual((metrics['jobs'], metrics['failed'], metrics['original_evaluations']), (1, 1, 0))
        row, metrics = self.matrix_reply(action)
        self.assertEqual((row['status'], row['reward'], row['cost_status']), ('completed', 0.0, 'unknown'))
        self.assertEqual((metrics['original_evaluations'], metrics['input_tokens'], metrics['output_tokens']), (1, 10, 3))

    def test_matrix_rejects_invalid_accounting_fields(self):
        action = {'role': 'assistant', 'content': 'an answer', 'toolCalls': []}
        for field, value in [('attempts', 'unavailable'), ('attempts', [None]), ('model', 7),
                             ('provider', 'unrecognized')]:
            with self.subTest(field=field, value=value):
                row, metrics = self.matrix_reply(action, lambda r: r['accounting'].update({field: value}))
                self.assert_unscored_failure(row, metrics)
        for field in ('attempts', 'provider', 'model'):
            with self.subTest(missing=field):
                row, metrics = self.matrix_reply(action, lambda r: r['accounting'].pop(field))
                self.assert_unscored_failure(row, metrics)

    def test_matrix_validates_each_attempt(self):
        action = {'role': 'assistant', 'content': 'an answer', 'toolCalls': []}
        def with_prior_failure(reply):
            attempts = reply['accounting']['attempts']
            self.assertEqual([attempt['outcome'] for attempt in attempts], ['failed', 'success'])
            self.assertEqual([attempt['attempt'] for attempt in attempts], [1, 2])

        row, metrics = self.matrix_reply(action, with_prior_failure)
        self.assertEqual((row['status'], row['reward'], metrics['original_evaluations']), ('completed', 0.0, 1))
        for field, value in [('attempt', True), ('outcome', 'invalid'), ('costStatus', None),
                             ('usage', {'input': 10, 'output': True}), ('costUsd', -1)]:
            with self.subTest(field=field):
                def damage_prior_attempt(reply):
                    with_prior_failure(reply)
                    reply['accounting']['attempts'][0][field] = value

                row, metrics = self.matrix_reply(action, damage_prior_attempt)
                self.assert_unscored_failure(row, metrics)

    def test_matrix_scores_text_only_after_the_routers_final_success(self):
        # The router records each retried attempt as failed and ends with the successful one,
        # whose usage is the reply's. An attempt carries usage and a price exactly when its price
        # is known, and the receipt adds the prices in attempt order as doubles.
        action = {'role': 'assistant', 'content': 'an answer', 'toolCalls': []}

        def priced_retries(reply):
            reply['accounting'].update(costStatus='known', costUsd=0.6000000000000001, attempts=[
                {'attempt': 1, 'outcome': 'failed', 'costStatus': 'known', 'usage': {'input': 10, 'output': 0}, 'costUsd': 0.1},
                {'attempt': 2, 'outcome': 'failed', 'costStatus': 'known', 'usage': {'input': 10, 'output': 1}, 'costUsd': 0.2},
                {'attempt': 3, 'outcome': 'success', 'costStatus': 'known', 'usage': dict(reply['usage']), 'costUsd': 0.3}])

        row, metrics = self.matrix_reply(action, priced_retries)
        self.assertEqual((row['status'], row['reward'], row['cost_status'], row['cost_known_usd']),
                         ('completed', 0.0, 'known', 0.6000000000000001))
        self.assertEqual((metrics['original_evaluations'], metrics['cost']), (1, '$0.6 known'))
        row, metrics = self.matrix_reply(action)
        self.assertEqual((row['status'], row['reward'], row['cost_status']), ('completed', 0.0, 'unknown'))

        def attempts(reply):
            return reply['accounting']['attempts']

        def skipped_commercial_attempt(reply):
            # Only the commercial route omits an attempt that never reached the provider.
            reply['accounting']['provider'] = 'azureCommercial'
            attempts(reply)[-1]['attempt'] = 3

        row, metrics = self.matrix_reply(action, skipped_commercial_attempt)
        self.assertEqual((row['status'], row['reward'], metrics['original_evaluations']), ('completed', 0.0, 1))

        def single_success(reply):
            del attempts(reply)[0]
            attempts(reply)[0]['attempt'] = 1

        def unknown_final_price(reply):
            final = attempts(reply)[-1]
            final['costStatus'] = 'unknown'
            del final['usage'], final['costUsd']

        def two_successes(reply):
            single_success(reply)
            attempts(reply).append({**attempts(reply)[0], 'attempt': 2})
            reply['accounting']['costStatus'] = 'known'

        def known_price_missing(reply):
            attempts(reply)[0]['costStatus'] = 'known'
            reply['accounting']['costStatus'] = 'known'

        for defect, mutate in [
            ('no attempt', lambda r: r['accounting'].update(attempts=[])),
            ('no success', lambda r: attempts(r)[-1].update(outcome='failed')),
            ('success before a failure', lambda r: attempts(r).append({'attempt': 3, 'outcome': 'failed', 'costStatus': 'unknown'})),
            ('two successes', two_successes),
            ('aborted before success', lambda r: attempts(r)[0].update(outcome='aborted')),
            ('repeated attempt number', lambda r: attempts(r)[0].update(attempt=2)),
            ('attempts out of order', lambda r: attempts(r)[0].update(attempt=3)),
            ('skipped attempt number', lambda r: attempts(r)[-1].update(attempt=3)),
            ('final usage differs', lambda r: attempts(r)[-1]['usage'].update(output=6)),
            ('final usage missing', lambda r: attempts(r)[-1].pop('usage')),
            ('final price missing', lambda r: attempts(r)[-1].pop('costUsd')),
            ('final price unknown', unknown_final_price),
            ('known price missing', known_price_missing),
            ('unknown price reported', lambda r: attempts(r)[0].update(costUsd=0)),
            ('known total despite unknown attempt', lambda r: r['accounting'].update(costStatus='known')),
            ('unknown total of known prices', single_success),
            ('total differs', lambda r: r['accounting'].update(costUsd=0.5)),
            ('total of the attempts summed exactly', lambda r: (priced_retries(r), r['accounting'].update(costUsd=0.6))),
        ]:
            with self.subTest(defect=defect):
                row, metrics = self.matrix_reply(action, mutate)
                self.assert_unscored_failure(row, metrics)
                self.assertEqual(row['error_code'], 'RuntimeError')
                self.assertEqual((metrics['input_tokens'], metrics['output_tokens']), (10, 3))

    def test_matrix_rejects_boolean_receipt_tokens_equal_to_wire_integer(self):
        def boolean_token(reply):
            reply['usage']['output'] = 1
            reply['accounting']['attempts'][-1]['usage']['output'] = 1
            reply['accounting']['usage']['output'] = True

        action = {'role': 'assistant', 'content': 'an answer', 'toolCalls': []}
        row, metrics = self.matrix_reply(action, boolean_token)
        self.assert_unscored_failure(row, metrics)

    def test_provider_matches_step_accounting_contract(self):
        usage = {'input': 10, 'output': 1}
        for profile in ('C0', 'C4-compact'):
            with self.subTest(profile=profile):
                client = HoldfastClient('http://127.0.0.1:18080', 'fixture', profile=profile)
                receipt = successful_receipt(usage, 'known', run_id=client.run_id, call_id=client.run_id + ':1')
                receipt['provider'] = 'azureCommercial'
                body = {'run_id': client.run_id, 'call_id': receipt['call_id'], 'usage': usage, 'latency_ms': 1,
                        'action': {'role': 'assistant', 'content': 'an answer', 'toolCalls': []}, 'accounting': receipt}
                with patch.object(client.opener, 'open', return_value=io.BytesIO(json.dumps(body).encode())):
                    if profile == 'C0':
                        self.assertEqual(run_matrix.run_bfcl(self.job, client)['reward'], 0)
                    else:
                        with self.assertRaisesRegex(RuntimeError, 'BFCL_ACCOUNTING_INVALID'):
                            run_matrix.run_bfcl(self.job, client)

    def test_matrix_scores_only_assistant_text(self):
        text = {'content': 'an answer', 'toolCalls': []}
        row, metrics = self.matrix_reply({**text, 'role': 'assistant'})
        self.assertEqual((row['status'], row['reward'], metrics['original_evaluations']), ('completed', 0.0, 1))
        for damaged in ({**text, 'role': 'user'}, text):
            with self.subTest(action=damaged):
                row, metrics = self.matrix_reply(damaged)
                self.assert_unscored_failure(row, metrics)

    def assert_unscored_failure(self, row, metrics):
        self.assertEqual(row['status'], 'failed')
        self.assertNotIn('reward', row)
        self.assertEqual((metrics['jobs'], metrics['failed'], metrics['original_evaluations']), (1, 1, 0))

    def test_decoder_fault_on_malformed_input_is_not_a_syntax_diagnostic(self):
        handler = HoldfastBFCLHandler(None)
        for raw in ('a text answer', [{'f': '{'}], [{'f': '{}'}]):
            with self.subTest(raw=raw), patch.object(handler, 'decode_ast', side_effect=ValueError('decoder offline')):
                with self.assertRaisesRegex(ValueError, 'decoder offline'):
                    evaluate_ast(handler, self.entry, raw, [])

    def test_matrix_requires_receipt_for_non_object_arguments(self):
        action = {'role': 'assistant', 'content': '', 'toolCalls': [{'id': 'c', 'name': 'calculate_triangle_area', 'args': None}]}
        row, _ = self.matrix_reply(action)
        self.assertEqual((row['status'], row['error_type']), ('completed', 'ast_decoder:decoder_wrong_output_format'))
        row, metrics = self.matrix_reply(action, lambda r: r.update(accounting=None))
        self.assertEqual((row['status'], metrics['original_evaluations']), ('failed', 0))
        self.assertNotIn('reward', row)

    def test_json_reader_fault_on_valid_arguments_propagates(self):
        handler = HoldfastBFCLHandler(None)
        with patch('json.loads', side_effect=ValueError('reader unavailable')):
            with self.assertRaisesRegex(ValueError, 'reader unavailable'):
                evaluate_ast(handler, self.entry, [{'f': '{}'}], [])

    def test_matrix_preserves_text_only_for_valid_action(self):
        action = {'role': 'assistant', 'content': 'an answer', 'toolCalls': []}
        row, metrics = self.matrix_reply(action)
        self.assertEqual((row['status'], row['reward'], metrics['original_evaluations']),
                         ('completed', 0.0, 1))
        for damaged in ({'role': 'assistant', 'content': action['content']},
                        {**action, 'toolCalls': {}}, {**action, 'toolCalls': ''},
                        {**action, 'toolCalls': None}, {**action, 'content': None}):
            with self.subTest(damaged=damaged):
                row, metrics = self.matrix_reply(damaged)
                self.assertEqual(row['status'], 'failed')
                self.assertNotIn('reward', row)
                self.assertEqual((metrics['jobs'], metrics['original_evaluations']), (1, 0))

    def test_matrix_distinguishes_json_reader_fault_from_model_error(self):
        action = {'role': 'assistant', 'content': '', 'toolCalls': [{'id': 'c', 'name': 'calculate_triangle_area',
                                                'args': {'base': 10, 'height': 5, 'unit': 'units'}}]}
        row, _ = self.matrix_reply(action)
        self.assertEqual((row['status'], row['reward']), ('completed', 1.0))

        def score_with_reader_fault(handler, entry, raw, answers):
            with patch.object(json.JSONDecoder, 'raw_decode', side_effect=ValueError('reader offline')):
                return evaluate_ast(handler, entry, raw, answers)

        with patch.object(run_matrix, 'evaluate_ast', score_with_reader_fault):
            row, metrics = self.matrix_reply(action)
        self.assertEqual(row['status'], 'failed')
        self.assertNotIn('reward', row)
        self.assertEqual((metrics['jobs'], metrics['original_evaluations'],
                          metrics['input_tokens'], metrics['output_tokens']), (1, 0, 10, 3))

    def test_json_reader_fault_can_report_syntax_error_for_valid_input(self):
        handler = HoldfastBFCLHandler(None)
        error = json.JSONDecodeError('Expecting value', '{}', 0)
        with patch.object(json.JSONDecoder, 'raw_decode', side_effect=error):
            with self.assertRaises(json.JSONDecodeError) as caught:
                evaluate_ast(handler, self.entry, [{'f': '{}'}], [])
        self.assertIs(caught.exception, error)

    def test_nonfinite_cost_cannot_authorize_text_score(self):
        usage = {'input': 2, 'output': 1}
        for cost in (float('nan'), float('inf'), -float('inf')):
            reply = {'call_id': self.client.run_id + ':1', 'latency_ms': 2, 'usage': usage,
                     'action': {'role': 'assistant', 'content': 'an answer', 'toolCalls': []},
                     'accounting': {**successful_receipt(usage, 'unknown'), 'costUsd': cost}}
            with self.subTest(cost=cost), patch.object(self.client, 'step', return_value=reply):
                with self.assertRaisesRegex(RuntimeError, 'BFCL_ACCOUNTING_INVALID'):
                    run_matrix.run_bfcl(self.job, self.client)
