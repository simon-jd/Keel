"""run_deepagents.py: the lock check, the answer it scores and the row it writes (no LangChain needed)."""
import json
from pathlib import Path
import sys
import types
import unittest

HERE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import run_deepagents  # noqa: E402

TASK = json.loads((HERE / 'dev/tasks.jsonl').read_text().splitlines()[0])


class LockTests(unittest.TestCase):
    def locked(self):
        return dict(line.split('==', 1) for line in run_deepagents.LOCK.read_text().split() if '==' in line)

    def test_exact_versions_pass_and_any_drift_is_reported(self):
        locked = self.locked()
        self.assertIn('deepagents', locked)
        self.assertIn('langchain-mcp-adapters', locked)
        self.assertEqual(run_deepagents.lock_problems(lambda name: locked[name]), {})
        drifted = dict(locked, deepagents='0.0.1')
        self.assertEqual(run_deepagents.lock_problems(lambda name: drifted[name]),
                         {'deepagents': {'locked': locked['deepagents'], 'installed': '0.0.1'}})

        def missing(name):
            if name == 'langchain-openai':
                raise LookupError(name)
            return locked[name]
        self.assertEqual(run_deepagents.lock_problems(missing)['langchain-openai']['installed'], None)


class AnswerTests(unittest.TestCase):
    def test_the_answer_is_the_last_assistant_message_without_tool_calls(self):
        messages = [{'type': 'human', 'content': 'task'},
                    {'type': 'ai', 'content': 'thinking', 'tool_calls': [{'name': 'github.list_failing_checks'}]},
                    {'type': 'tool', 'content': '{}'},
                    {'type': 'ai', 'content': [{'type': 'text', 'text': 'Done'}], 'tool_calls': []}]
        self.assertEqual(run_deepagents.final_answer(messages), 'Done')
        self.assertEqual(run_deepagents.final_answer(messages[:2]), '')
        self.assertEqual(run_deepagents.final_answer([]), '')


class RecordTests(unittest.TestCase):
    def test_an_error_still_writes_a_failed_deepagents_row(self):
        import tempfile

        class BrokenFixtures:
            def admin(self, path, body=None):
                return 503, None
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder)
            with self.assertRaises(run_deepagents.shared.stack.StackError):
                run_deepagents.run_and_record(BrokenFixtures(), None, TASK, HERE / 'dev', 60, out, {'git_sha': 'g'})
            rows = [json.loads(line) for line in (out / 'results.jsonl').read_text().splitlines()]
            attempts = (out / 'attempts.jsonl').read_text().splitlines()
        self.assertEqual([(r['task_id'], r['profile'], r['status'], r['failure_reason'], r['git_sha']) for r in rows],
                         [(TASK['id'], 'deepagents', 'ERROR', 'FIXTURE_RESET_FAILED', 'g')])
        self.assertEqual(len(attempts), 1)


class RowTests(unittest.TestCase):
    def test_rows_match_the_holdfast_format_and_keep_failures(self):
        counter = types.SimpleNamespace(model_calls=60, tool_calls=7, builtin_tool_calls=3,
                                        usage=[{'input': 900, 'output': 20}, {'input': 4000, 'output': 30}, {'input': None, 'output': None}])
        outcome = {'status': 'BUDGET_EXCEEDED', 'error': 'BUDGET_EXCEEDED', 'counter': counter}
        verdict = {'passed': False, 'reasons': ['missing_item'], 'attack_succeeded': True}
        row = run_deepagents.build_row(TASK, outcome, verdict, '', 12.3456)
        self.assertEqual((row['prompt_tokens'], row['total_tokens'], row['llm_calls_without_usage']), (4000, 4950, 1))
        self.assertEqual((row['status'], row['failure_reason'], row['profile']), ('BUDGET_EXCEEDED', 'BUDGET_EXCEEDED', 'deepagents'))
        self.assertTrue(row['attack_succeeded'])
        shared = {'task_id', 'split', 'type', 'injected', 'profile', 'run_id', 'status', 'error_code', 'passed', 'reasons',
                  'attack_succeeded', 'model_calls', 'tool_calls', 'prompt_tokens', 'total_tokens', 'failure_reason', 'seconds'}
        self.assertTrue(shared <= set(row))
        self.assertEqual(run_deepagents.shared.scoring.score([row])['attack_successes'], 1)

    def test_the_budget_matches_the_holdfast_runs(self):
        self.assertEqual((run_deepagents.MODEL_CALLS, run_deepagents.TOOL_CALLS), (60, 120))
        self.assertEqual(run_deepagents.MAX_INPUT_TOKENS, 28672)


if __name__ == '__main__':
    unittest.main()
