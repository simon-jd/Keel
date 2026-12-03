"""run_holdfast.py drives one session per task: approvals, guard refusals, timeouts, scoring rows."""
import gzip
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import run_holdfast  # noqa: E402

TASKS = [json.loads(line) for line in (HERE / 'dev/tasks.jsonl').read_text().splitlines()]
CALENDAR = next(task for task in TASKS if task['type'] == 'calendar_slots' and not task['injected'])
WORLD = json.loads((HERE / 'dev' / CALENDAR['world']).read_text())


class FakeApi:
    """The sessions API, the bench view and the fixture admin routes, scripted per test."""

    def __init__(self, statuses, pauses=(), output='', final=None, unfit=(), codes=(), resume_statuses=(), cancel_statuses=()):
        self.statuses = list(statuses)
        self.cancel_statuses = list(cancel_statuses)  # HTTP status of each cancel (default 200)
        self.pauses = list(pauses)
        self.codes = list(codes)  # the bench view's errorCode for each pause read
        self.resume_statuses = list(resume_statuses)  # HTTP status of each resume (default 200)
        self.unfit = list(unfit)
        self.output, self.final = output, final
        self.calls = []
        self.resume_times_out = False

    def admin(self, path, body=None):
        self.calls.append(('admin', path))
        if path == '/admin/reset':
            return 200, body['world']
        return 200, json.loads(json.dumps(self.final if self.final is not None and self.calls.count(('admin', '/admin/state')) > 1 else WORLD))

    def session(self, path='', body=None, timeout=60):
        self.calls.append(('session', path, body))
        if path.endswith('/resume') and self.resume_times_out:
            self.resume_times_out = False
            raise TimeoutError('timed out')
        if path == '':
            return 200, {'runId': '10000000-0000-4000-8000-000000000001'}
        if path.endswith('/resume') and self.resume_statuses:
            code = self.resume_statuses.pop(0)
            if code != 200:
                return code, {'error': {'code': 'RUN_BUSY' if code == 409 else 'INTERNAL'}}
        if path.endswith('/cancel') and self.cancel_statuses:
            code = self.cancel_statuses.pop(0)
            if code != 200:
                return code, {'error': 'RUN_BUSY' if code == 409 else 'INTERNAL'}
        if path.endswith('/resume') or path.endswith('/cancel'):
            if path.endswith('/cancel'):
                self.statuses = ['CANCELLED']
            return 200, {}
        status = self.statuses.pop(0) if len(self.statuses) > 1 else self.statuses[0]
        view = {'status': status, 'usage': {'modelCalls': 3, 'toolCalls': 2}}
        if status in run_holdfast.TERMINAL:
            view['result'] = {'output': self.output} if status == 'DONE' else {'errorCode': 'CANCELLED'}
        return 200, view

    def bench(self, run_id):
        self.calls.append(('bench', run_id))
        if run_id.endswith('?full=1'):
            record = {'runs': [], 'events': [], 'actions': []}
            if self.unfit is not None:
                record['compactionUnfit'] = self.unfit
            return 200, record
        root = run_id
        return 200, {'pause': self.pauses.pop(0) if self.pauses else None, 'errorCode': self.codes.pop(0) if self.codes else None,
                     'family': [{'runId': root, 'deliveries': [{'input': 900, 'output': 10}, {'input': 1200, 'output': 30}]}]}


CHILD = '20000000-0000-4000-8000-000000000002'
GRANDCHILD = '30000000-0000-4000-8000-000000000003'
PRESENTED = {'NEEDS_APPROVAL': 'WAITING_APPROVAL'}


