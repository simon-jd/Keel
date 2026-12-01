from decimal import Decimal
import gzip
import json
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def row(job, success, latency, status='completed', attempt=1, bench='tau2', domain='airline', seed=0, tokens=(10, 2), cost='known'):
    # Every receipt from the model router reports its price; a local model's is 0.
    calls = [{'accounting': {'usage': {'input': tokens[0], 'output': tokens[1]}, 'costUsd': 0, 'costStatus': cost}}]
    r = {'job_id': job, 'benchmark': bench, 'task_id': str(job), 'seed': seed, 'attempt': attempt,
         'status': status, 'success': success, 'reward': float(success) if status == 'completed' else None,
         'latency_ms': latency, 'calls': calls, 'cost_known_usd': 0, 'cost_status': cost, 'model': {'name': 'm'}}
    r.update({'category': 'simple_python'} if bench == 'bfcl' else {'domain': domain})
    return r


def strict(data):
    """Parse like an independent strict reader: exact numbers, no NaN or Infinity."""
    def reject(token):
        raise ValueError(token)
    return json.loads(data.decode('utf-8'), parse_float=Decimal, parse_int=Decimal, parse_constant=reject)


def base_writer_row(job, receipts):
    """A row as the base matrix writer published it."""
    saved = row(job, False, 5, status='failed', bench='bfcl')
    records = [{'accounting': receipt, 'call_id': f'run:{index + 1}'} for index, receipt in enumerate(receipts)]
    # The base accounting_fields, verbatim: a receipt without a price added 0 to a known total.
    accounting = [r.get('accounting') or {} for r in records]
    known = len(accounting) == len(records) and all(r.get('costStatus') == 'known' for r in accounting)
    saved.update(calls=records, cost_known_usd=sum(r.get('costUsd', 0) for r in accounting),
                 cost_status='known' if known else 'unknown')
    return saved


def priced_row(job, tokens=5):
    saved = row(job, False, 1, status='failed', bench='bfcl')
    saved['calls'] = [{'accounting': {'usage': {'input': tokens, 'output': 1}, 'costUsd': 'PRICE', 'costStatus': 'known'}}]
    return saved


