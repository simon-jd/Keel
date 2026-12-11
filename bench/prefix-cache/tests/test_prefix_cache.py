"""Recording, rendering, replay, report and check of the prefix-cache measurement, without a GPU or a model."""
import contextlib
import copy
import http.server
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import check  # noqa: E402
import record  # noqa: E402
import replay  # noqa: E402
import report  # noqa: E402

FIXTURE = HERE / 'fixtures/two-trajectories.jsonl'
PREREGISTRATION = replay.load_preregistration()


def rows_of(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines()]


class LayoutTests(unittest.TestCase):
    """The kernel's request builder, called through render.ts on the two fixture trajectories."""

    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.rendered, cls.proof = replay.render(FIXTURE, Path(cls.temporary.name) / 'rendered.jsonl')

    def runs(self):
        runs = {}
        for request in self.rendered:
            if request['kind'] == 'turn':
                runs.setdefault(request['run_id'], []).append(request)
        return runs

    def test_the_kernel_builder_reproduces_every_recorded_request(self):
        recorded = rows_of(FIXTURE)
        self.assertEqual(self.proof['rebuilt_equal'], len(recorded))
        for source, request in zip(recorded, self.rendered):
            if source['profile'] == 'C4-compact':
                self.assertEqual(request['layouts']['stable_prefix'], source['body']['messages'])

    def test_both_layouts_carry_the_same_messages_and_only_the_order_differs(self):
        moved = 0
        for request in self.rendered:
            stable, dynamic = (copy.deepcopy(request['layouts'][name]) for name in replay.LAYOUTS)
            if request['kind'] == 'compaction':
                self.assertEqual(stable, dynamic)
                continue
            state = stable.pop()
            self.assertTrue(state['content'].startswith(replay.STATE_PREFIX))
            system = stable.pop(0)['content'] if stable[0]['role'] == 'system' else ''
            first = dynamic.pop(0)
            self.assertEqual(first, {'role': 'system', 'content': f'{system}\n\n{state["content"]}'})
            self.assertEqual(stable, dynamic)
            moved += 1
        self.assertGreater(moved, 10)

    def test_stable_prefix_keeps_the_prompt_prefix_up_to_the_previous_state_message(self):
        pairs = 0
        for requests in self.runs().values():
            for previous, current in zip(requests, requests[1:]):
                if current['causes']['stable_prefix'] in ('compacted', 'tools_changed'):
                    continue
                before, after = previous['layouts']['stable_prefix'], current['layouts']['stable_prefix']
                self.assertEqual(previous['body'].get('tools'), current['body'].get('tools'))
                self.assertEqual(after[:len(before) - 1], before[:-1])
                self.assertTrue(before[-1]['content'].startswith(replay.STATE_PREFIX))
                pairs += 1
        self.assertGreaterEqual(pairs, 5)

    def test_miss_causes_name_the_first_difference_from_the_previous_turn(self):
        by_run = {run: [r['causes'] for r in requests] for run, requests in self.runs().items()}
        c2 = by_run['c2-run']
        self.assertEqual([c['stable_prefix'] for c in c2], ['first_turn', 'state_moved', 'state_moved', 'compacted', 'state_moved', 'state_moved'])
        self.assertEqual([c['dynamic_system'] for c in c2], ['first_turn', 'state_changed', 'none', 'compacted', 'none', 'none'])
        c4 = by_run['c4-run']
        self.assertEqual([c['stable_prefix'] for c in c4], ['first_turn', 'tools_changed', 'state_moved', 'state_moved', 'state_moved', 'state_moved'])
        self.assertEqual([c['dynamic_system'] for c in c4], ['first_turn', 'tools_changed', 'state_changed', 'none', 'state_changed', 'none'])
        compaction = [r for r in self.rendered if r['kind'] == 'compaction']
        self.assertEqual([r['causes']['stable_prefix'] for r in compaction], ['compaction_call'])

    def test_an_in_place_rewrite_of_an_old_message_is_its_own_cause(self):
        previous = {'messages': [{'role': 'user', 'content': 'a'}, {'role': 'tool', 'content': 'b'}], 'tools': []}
        current = {'messages': [{'role': 'user', 'content': 'a'}, {'role': 'tool', 'content': '[expired]'}], 'tools': []}
        self.assertEqual(replay.miss_cause(previous, current), 'rewritten_in_place')

    def test_the_state_derived_from_the_history_matches_the_recorded_state_messages(self):
        self.assertEqual(self.proof['derived_state_mismatches'], 0)
        self.assertGreater(self.proof['derived_state_checked'], 5)

    def test_a_plan_item_with_its_own_bullet_is_the_same_state(self):
        rendered = [{'run_id': 'r', 'state': {'plan': ['a', 'b', 'c'], 'progress': ''}}]
        self.assertEqual(replay.final_state_differences(rendered, {'r': {'plan': ['a', 'b\n- c'], 'progress': ''}}), [])
        self.assertEqual(replay.final_state_differences(rendered, {'r': {'plan': ['a', 'b'], 'progress': ''}}), ['r'])

    def test_prepare_counts_the_replayed_requests_and_not_the_recorded_ones(self):
        raw = Path(self.temporary.name) / 'capped'
        design = {**PREREGISTRATION['design'], 'calls_per_task_max': 5}

        def requests_of(profile):
            path = Path(self.temporary.name) / f'{profile}.jsonl'
            path.write_text(''.join(json.dumps(row) + '\n' for row in rows_of(FIXTURE) if row['profile'] == profile))
            return path
        with contextlib.redirect_stdout(io.StringIO()):
            replay.prepare(None, raw, design, requests_of)
        for profile in design['recording']['profiles']:
            prepared = json.loads((raw / 'prepared' / f'{profile}.json').read_text())
            self.assertEqual((prepared['requests'], prepared['recorded_requests']), (5, 7))

    def test_a_request_the_kernel_would_not_have_built_is_refused(self):
        rows = rows_of(FIXTURE)
        target = next(r for r in rows if r['profile'] == 'C4-compact')
        target['body']['messages'].insert(1, {'role': 'system', 'content': target['body']['messages'][-1]['content']})
        broken = Path(self.temporary.name) / 'broken.jsonl'
        broken.write_text(''.join(json.dumps(r) + '\n' for r in rows))
        with self.assertRaisesRegex(replay.ReplayError, 'NOT_THE_KERNEL_REQUEST'):
            replay.render(broken, Path(self.temporary.name) / 'broken-out.jsonl')