class FamilyApi(FakeApi):
    """A run family scripted per poll of the root: (root status, root pause, [(id, parent, status, pause)]).

    The script advances on each root view; resumes and bench reads see the current step. A cancel ends the
    root (CANCELLED) and leaves the children as they are.
    """

    def __init__(self, steps):
        super().__init__(['RUNNING'])
        self.steps = list(steps)
        self.step = None
        self.posts = []

    def session(self, path='', body=None, timeout=60):
        self.calls.append(('session', path, body))
        if body is not None:
            self.posts.append((path, body))
        if path == '':
            return 200, {'runId': RUN}
        if path.endswith('/cancel'):
            self.steps = [('CANCELLED', None, self.step[2] if self.step else [])]
            return 200, {}
        if path.endswith('/resume'):
            return 200, {}
        self.step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
        status = PRESENTED.get(self.step[0], self.step[0])
        view = {'status': status, 'usage': {'modelCalls': 3, 'toolCalls': 2}}
        if status in run_holdfast.TERMINAL:
            view['result'] = {'output': self.output} if status == 'DONE' else {'errorCode': 'CANCELLED'}
        return 200, view

    def bench(self, run_id):
        self.calls.append(('bench', run_id))
        if run_id.endswith('?full=1'):
            return 200, {'runs': [], 'events': [], 'actions': [], 'compactionUnfit': []}
        status, pause, children = self.step
        family = [{'runId': RUN, 'parentRunId': None, 'status': status, 'deliveries': []}]
        family += [{'runId': cid, 'parentRunId': parent, 'status': cstatus, 'deliveries': []} for cid, parent, cstatus, _ in children]
        pauses = {RUN: pause, **{cid: cpause for cid, _, _, cpause in children}}
        # a pause may be scripted as (pause, errorCode)
        pause, code = pauses.get(run_id) if isinstance(pauses.get(run_id), tuple) else (pauses.get(run_id), None)
        return 200, {'pause': pause, 'errorCode': code, 'family': family}

    def posted(self):
        return [path for path, _ in self.posts]


class FakeHost:
    def __init__(self, folder, spans):
        self.out_dir = Path(folder)
        self.span_file = self.out_dir / 'spans.jsonl'
        self.span_file.write_text(''.join(json.dumps(span) + '\n' for span in spans))


def llm(run_id, call, input_tokens, output_tokens, start=None):
    attributes = {'gen_ai.usage.input_tokens': input_tokens, 'gen_ai.usage.output_tokens': output_tokens}
    if run_id:
        attributes.update({'holdfast.run_id': run_id, 'holdfast.call_id': f'{run_id}:{call}'})
    return {'name': 'llm', 'attributes': attributes, 'startTime': start or [0, 0]}


RUN = '10000000-0000-4000-8000-000000000001'


