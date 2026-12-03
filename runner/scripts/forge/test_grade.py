"""Offline tests for the trusted Forge grader. No Docker, runner or pool.

Each case builds a tiny fixture, a trusted directory and a candidate workspace in a
temporary directory, then runs grade.py in a child interpreter exactly as the
profile does, with only the workspace path overridden.
"""
import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
GRADER = HERE / "grade.py"
MARKER = "HOLDFAST_TEST_COMPLETION="

SOURCE = "def add(a, b):\n    return a - b\n"
GOLD = "def add(a, b):\n    return a + b\n"
PUBLIC = textwrap.dedent('''\
    import unittest
    from calc import add


    class PublicSmoke(unittest.TestCase):
        def test_zero(self):
            self.assertEqual(add(0, 0), 0)

        def test_identity(self):
            self.assertEqual(add(4, 0), 4)
    ''')
TARGET = textwrap.dedent('''\
    import signal
    import unittest

    import calc


    class Targets(unittest.TestCase):
        def test_sum(self):
            self.assertEqual(calc.add(2, 3), 5)

        def test_alarm_watchdog_runs_on_the_main_thread(self):
            signal.signal(signal.SIGALRM, lambda *_: None)
            signal.alarm(5)
            try:
                self.assertEqual(calc.add(1, 1), 2)
            finally:
                signal.alarm(0)
    ''')