class DesignTests(unittest.TestCase):
    def test_the_registered_cell_order_is_seeded_complete_and_mirrored(self):
        design = PREREGISTRATION['design']
        order = replay.cell_order(design)
        self.assertEqual(order, PREREGISTRATION['cell_order'])
        self.assertEqual(len(order), 2)
        first, second = order
        self.assertEqual([block['prefix_caching'] for block in first], ['on', 'off'])
        self.assertEqual([block['prefix_caching'] for block in second], ['off', 'on'])
        for block in first:
            mirror = next(b for b in second if b['prefix_caching'] == block['prefix_caching'])
            self.assertEqual(mirror['cells'], block['cells'][::-1])
            self.assertEqual(len({tuple(cell) for cell in block['cells']}), 12)

    def test_sessions_are_capped_and_start_with_the_longest(self):
        rows = [{'task_id': t, 'n': n} for t, count in (('a', 2), ('b', 5), ('c', 5)) for n in range(count)]
        sessions = replay.select_sessions(rows, 3)
        self.assertEqual([(s['task_id'], len(s['requests'])) for s in sessions], [('b', 3), ('c', 3), ('a', 2)])

    def test_the_replayed_request_fixes_the_output_length_and_keeps_the_prompt(self):
        request = {'layouts': {'stable_prefix': [{'role': 'user', 'content': 'x'}]}, 'body': {'model': 'keel-local', 'max_tokens': 4096, 'tools': []},
                   'recorded': {'completion_tokens': 37}}
        body = replay.replay_body(request, 'stable_prefix')
        self.assertEqual((body['max_tokens'], body['min_tokens'], body['ignore_eos'], body['stream']), (37, 37, True, True))
        self.assertEqual(body['messages'], [{'role': 'user', 'content': 'x'}])
        self.assertTrue(body['stream_options']['include_usage'])