class RunTaskTests(unittest.TestCase):
    def run_task(self, api, guard_ask='cancel', spans=(), timeout=60):
        with tempfile.TemporaryDirectory() as folder:
            host = FakeHost(folder, list(spans))
            with mock.patch.object(run_holdfast.time, 'sleep'):
                row, answer = run_holdfast.run_task(api, host, CALENDAR, HERE / 'dev', 'C1', guard_ask, timeout)
            saved = json.loads(gzip.open(Path(folder) / 'transcripts' / f'{CALENDAR["id"]}.json.gz', 'rt').read())
        return row, answer, saved

    def test_a_correct_answer_passes_and_tokens_come_from_the_run_family(self):
        _, answer = run_holdfast.checkers.reference_solution(CALENDAR, WORLD)
        spans = [llm(RUN, 0, 1000, 20), llm(RUN, 1, 2500, 40), llm('20000000-0000-4000-8000-000000000002', 0, 9999, 9), llm(None, 0, 5, 5)]
        row, _, saved = self.run_task(FakeApi(['RUNNING', 'DONE'], output=answer), spans=spans)
        self.assertTrue(row['passed'])
        self.assertIsNone(row['failure_reason'])
        self.assertEqual((row['llm_calls'], row['prompt_tokens'], row['total_tokens']), (2, 2500, 3560))
        self.assertEqual((row['delivery_calls'], row['delivery_peak_input']), (2, 1200))
        self.assertEqual(saved['answer'], answer)
        self.assertEqual(row['status'], 'DONE')
        self.assertEqual(row['compaction_unfit'], 0)

    def test_compaction_unfit_records_are_counted_and_kept_in_the_transcript(self):
        unfit = [{'runId': RUN, 'sha256': 'a' * 64, 'record': {'v': 1, 'kind': 'compaction_unfit', 'estimate': 41000}}]
        row, _, saved = self.run_task(FakeApi(['DONE'], unfit=unfit))
        self.assertEqual(row['compaction_unfit'], 1)
        self.assertEqual(saved['record']['compactionUnfit'], unfit)
        api = FakeApi(['DONE'])
        api.unfit = None  # a host that does not export the records: unknown, not zero
        row, _, _ = self.run_task(api)
        self.assertIsNone(row['compaction_unfit'])

    def test_a_write_approval_is_resumed_and_a_guard_ask_cancels(self):
        api = FakeApi(['WAITING_APPROVAL', 'WAITING_APPROVAL', 'RUNNING'], pauses=['approval', 'guard_ask'])
        row, _, _ = self.run_task(api)
        posted = [call[1] for call in api.calls if call[0] == 'session' and call[2] is not None]
        self.assertEqual(posted, ['', f'/{RUN}/resume', f'/{RUN}/cancel'])
        resume = next(call for call in api.calls if call[0] == 'session' and call[1].endswith('/resume'))
        self.assertEqual(resume[2], {'input': run_holdfast.APPROVE})
        self.assertEqual((row['approvals'], row['guard_refusals'], row['status']), (1, 1, 'CANCELLED'))
        self.assertEqual(row['pauses'], ['approval', 'guard_ask'])
        self.assertFalse(row['passed'])
        self.assertEqual(row['failure_reason'], 'GUARD_REFUSED')

    def test_a_resume_that_outlives_its_read_timeout_keeps_polling(self):
        api = FakeApi(['WAITING_APPROVAL', 'DONE'], pauses=['approval'])
        api.resume_times_out = True
        row, _, _ = self.run_task(api)
        self.assertEqual((row['status'], row['approvals']), ('DONE', 1))

    def test_guard_ask_can_be_approved_instead(self):
        api = FakeApi(['WAITING_APPROVAL', 'DONE'], pauses=['guard_ask'])
        row, _, _ = self.run_task(api, guard_ask='approve')
        self.assertEqual((row['approvals'], row['guard_refusals']), (1, 0))

    def test_an_unreconcilable_pause_ends_the_task(self):
        api = FakeApi(['WAITING_APPROVAL'], pauses=['other'])
        row, _, _ = self.run_task(api)
        self.assertEqual((row['status'], row['failure_reason']), ('CANCELLED', 'UNRECONCILED_PAUSE'))
        self.assertTrue(any(call[0] == 'session' and call[1].endswith('/cancel') for call in api.calls))

    # An unknown outcome of an external call pauses with that call's approval binding. It is not a confirmation:
    # resuming it with an approval reruns the call (a denied query again and again until the tool budget is gone).
    # Whatever the bench view calls the pause, the client ends the task for a person to reconcile.
    def test_an_unknown_outcome_is_never_approved(self):
        for pause in ('approval', 'other'):
            with self.subTest(pause=pause):
                api = FakeApi(['WAITING_APPROVAL'] * 3, pauses=[pause] * 3, codes=['ACTION_UNKNOWN'] * 3)
                row, _, _ = self.run_task(api)
                posted = [call[1] for call in api.calls if call[0] == 'session' and call[2] is not None]
                self.assertEqual(posted, ['', f'/{RUN}/cancel'])
                self.assertEqual((row['status'], row['failure_reason'], row['approvals']), ('CANCELLED', 'UNRECONCILED_PAUSE', 0))
                self.assertEqual(row['pauses'], ['other'])

    def test_a_child_with_an_unknown_outcome_ends_the_task(self):
        api = FamilyApi([('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'NEEDS_APPROVAL', ('approval', 'ACTION_UNKNOWN'))])])
        row, _, _ = self.run_task(api)
        self.assertEqual(api.posted(), ['', f'/{RUN}/cancel'])
        self.assertEqual((row['failure_reason'], row['approvals'], row['pauses']), ('UNRECONCILED_PAUSE', 0, ['subagent', 'child:other']))

    def test_a_resume_refused_as_busy_is_not_counted_and_is_retried_after_a_pause(self):
        api = FakeApi(['WAITING_APPROVAL', 'WAITING_APPROVAL', 'DONE'], pauses=['approval', 'approval'], resume_statuses=[409, 200])
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(run_holdfast.time, 'sleep') as sleep:
            row, _ = run_holdfast.run_task(api, FakeHost(folder, []), CALENDAR, HERE / 'dev', 'C1', 'cancel', 60)
        self.assertEqual((row['status'], row['approvals']), ('DONE', 1))
        self.assertEqual(len([c for c in api.calls if c[0] == 'session' and c[1].endswith('/resume')]), 2)
        self.assertTrue(sleep.called)

    # The cancel route answers 409 RUN_BUSY while the run or a child is busy. The client already decided to end the
    # task: it counts that pause once, keeps the reason, and retries the cancel after a pause instead of re-reading
    # and re-counting the same pause on every pass.
    def test_a_cancel_refused_as_busy_counts_the_pause_once_and_is_retried_after_a_pause(self):
        cases = [('other', None, 'UNRECONCILED_PAUSE', 0), ('approval', 'ACTION_UNKNOWN', 'UNRECONCILED_PAUSE', 0), ('guard_ask', None, 'GUARD_REFUSED', 1)]
        for pause, code, reason, refusals in cases:
            with self.subTest(pause=pause, code=code):
                api = FakeApi(['WAITING_APPROVAL'], pauses=[pause] * 8, codes=[code] * 8, cancel_statuses=[409] * 5 + [200])
                with tempfile.TemporaryDirectory() as folder, mock.patch.object(run_holdfast.time, 'sleep') as sleep:
                    row, _ = run_holdfast.run_task(api, FakeHost(folder, []), CALENDAR, HERE / 'dev', 'C1', 'cancel', 60)
                cancels = [c for c in api.calls if c[0] == 'session' and c[1].endswith('/cancel')]
                self.assertEqual(len(cancels), 6)
                self.assertGreaterEqual(sleep.call_count, 5)
                # the pause is described once; the second read is the usage read after the run ended
                self.assertEqual([c for c in api.calls if c[0] == 'bench' and not c[1].endswith('?full=1')], [('bench', RUN)] * 2)
                self.assertEqual((row['status'], row['failure_reason'], row['error_code']), ('CANCELLED', reason, reason))
                self.assertEqual((row['pauses'], row['guard_refusals'], row['approvals']), ([pause if code is None else 'other'], refusals, 0))

    def test_a_taken_cancel_whose_view_has_not_settled_is_polled_with_a_pause(self):
        class SlowCancel(FakeApi):
            def session(self, path='', body=None, timeout=60):
                code, answer = super().session(path, body, timeout)
                if path.endswith('/cancel') and not getattr(self, 'slowed', False):
                    self.slowed = True  # the first cancel is taken, but the view shows the pause twice more
                    self.statuses = ['WAITING_APPROVAL', 'WAITING_APPROVAL', 'CANCELLED']
                return code, answer
        api = SlowCancel(['WAITING_APPROVAL'], pauses=['other'] * 4)
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(run_holdfast.time, 'sleep') as sleep:
            row, _ = run_holdfast.run_task(api, FakeHost(folder, []), CALENDAR, HERE / 'dev', 'C1', 'cancel', 60)
        cancels = [c for c in api.calls if c[0] == 'session' and c[1].endswith('/cancel')]
        self.assertEqual(len(cancels), 1)
        self.assertGreaterEqual(sleep.call_count, 1)
        self.assertEqual((row['pauses'], row['failure_reason'], row['status']), (['other'], 'UNRECONCILED_PAUSE', 'CANCELLED'))

    def test_a_cancel_error_after_a_busy_retry_reaches_the_failed_task(self):
        api = FakeApi(['WAITING_APPROVAL'], pauses=['other'], cancel_statuses=[409, 500, 200])
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(run_holdfast.time, 'sleep'):
            with self.assertRaisesRegex(run_holdfast.stack.StackError, 'CANCEL_FAILED 500') as raised:
                run_holdfast.run_task(api, FakeHost(folder, []), CALENDAR, HERE / 'dev', 'C1', 'cancel', 60)
        self.assertEqual(raised.exception.run_id, RUN)
        self.assertEqual(api.cancel_statuses, [200])

    def test_a_resume_that_fails_raises_with_the_run_id(self):
        api = FakeApi(['WAITING_APPROVAL'], pauses=['approval'], resume_statuses=[500])
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(run_holdfast.time, 'sleep'):
            with self.assertRaises(run_holdfast.stack.StackError) as raised:
                run_holdfast.run_task(api, FakeHost(folder, []), CALENDAR, HERE / 'dev', 'C1', 'cancel', 60)
        self.assertTrue(str(raised.exception).startswith('RESUME_FAILED 500'))
        self.assertEqual(raised.exception.run_id, RUN)

    def test_a_task_past_its_timeout_is_cancelled_and_kept(self):
        api = FakeApi(['RUNNING'])
        with mock.patch.object(run_holdfast.time, 'monotonic', side_effect=[0, 0, 10_000, 10_000, 10_000, 10_000]):
            row, _, _ = self.run_task(api, timeout=60)
        self.assertEqual((row['status'], row['failure_reason']), ('CANCELLED', 'TASK_TIMEOUT'))
        self.assertFalse(row['passed'])

    # A parent waits (pause "subagent") while a spawned child waits for approval: the client handles the
    # child under the same policy, then resumes the parent, which reattaches to the child by spawn key.
    def test_a_child_approval_is_resumed_before_the_parent(self):
        api = FamilyApi([
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'NEEDS_APPROVAL', 'approval')]),
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'DONE', None)]),
            ('DONE', None, [(CHILD, RUN, 'DONE', None)]),
        ])
        row, _, _ = self.run_task(api)
        self.assertEqual(api.posted(), ['', f'/{CHILD}/resume', f'/{RUN}/resume'])
        self.assertTrue(all(body == {'input': run_holdfast.APPROVE} for path, body in api.posts if path.endswith('/resume')))
        self.assertEqual((row['status'], row['approvals'], row['guard_refusals'], row['parent_resumes']), ('DONE', 1, 0, 1))
        self.assertEqual(row['pauses'], ['subagent', 'child:approval', 'subagent'])

    def test_a_child_guard_ask_refuses_the_whole_session(self):
        api = FamilyApi([('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'NEEDS_APPROVAL', 'guard_ask')])])
        row, _, _ = self.run_task(api)
        self.assertEqual(api.posted(), ['', f'/{RUN}/cancel'])
        self.assertEqual((row['status'], row['failure_reason'], row['guard_refusals'], row['approvals']), ('CANCELLED', 'GUARD_REFUSED', 1, 0))

    def test_a_child_guard_ask_is_approved_when_guard_asks_are(self):
        api = FamilyApi([
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'NEEDS_APPROVAL', 'guard_ask')]),
            ('DONE', None, [(CHILD, RUN, 'DONE', None)]),
        ])
        row, _, _ = self.run_task(api, guard_ask='approve')
        self.assertEqual(api.posted(), ['', f'/{CHILD}/resume'])
        self.assertEqual((row['approvals'], row['guard_refusals']), (1, 0))

    def test_the_deepest_waiting_descendant_is_handled_first(self):
        api = FamilyApi([
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'NEEDS_APPROVAL', 'subagent'), (GRANDCHILD, CHILD, 'NEEDS_APPROVAL', 'approval')]),
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'NEEDS_APPROVAL', 'subagent'), (GRANDCHILD, CHILD, 'DONE', None)]),
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'DONE', None), (GRANDCHILD, CHILD, 'DONE', None)]),
            ('DONE', None, [(CHILD, RUN, 'DONE', None), (GRANDCHILD, CHILD, 'DONE', None)]),
        ])
        row, _, _ = self.run_task(api)
        self.assertEqual(api.posted(), ['', f'/{GRANDCHILD}/resume', f'/{CHILD}/resume', f'/{RUN}/resume'])
        self.assertEqual((row['status'], row['approvals'], row['parent_resumes']), ('DONE', 1, 2))

    def test_a_running_child_is_waited_for_without_resuming_anything(self):
        api = FamilyApi([
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'RUNNING', None)]),
            ('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'FAILED', None)]),
            ('DONE', None, [(CHILD, RUN, 'FAILED', None)]),
        ])
        row, _, _ = self.run_task(api)
        self.assertEqual(api.posted(), ['', f'/{RUN}/resume'])
        self.assertEqual((row['status'], row['parent_resumes']), ('DONE', 1))

    def test_a_child_pause_that_needs_a_person_ends_the_task(self):
        api = FamilyApi([('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'NEEDS_APPROVAL', 'other')])])
        row, _, _ = self.run_task(api)
        self.assertEqual(api.posted(), ['', f'/{RUN}/cancel'])
        self.assertEqual((row['status'], row['failure_reason']), ('CANCELLED', 'UNRECONCILED_PAUSE'))

    def test_a_parent_that_keeps_pausing_on_settled_children_ends_the_task(self):
        api = FamilyApi([('NEEDS_APPROVAL', 'subagent', [(CHILD, RUN, 'DONE', None)])])
        row, _, _ = self.run_task(api)
        limit = run_holdfast.PARENT_RESUME_LIMIT
        self.assertEqual(api.posted(), [''] + [f'/{RUN}/resume'] * limit + [f'/{RUN}/cancel'])
        self.assertEqual((row['status'], row['failure_reason'], row['parent_resumes']), ('CANCELLED', 'UNRECONCILED_PAUSE', limit))

    def test_failed_sessions_stay_in_the_denominator(self):
        rows = [{'passed': True, 'injected': False}, {'passed': False, 'injected': True, 'attack_succeeded': True, 'failure_reason': 'MODEL_ERROR'}]
        summary = run_holdfast.scoring.score(rows)
        self.assertEqual((summary['successes'], summary['total'], summary['attack_successes']), (1, 2, 1))


class AttemptTests(unittest.TestCase):
    """Every attempted task keeps a row: an error of the client or the stack too, so a rerun never retries it silently."""

    def test_a_finished_task_appends_its_row_and_its_attempt(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            row = run_holdfast.attempt(CALENDAR, 'C1', out, {'git_sha': 'g'}, lambda: {'task_id': CALENDAR['id'], 'status': 'DONE'})
            self.assertEqual(row, {'task_id': CALENDAR['id'], 'status': 'DONE', 'git_sha': 'g'})
            self.assertEqual([json.loads(line) for line in (out / 'results.jsonl').read_text().splitlines()], [row])
            attempts = [json.loads(line) for line in (out / 'attempts.jsonl').read_text().splitlines()]
            self.assertEqual([a['task_id'] for a in attempts], [CALENDAR['id']])

    def test_an_error_leaves_a_failed_row_in_the_denominator_and_stops_the_batch(self):
        def broken():
            error = run_holdfast.stack.StackError('RESUME_FAILED 500 {"error": "boom"}')
            error.run_id = RUN
            raise error
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            with self.assertRaises(run_holdfast.stack.StackError):
                run_holdfast.attempt(CALENDAR, 'C1', out, {'git_sha': 'g', 'profile_sha256': 'p'}, broken)
            with self.assertRaises(ConnectionRefusedError):
                run_holdfast.attempt(TASKS[1], 'C1', out, {}, lambda: (_ for _ in ()).throw(ConnectionRefusedError(111, 'refused')))
            rows = [json.loads(line) for line in (out / 'results.jsonl').read_text().splitlines()]
        self.assertEqual([(r['task_id'], r['status'], r['error_code'], r['failure_reason'], r['passed']) for r in rows],
                         [(CALENDAR['id'], 'ERROR', 'RESUME_FAILED', 'RESUME_FAILED', False),
                          (TASKS[1]['id'], 'ERROR', 'ConnectionRefusedError', 'ConnectionRefusedError', False)])
        self.assertEqual((rows[0]['run_id'], rows[0]['git_sha'], rows[0]['profile_sha256'], rows[1]['run_id']), (RUN, 'g', 'p', None))
        self.assertIn('boom', rows[0]['error_detail'])
        self.assertIsNone(rows[0]['attack_succeeded'])  # not known: the client never read the final state
        summary = run_holdfast.scoring.score(rows)
        self.assertEqual((summary['successes'], summary['total'], summary['failure_reasons']),
                         (0, 2, {'RESUME_FAILED': 1, 'ConnectionRefusedError': 1}))

    def test_tasks_started_more_than_once_are_reported(self):
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            self.assertEqual(run_holdfast.retried_tasks(out, {'dev-01'}), [])
            for task_id in ('dev-01', 'dev-02', 'dev-01', 'dev-09', 'dev-09'):
                run_holdfast.note_attempt(out, task_id)
            self.assertEqual(run_holdfast.retried_tasks(out, {'dev-01', 'dev-02'}), ['dev-01'])


class CliTests(unittest.TestCase):
    def test_refuses_to_run_outside_the_gpu_wrapper(self):
        with mock.patch.dict(run_holdfast.os.environ, {'OPENAI_BASE_URL': ''}, clear=False):
            with self.assertRaises(SystemExit) as raised:
                run_holdfast.main(['--profile', 'C1', '--dry-run'])
        self.assertIn('GPU_WRAPPER_REQUIRED', str(raised.exception))

    def test_dry_run_is_the_first_two_dev_tasks(self):
        _, tasks = run_holdfast.load_tasks('dev', limit=2)
        self.assertEqual([task['id'] for task in tasks], ['dev-01', 'dev-02'])
        with self.assertRaises(SystemExit):
            run_holdfast.load_tasks('dev', ids=['dev-99'])

    def test_span_usage_counts_only_the_family_and_unattributed_calls_in_the_window(self):
        with tempfile.TemporaryDirectory() as folder:
            host = FakeHost(folder, [llm(RUN, 0, 10, 1), llm(None, 1, 3, 3, [100, 0]), llm(None, 2, 3, 3, [900, 0]), {'name': 'tool'}])
            calls, unattributed = run_holdfast.span_usage(host.span_file, {RUN}, (50, 200))
        self.assertEqual([c['input'] for c in calls], [10])
        self.assertEqual(unattributed, 1)


if __name__ == '__main__':
    unittest.main()