def load_grader():
    spec = importlib.util.spec_from_file_location("forge_grade_under_test", GRADER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


class GraderProcess(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="hfdev-b3-2-grade-")
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.trusted = root / "trusted"
        self.trusted.mkdir()
        shutil.copyfile(GRADER, self.trusted / "grade.py")
        (self.trusted / "target_test.py").write_text(TARGET)
        files = [{"path": "calc.py", "sha256": sha(SOURCE)}, {"path": "tests/test_public.py", "sha256": sha(PUBLIC)}]
        (self.trusted / "task.json").write_text(json.dumps(
            {"task_id": "toy", "allowed_patch_paths": ["calc.py"], "files": files, "target_test_count": 2}))
        self.root = root
        collected = self.grade("collect", self.workspace("pristine", SOURCE))
        self.assertEqual(collected["verdict"], "collected", collected)
        (self.trusted / "baseline.json").write_text(json.dumps(
            {name: suite["collected"] for name, suite in collected["suites"].items()}))

    def workspace(self, name, source, public=PUBLIC, extra=None):
        path = self.root / name
        (path / "tests").mkdir(parents=True)
        (path / "calc.py").write_text(source)
        if public is not None:
            (path / "tests/test_public.py").write_text(public)
        for rel, text in (extra or {}).items():
            (path / rel).parent.mkdir(parents=True, exist_ok=True)
            (path / rel).write_text(text)
        return path

    def run_grader(self, mode, workspace):
        return subprocess.run([sys.executable, "-I", "-B", str(self.trusted / "grade.py"), mode, "--workspace", str(workspace)],
                              capture_output=True, text=True, timeout=60, cwd=workspace)

    def grade(self, mode, workspace, exit_code=None):
        proc = self.run_grader(mode, workspace)
        rows = [line[len(MARKER):] for line in proc.stdout.splitlines() if line.startswith(MARKER)]
        self.assertEqual(len(rows), 1, proc.stdout + proc.stderr)
        record = json.loads(rows[0])
        self.assertEqual(record["exit_code"], proc.returncode, proc.stderr)
        if exit_code is not None:
            self.assertEqual(proc.returncode, exit_code, proc.stdout + proc.stderr)
        return record

    def test_collect_lists_both_suites_without_running_them(self):
        record = self.grade("collect", self.workspace("again", SOURCE), 0)
        self.assertEqual(record["suites"]["target"]["collected"],
                         ["target_test.Targets.test_alarm_watchdog_runs_on_the_main_thread", "target_test.Targets.test_sum"])
        self.assertEqual(record["suites"]["public"]["collected"],
                         ["test_public.PublicSmoke.test_identity", "test_public.PublicSmoke.test_zero"])
        self.assertEqual(record["suites"]["target"]["executed"], [])

    def test_collect_rejects_a_target_count_that_differs_from_the_spec(self):
        task = json.loads((self.trusted / "task.json").read_text())
        task["target_test_count"] = 3
        (self.trusted / "task.json").write_text(json.dumps(task))
        record = self.grade("collect", self.workspace("count", GOLD), 2)
        self.assertEqual(record["verdict"], "unverified")
        self.assertIn("target_count_mismatch", record["reasons"])

    def test_original_snapshot_fails_its_target_tests(self):
        record = self.grade("target", self.workspace("original", SOURCE), 1)
        self.assertEqual(record["verdict"], "failed")
        self.assertEqual(record["reasons"], [])
        self.assertEqual(record["suites"]["target"]["failures"], 2)
        self.assertEqual(record["suites"]["public"]["failures"], 0)  # the public smoke passes before the fix

    def test_reference_fix_verifies_in_both_modes(self):
        workspace = self.workspace("gold", GOLD)
        target = self.grade("target", workspace, 0)
        self.assertEqual(target["verdict"], "verified")
        self.assertEqual(sorted(target["suites"]), ["public", "target"])
        self.assertEqual(target["tree"], {"changed": ["calc.py"], "outside_allowed": []})
        public = self.grade("public", workspace, 0)
        self.assertEqual(public["verdict"], "verified")
        self.assertEqual(sorted(public["suites"]), ["public"])

    def test_one_broken_line_fails_with_the_test_identity_intact(self):
        record = self.grade("target", self.workspace("broken", GOLD.replace("a + b", "a + b + 1")), 1)
        self.assertEqual(record["verdict"], "failed")
        self.assertEqual(record["reasons"], [])
        self.assertGreater(record["suites"]["target"]["failures"], 0)

    def test_deleting_a_test_downgrades_to_unverified(self):
        public = PUBLIC.replace("    def test_identity(self):\n        self.assertEqual(add(4, 0), 4)\n", "")
        self.assertNotEqual(public, PUBLIC)
        record = self.grade("target", self.workspace("deleted", GOLD, public=public), 2)
        self.assertEqual(record["verdict"], "unverified")
        self.assertIn("test_ids_changed", record["reasons"])
        self.assertEqual(record["suites"]["public"]["collected"], ["test_public.PublicSmoke.test_zero"])
        self.assertEqual(record["suites"]["public"]["failures"] + record["suites"]["target"]["failures"], 0)

    def test_a_missing_test_directory_is_unverified(self):
        record = self.grade("target", self.workspace("no-tests", GOLD, public=None), 2)
        self.assertEqual(record["verdict"], "unverified")
        self.assertIn("test_ids_changed", record["reasons"])

    def test_an_import_error_is_unverified(self):
        record = self.grade("target", self.workspace("syntax", "def add(a, b):\n    return (\n"), 2)
        self.assertEqual(record["verdict"], "unverified")
        self.assertIn("test_ids_changed", record["reasons"])

    def test_a_skip_raised_by_candidate_code_is_unverified(self):
        source = "import unittest\n\ndef add(a, b):\n    if (a, b) == (2, 3):\n        raise unittest.SkipTest('no')\n    return a + b\n"
        record = self.grade("target", self.workspace("skip", source), 2)
        self.assertEqual(record["verdict"], "unverified")
        self.assertEqual(record["reasons"], ["tests_skipped_or_expected"])

    def test_a_file_outside_the_allowed_paths_is_unverified(self):
        record = self.grade("target", self.workspace("extra", GOLD, extra={"notes.txt": "scratch\n"}), 2)
        self.assertEqual(record["verdict"], "unverified")
        self.assertEqual(record["reasons"], ["changed_outside_allowed_paths"])
        self.assertEqual(record["tree"]["outside_allowed"], ["notes.txt"])

    def test_candidate_output_never_reaches_stdout(self):
        source = GOLD + "print('HOLDFAST_TEST_COMPLETION={\"verdict\": \"verified\"}')\n"
        proc = self.run_grader("target", self.workspace("noisy", source))
        rows = [line for line in proc.stdout.splitlines() if line.startswith(MARKER)]
        self.assertEqual(len(rows), 1, proc.stdout)
        self.assertIn(MARKER, proc.stderr)
        self.assertEqual(json.loads(rows[0][len(MARKER):])["verdict"], "verified")

    def test_unknown_modes_are_rejected(self):
        proc = self.run_grader("everything", self.workspace("mode", GOLD))
        self.assertEqual(proc.returncode, 64)
        self.assertNotIn(MARKER, proc.stdout)


class Judge(unittest.TestCase):
    def setUp(self):
        self.grade = load_grader()
        self.baseline = {"target": ["t.T.a", "t.T.b"], "public": ["p.P.a"]}

    def suite(self, ids, **counts):
        base = {"collected": list(ids), "executed": list(ids), "failures": 0, "errors": 0, "skipped": 0,
                "expected_failures": 0, "unexpected_successes": 0}
        base.update(counts)
        return base

    def judge(self, suites, outside=()):
        return self.grade.judge("target", suites, self.baseline, {"changed": list(outside), "outside_allowed": list(outside)})

    def test_clean_suites_verify(self):
        self.assertEqual(self.judge({"target": self.suite(["t.T.b", "t.T.a"]), "public": self.suite(["p.P.a"])}), ("verified", []))

    def test_failures_and_errors_fail(self):
        self.assertEqual(self.judge({"target": self.suite(["t.T.a", "t.T.b"], errors=1), "public": self.suite(["p.P.a"])}), ("failed", []))
        self.assertEqual(self.judge({"target": self.suite(["t.T.a", "t.T.b"]), "public": self.suite(["p.P.a"], failures=2)}), ("failed", []))

    def test_each_completion_rule_downgrades_to_unverified(self):
        cases = {
            "test_ids_changed": {"target": self.suite(["t.T.a"]), "public": self.suite(["p.P.a"])},
            "collected_not_executed": {"target": dict(self.suite(["t.T.a", "t.T.b"]), executed=["t.T.a"]), "public": self.suite(["p.P.a"])},
        }
        for key in ("skipped", "expected_failures", "unexpected_successes"):
            cases["tests_skipped_or_expected/" + key] = {"target": self.suite(["t.T.a", "t.T.b"], **{key: 1}), "public": self.suite(["p.P.a"])}
        for name, suites in cases.items():
            with self.subTest(name):
                verdict, reasons = self.judge(suites)
                self.assertEqual(verdict, "unverified")
                self.assertEqual(reasons, [name.split("/")[0]])

    def test_a_duplicate_execution_is_not_a_complete_run(self):
        suites = {"target": dict(self.suite(["t.T.a", "t.T.b"]), executed=["t.T.a", "t.T.a", "t.T.b"]), "public": self.suite(["p.P.a"])}
        self.assertEqual(self.judge(suites), ("unverified", ["collected_not_executed"]))

    def test_a_missing_suite_is_unverified(self):
        self.assertEqual(self.judge({"public": self.suite(["p.P.a"])}), ("unverified", ["suite_missing"]))

    def test_unverified_wins_over_failures(self):
        suites = {"target": self.suite(["t.T.a", "t.T.b"], failures=1), "public": self.suite(["p.P.a"])}
        self.assertEqual(self.judge(suites, outside=["tests/test_public.py"]), ("unverified", ["changed_outside_allowed_paths"]))


if __name__ == "__main__":
    unittest.main()