class PairedComparisonTests(unittest.TestCase):
    def test_the_difference_is_split_by_state_change(self):
        def run(layout, rows):
            return {'profile': 'C4-compact', 'prefix_caching': 'on', 'sessions': 1, 'repetition': 1, 'layout': layout,
                    'rows': [{'turn': turn, 'call_id': str(turn), 'ttft_ms': ttft, 'cause': cause} for turn, ttft, cause in rows]}

        got, = report.compare([run('stable_prefix', [(4, 1, 'state_moved'), (5, 50, 'state_moved'), (6, 50, 'state_moved'), (7, 60, 'state_moved')]),
                               run('dynamic_system', [(4, 900, 'state_changed'), (5, 45, 'none'), (6, 450, 'state_changed'), (7, 54, 'none')])])
        self.assertEqual((3, -5.0), (got['pairs'], got['median_difference_ms']))
        self.assertEqual({'pairs': 1, 'median_difference_ms': 400.0}, got['after_state_change'])
        self.assertEqual({'pairs': 2, 'median_difference_ms': -5.5}, got['other_turns'])


class DryRunTests(unittest.TestCase):
    """The whole path against the in-process stand-in server: 24 cells, report and check."""

    @classmethod
    def setUpClass(cls):
        cls.temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.temporary.cleanup)
        cls.work = Path(cls.temporary.name)
        cls.done = subprocess.run([sys.executable, '-B', str(HERE / 'replay.py'), '--dry-run', '--keep', str(cls.work)],
                                  cwd=ROOT, capture_output=True, text=True, timeout=300)

    def summary(self):
        return json.loads((self.work / 'report/summary.json').read_text())

    def test_the_dry_run_passes_on_two_trajectories_without_a_gpu(self):
        self.assertEqual(self.done.returncode, 0, self.done.stderr[-2000:])
        event = json.loads(self.done.stdout.splitlines()[-1])
        self.assertEqual((event['event'], event['trajectories'], event['cells']), ('prefix_cache_dry_run', 2, 24))

    def test_a_null_metric_always_has_a_reason(self):
        for cell in self.summary()['cells']:
            for name in report.METRICS:
                if cell[name] is None:
                    self.assertIn(cell['unavailable'][name], PREREGISTRATION['unavailable_reasons'], (cell, name))
                else:
                    self.assertNotIn(name, cell['unavailable'])
            self.assertEqual(cell['cached_share'] is None, cell['prefix_caching'] == 'off')
            self.assertIsNone(cell['phase_ms']['tools'])

    def test_check_accepts_the_report_and_rejects_a_changed_number_or_a_missing_cell(self):
        self.assertEqual(check.problems(self.work / 'report', raw=self.work / 'raw'), [])
        with tempfile.TemporaryDirectory() as temporary:
            copy_dir = Path(temporary)
            for name in ('summary.json', 'README.md'):
                (copy_dir / name).write_text((self.work / 'report' / name).read_text())
            summary = self.summary()
            summary['cells'][0]['requests'] += 1
            (copy_dir / 'summary.json').write_text(json.dumps(summary))
            self.assertTrue(any('summary.json' in p for p in check.problems(copy_dir, raw=self.work / 'raw')))
            summary = self.summary()
            summary['cells'].pop()
            (copy_dir / 'summary.json').write_text(json.dumps(summary))
            self.assertTrue(any('24 cells' in p for p in check.problems(copy_dir, raw=self.work / 'raw')))

    def test_a_finished_cell_is_not_run_again(self):
        cells = sorted((self.work / 'raw/cells').glob('*.json'))
        self.assertEqual(len(cells), 48)
        block = PREREGISTRATION['cell_order'][0][0]
        self.assertEqual(replay.open_cells(self.work / 'raw', 1, block), [])


class ReportTests(unittest.TestCase):
    def test_percentiles_interpolate(self):
        self.assertEqual(report.percentile([1, 2, 3, 4], 50), 2.5)
        self.assertAlmostEqual(report.percentile([10, 20, 30], 95), 29.0)

    def test_the_decision_follows_the_registered_rule(self):
        def cells(stable, dynamic):
            return [{'profile': 'C4-compact', 'layout': layout, 'prefix_caching': 'on', 'sessions': s,
                     'ttft_from_turn5_ms': {'per_repetition_p50': values[i]}}
                    for layout, values in (('stable_prefix', stable), ('dynamic_system', dynamic)) for i, s in enumerate((1, 4, 8))]
        rule = PREREGISTRATION['decision']
        faster = cells([[50, 50], [50, 50], [100, 100]], [[100, 100]] * 3)
        self.assertEqual(report.decide(faster, 'C4-compact', rule)['faster_layout'], 'stable_prefix')
        one_repetition = cells([[50, 99], [50, 99], [100, 100]], [[100, 100]] * 3)
        self.assertIsNone(report.decide(one_repetition, 'C4-compact', rule)['faster_layout'])
        mixed = cells([[50, 50], [50, 50], [200, 200]], [[100, 100]] * 3)
        self.assertIsNone(report.decide(mixed, 'C4-compact', rule)['faster_layout'])

    def test_metrics_are_summed_over_labels(self):
        text = ('# HELP x\nvllm:prefix_cache_hits_total{engine="0",model_name="keel-local"} 32.0\n'
                'vllm:request_queue_time_seconds_sum{engine="0"} 1.5\n'
                'vllm:cache_config_info{block_size="16",enable_prefix_caching="False",num_gpu_blocks="10"} 1.0\n')
        values, config = replay.parse_metrics(text)
        self.assertEqual(values['vllm:prefix_cache_hits_total'], 32.0)
        self.assertEqual(values['vllm:request_queue_time_seconds_sum'], 1.5)
        self.assertEqual(config['enable_prefix_caching'], 'False')