class BenchmarkSummaryTests(unittest.TestCase):
    def test_latest_attempt_per_job_id_even_when_task_ids_repeat_across_seeds(self):
        from benchmark_summary import latest
        rows = [row(0, False, 1, status='incomplete'), row(0, True, 5, attempt=2), row(1, False, 3, seed=1)]
        rows[2]['task_id'] = '0'
        self.assertEqual({j: r['attempt'] for j, r in latest(rows).items()}, {0: 2, 1: 1})

    def test_compact_keeps_outcome_tokens_and_cost_without_trajectories(self):
        from benchmark_summary import compact
        c = compact(row(3, True, 12.345, tokens=(100, 7)))
        self.assertEqual(c, {'job_id': 3, 'benchmark': 'tau2', 'cell': 'airline', 'task_id': '3', 'seed': 0, 'attempt': 1,
                             'status': 'completed', 'success': True, 'reward': 1.0, 'latency_ms': 12.3, 'calls': 1,
                             'input_tokens': 100, 'output_tokens': 7, 'cost_status': 'known', 'cost_known_usd': 0})

    def test_cli_summarizes_saved_rows_with_damaged_receipts(self):
        import benchmark_summary

        failed = row(0, False, 2, status='failed', bench='bfcl', tokens=(7, '120'))
        failed['calls'].extend([
            {'accounting': {'usage': {'input': False, 'output': 2}, 'costUsd': 0.75, 'costStatus': 'unknown'}},
            {'accounting': {'usage': {'input': -3, 'output': 9.5}, 'costUsd': -1}},
            {'accounting': {'usage': 'unknown', 'costUsd': None}},
            {'accounting': ['unknown']},
        ])
        failed['cost_known_usd'] = -0.25
        with tempfile.TemporaryDirectory() as tmp:
            source, target = Path(tmp) / 'rows.jsonl', Path(tmp) / 'summary'
            original = (json.dumps(failed) + '\n').encode()
            source.write_bytes(original)
            with patch.object(sys, 'argv', ['benchmark_summary.py', str(source), str(target)]):
                benchmark_summary.main()
            self.assertEqual(source.read_bytes(), original)
            metrics = json.loads((target / 'summary.json').read_bytes())['benchmarks']['bfcl']
            self.assertEqual((metrics['jobs'], metrics['failed'], metrics['original_evaluations']), (1, 1, 0))
            self.assertEqual((metrics['input_tokens'], metrics['output_tokens']), (7, 2))
            self.assertEqual(metrics['cost'], 'unknown; known subtotal $0.75')

    def test_each_token_count_needs_nonnegative_integer_evidence(self):
        from benchmark_summary import compact
        for value in (True, False, -1, '120', None, [], {}, 1.5, 2 ** 1024):
            with self.subTest(value=value):
                job = compact(row(2, False, 1, status='failed', tokens=(value, 3)))
                self.assertEqual((job['input_tokens'], job['output_tokens']), (0, 3))

    def test_legacy_row_only_cost_requires_a_valid_reported_subtotal(self):
        from benchmark_summary import compact

        saved = row(3, False, 1, status='failed')
        saved.update(calls=[], cost_known_usd=0.25)
        self.assertEqual(compact(saved)['cost_known_usd'], 0.25)
        for value in (None, True, -1):
            with self.subTest(value=value):
                job = compact({**saved, 'cost_known_usd': value})
                self.assertEqual((job['cost_status'], job['cost_known_usd']), ('unknown', 0))

    def run_cli(self, data, *archives):
        """Summarize saved bytes; neither the rows nor their archives may change."""
        import benchmark_summary

        with tempfile.TemporaryDirectory() as tmp:
            source, target = Path(tmp) / 'rows.jsonl', Path(tmp) / 'summary'
            source.write_bytes(data)
            stored = {Path(tmp) / f'{index}.json.gz': blob for index, blob in enumerate(archives)}
            for path, blob in stored.items():
                path.write_bytes(blob)
            with patch.object(sys, 'argv', ['benchmark_summary.py', str(source), str(target)]), patch('builtins.print'):
                benchmark_summary.main()
            self.assertEqual(source.read_bytes(), data)
            for path, blob in stored.items():
                self.assertEqual(path.read_bytes(), blob)
            jobs = (target / 'jobs.jsonl').read_bytes()
            return [strict(line) for line in jobs.splitlines()], strict((target / 'summary.json').read_bytes()), jobs

    def test_base_writer_zero_for_an_unpriced_receipt_is_not_a_known_price(self):
        usage = {'input': 240, 'output': 34}
        paid = {'attempt': 1, 'outcome': 'success', 'costStatus': 'known', 'usage': usage, 'costUsd': 0.75}
        retried = {'attempt': 1, 'outcome': 'failed', 'costStatus': 'known', 'usage': usage, 'costUsd': 0.25}
        receipt = {'status': 'success', 'usage': usage, 'costUsd': 0.75, 'costStatus': 'known', 'attempts': [paid]}
        unpriced = {key: value for key, value in receipt.items() if key != 'costUsd'}
        cases = {
            'priced': (receipt, 'known', Decimal('0.75'), '$0.75 known'),
            # The base writer published this as $0 known although its attempt paid $0.75.
            'unpriced-paid-attempt': (unpriced, 'unknown', Decimal('0.75'), 'unknown; known subtotal $0.75'),
            'unpriced': ({**unpriced, 'attempts': []}, 'unknown', 0, 'unknown; known subtotal $0'),
            'unpriced-unknown-attempt': ({**unpriced, 'attempts': [{'attempt': 1, 'outcome': 'failed', 'costStatus': 'unknown'}]},
                                         'unknown', 0, 'unknown; known subtotal $0'),
            # A damaged attempt amount leaves the call total unsupported.
            'damaged-attempt': ({**receipt, 'attempts': [{**paid, 'costUsd': None}]}, 'unknown', Decimal('0.75'),
                                'unknown; known subtotal $0.75'),
            'damaged-total-with-retry': ({**receipt, 'costUsd': -1, 'attempts': [retried, paid]}, 'unknown', 1,
                                         'unknown; known subtotal $1'),
            'attempts-not-a-list': ({**receipt, 'attempts': 'unavailable'}, 'unknown', Decimal('0.75'),
                                    'unknown; known subtotal $0.75'),
            'attempt-not-an-object': ({**receipt, 'attempts': [paid, None]}, 'unknown', Decimal('0.75'),
                                      'unknown; known subtotal $0.75'),
        }
        for name, (accounting, status, subtotal, cost) in cases.items():
            with self.subTest(case=name):
                saved = base_writer_row(4, [accounting])
                self.assertEqual(saved['cost_status'], 'known')
                data = (json.dumps(saved) + '\n').encode()
                archive = gzip.compress(json.dumps({'metadata': saved}).encode(), mtime=0)
                (job,), summary, _ = self.run_cli(data, archive)
                self.assertEqual((job['cost_status'], job['cost_known_usd']), (status, subtotal))
                metrics = summary['benchmarks']['bfcl']
                self.assertEqual((metrics['jobs'], metrics['failed'], metrics['cost']), (1, 1, cost))
                self.assertEqual((metrics['input_tokens'], metrics['output_tokens']), (240, 34))

    def test_cost_totals_beyond_the_double_range_stay_exact_and_readable(self):
        def priced(job, *amounts, cost='known'):
            saved = row(job, True, 1, bench='bfcl', cost=cost)
            saved['calls'] = [{'accounting': {'usage': {'input': 1, 'output': 1}, 'costUsd': amount, 'costStatus': cost}}
                              for amount in amounts]
            return saved

        largest = sys.float_info.max
        # The exact sum adds each price as its JSON spelling.
        exact = Decimal(repr(largest))
        cases = {
            'float-jobs': ([priced(0, 1e308), priced(1, 1e308)], '$2e+308 known', [Decimal('1e308')] * 2),
            'integer-jobs': ([priced(0, 10 ** 308), priced(1, 10 ** 308)], '$2e+308 known', [10 ** 308] * 2),
            'mixed-jobs': ([priced(0, 10 ** 308), priced(1, 1e308)], '$2e+308 known', [10 ** 308, Decimal('1e308')]),
            'one-job': ([priced(0, 1e308, 1e308)], '$2e+308 known', [2 * 10 ** 308]),
            'unknown': ([priced(0, 1.5e308, cost='unknown'), priced(1, 1.5e308)], 'unknown; known subtotal $3e+308',
                        [Decimal('1.5e308')] * 2),
            # Healthy totals are the built-in float sum, as before: 1.7, not 1.7000000000000002.
            'healthy': ([priced(0, 0.75, 0.75), priced(1, 0.1, 0.1)], '$1.7 known', [Decimal('1.5'), Decimal('0.2')]),
            # And in call order: 0.30000000000000004, not the exact 0.3.
            'healthy-binary': ([priced(0, 0.1, 0.2)], '$0.3 known', [Decimal('0.30000000000000004')]),
            # Exact totals with a fraction are retained wire numbers, not Python integers.
            'fraction-one-job': ([priced(0, largest, largest, 0.5)], '$3.59539e+308 known', [Decimal(f'{2 * int(exact)}.5')]),
            'fraction-jobs': ([priced(0, largest, largest), priced(1, 0.1)], '$3.59539e+308 known', [2 * exact, Decimal('0.1')]),
        }
        for name, (saved, cost, subtotals) in cases.items():
            with self.subTest(case=name):
                data = ''.join(json.dumps(r) + '\n' for r in saved).encode()
                jobs, summary, _ = self.run_cli(data)
                self.assertEqual([job['cost_known_usd'] for job in jobs], subtotals)
                self.assertEqual(summary['benchmarks']['bfcl']['cost'], cost)
                self.assertEqual(summary['benchmarks']['bfcl']['jobs'], len(saved))

    def test_row_without_a_complete_price_stays_unknown_beside_known_receipts(self):
        from benchmark_summary import compact

        receipt = {'usage': {'input': 4, 'output': 1}, 'costUsd': 0.25, 'costStatus': 'known'}
        # A call sent without a receipt (len(records) < calls), and an attempt interrupted with a call in flight.
        unreceipted = {**row(5, False, 3, status='failed'), 'calls': [{'accounting': receipt}] * 2,
                       'cost_status': 'unknown', 'cost_known_usd': 0.5}
        interrupted = {**row(6, False, 3, status='incomplete'), 'calls': [{'accounting': receipt}],
                       'cost_status': 'unknown', 'cost_known_usd': 0.25, 'pending_call_ids': ['run:2']}
        unknown_receipt = {**row(7, False, 3, status='failed'), 'calls': [{'accounting': {**receipt, 'costStatus': 'unknown'}}],
                           'cost_status': 'known', 'cost_known_usd': 0.25}
        self.assertEqual((compact(unknown_receipt)['cost_status'], compact(unknown_receipt)['cost_known_usd']), ('unknown', 0.25))
        for saved, subtotal in ((unreceipted, 0.5), (interrupted, 0.25)):
            with self.subTest(job=saved['job_id']):
                self.assertEqual((compact(saved)['cost_status'], compact(saved)['cost_known_usd']), ('unknown', subtotal))
        _, summary, _ = self.run_cli(''.join(json.dumps(r) + '\n' for r in (unreceipted, interrupted)).encode())
        self.assertEqual(summary['benchmarks']['tau2']['cost'], 'unknown; known subtotal $0.75')

    def test_retained_receipt_tokens_are_unusable_amounts_and_counts(self):
        near = b'1.7976931348623158e308'
        lines = [
            # Each price reads as a finite double to an ordinary decoder, but is outside the range on the wire.
            json.dumps(priced_row(0)).encode().replace(b'"PRICE"', near),
            json.dumps(priced_row(1)).encode().replace(b'"PRICE"', b'3e-324'),
            json.dumps(priced_row(2)).encode().replace(b'"PRICE"', b'1e400'),
            # An ordinary decoder rejects this count outright.
            json.dumps(priced_row(3, tokens='COUNT')).encode().replace(b'"PRICE"', b'0').replace(b'"COUNT"', b'9' * 4400),
            # A row-level subtotal is used only without calls.
            json.dumps({**priced_row(4), 'calls': [], 'cost_known_usd': 'TOTAL'}).encode().replace(b'"TOTAL"', b'9' * 4400),
            # A legacy constant and an exact integer beyond every double are not amounts either.
            json.dumps(priced_row(5)).encode().replace(b'"PRICE"', b'Infinity'),
            json.dumps(priced_row(6)).encode().replace(b'"PRICE"', str(10 ** 400).encode()),
        ]
        with self.assertRaises(ValueError):
            json.loads(lines[3])
        jobs, summary, _ = self.run_cli(b'\n'.join(lines) + b'\n')
        self.assertEqual([(job['cost_status'], job['cost_known_usd']) for job in jobs],
                         [('unknown', 0)] * 3 + [('known', 0)] + [('unknown', 0)] * 3)
        self.assertEqual([job['input_tokens'] for job in jobs], [5, 5, 5, 0, 0, 5, 5])
        metrics = summary['benchmarks']['bfcl']
        self.assertEqual((metrics['jobs'], metrics['failed'], metrics['cost']), (7, 7, 'unknown; known subtotal $0'))

    def test_ordinary_jobs_file_keeps_the_base_bytes(self):
        from benchmark_summary import compact
        saved = [row(0, True, 1.25, domain='café'), row(1, False, 2, status='failed', bench='bfcl', tokens=(3, 4))]
        saved[0]['task_id'] = 'naïve €'
        _, _, data = self.run_cli(''.join(json.dumps(r) + '\n' for r in saved).encode())
        self.assertEqual(data, ''.join(json.dumps(compact(r)) + '\n' for r in saved).encode())

    def test_summary_counts_failures_in_denominators_and_marks_unknown_cost(self):
        from benchmark_summary import compact, summarize
        jobs = [compact(r) for r in [row(0, True, 10), row(1, False, 20, status='failed', cost='unknown'), row(2, False, 30, domain='retail'),
                                     row(3, True, 40, bench='bfcl', domain=None)]]
        s = summarize(jobs)
        self.assertEqual(s['cells']['tau2/airline'], {'jobs': 2, 'successes': 1, 'original_evaluations': 1, 'failed': 1, 'incomplete': 0,
                                                     'success_rate': 0.5, 'latency_ms': {'mean': 15.0, 'median': 15.0, 'p95': 20.0},
                                                     'input_tokens': 20, 'output_tokens': 4, 'cost': 'unknown; known subtotal $0'})
        self.assertEqual(s['benchmarks']['tau2']['jobs'], 3)
        self.assertEqual(s['benchmarks']['tau2']['successes'], 1)
        self.assertEqual(s['benchmarks']['bfcl']['cost'], '$0 known')
        self.assertEqual(s['cells']['bfcl/simple_python']['jobs'], 1)


if __name__ == '__main__':
    unittest.main()