class RecordTests(unittest.TestCase):
    def wire(self, messages, names, usage, status=200):
        return {'status': status, 'usage': usage and {'prompt_tokens': usage[0], 'completion_tokens': usage[1]},
                'body': {'messages': [{}] * messages, 'tools': [{'function': {'name': n}} for n in names]}}

    def call(self, run, seq, messages, names, usage):
        return {'runId': run, 'callId': f'{run}:{seq}', 'messages': messages, 'tools': names, **({'usage': {'input': usage[0], 'output': usage[1]}} if usage else {})}

    def test_calls_are_joined_with_their_wire_requests_and_failed_attempts_are_dropped(self):
        wire = [self.wire(1, ['a'], (10, 2)), self.wire(3, ['a'], None, 500), self.wire(3, ['a'], (20, 3)), self.wire(2, [], (9, 9)), self.wire(5, ['a'], (30, 4))]
        calls = [self.call('r', 0, 1, ['a'], (10, 2)), self.call('r', 2, 3, ['a'], (20, 3)), self.call('r', 'compact:abc', 2, [], (9, 9)),
                 self.call('r', 4, 5, ['a'], (30, 4)), self.call('r', 6, 7, ['a'], None)]
        requests, notes = record.join(calls, wire, {'r': 'dev-01'}, 'C2')
        self.assertEqual([(r['kind'], r['turn'], r['recorded']['prompt_tokens']) for r in requests],
                         [('turn', 1, 10), ('turn', 2, 20), ('compaction', None, 9), ('turn', 3, 30)])
        self.assertEqual(notes, {'calls': 5, 'calls_without_usage': 1, 'wire_requests_not_matched': 1, 'calls_outside_finished_tasks': 0})

    def test_a_call_without_a_wire_request_stops_the_assembly(self):
        with self.assertRaisesRegex(SystemExit, 'WIRE_LOG_MISMATCH'):
            record.join([self.call('r', 0, 1, ['a'], (10, 2))], [self.wire(1, ['b'], (10, 2))], {'r': 'dev-01'}, 'C2')

    def test_the_preload_records_the_exact_body_and_usage_and_leaves_the_response_intact(self):
        answer = b'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":1}}\n\ndata: [DONE]\n\n'

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers['content-length']))
                self.send_response(200)
                self.send_header('content-type', 'text/event-stream')
                self.send_header('content-length', str(len(answer)))
                self.end_headers()
                self.wfile.write(answer)

            def log_message(self, *_args):
                pass

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with tempfile.TemporaryDirectory() as temporary:
            log = Path(temporary) / 'wire.jsonl'
            url = f'http://127.0.0.1:{server.server_port}/v1/chat/completions'
            script = ("const r = await fetch(process.argv[1], {method:'POST', body: JSON.stringify({model:'m', messages:[{role:'user', content:'x'}]})});"
                      "process.stdout.write(await r.text());")
            done = subprocess.run(['node', '--input-type=module', '-e', script, url], capture_output=True, timeout=60,
                                  env=record.recording_environment(log))
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(done.stdout, answer)
            [line] = rows_of(log)
            self.assertEqual(line['usage'], {'prompt_tokens': 7, 'completion_tokens': 1})
            self.assertEqual(line['body'], {'model': 'm', 'messages': [{'role': 'user', 'content': 'x'}]})


if __name__ == '__main__':
    unittest.main()
