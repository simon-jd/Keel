"""Publish from two independent producers, and inject failures before the directory switch."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


PUBLISH = Path(__file__).resolve().parents[1] / "publish.py"


def put(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data) + "\n")


def tree(path):
    return {p.relative_to(path): p.read_bytes() for p in path.rglob("*") if p.is_file()}


class Publication(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.out = self.root / "visible"

    def generation(self, path, prior, name, runs=1):
        put(path / "summary.json", {"runs": runs, "tag": name})
        for i in range(1, runs + 1):
            for target in (f"runs/run-{i}.json", f"explain/run-{i}.json", f"explain/run-{i}-before-restart.json"):
                put(path / target, {"tag": name})
        ledger = [*prior, {"generation": len(prior) + 1, "summary_sha256": hashlib.sha256((path / "summary.json").read_bytes()).hexdigest()}]
        put(path / "generations.json", ledger)
        (path / "README.md").write_text(name)
        return ledger

    def start(self, stage):
        return subprocess.Popen([sys.executable, "-I", "-B", str(PUBLISH), str(stage), str(self.out), "record"], stderr=subprocess.PIPE, text=True)

    def finish(self, proc):
        _, message = proc.communicate(timeout=10)
        return proc.returncode, message

    def test_incomplete_stage_and_corrupt_prior_leave_all_visible_bytes_untouched(self):
        old = self.generation(self.out, [], "old", runs=2)
        stage = self.root / "stage"
        self.generation(stage, old, "new")
        before = tree(self.out)
        (stage / "explain/run-1.json").unlink()
        code, message = self.finish(self.start(stage))
        self.assertNotEqual(code, 0)
        self.assertIn("run-1.json", message)
        self.assertEqual(tree(self.out), before)
        self.generation(stage, old, "new")
        put(self.out / "summary.json", {"runs": 2, "tag": "mismatch"})
        corrupt = tree(self.out)
        code, message = self.finish(self.start(stage))
        self.assertNotEqual(code, 0)
        self.assertIn("summary", message)
        self.assertEqual(tree(self.out), corrupt)

    def test_concurrent_publishers_never_overwrite_a_successful_generation(self):
        old = self.generation(self.out, [], "old", runs=2)
        contenders = [self.root / name for name in ("a", "b")]
        for stage in contenders:
            self.generation(stage, old, stage.name)
        expected = [tree(stage) for stage in contenders]
        procs = [self.start(stage) for stage in contenders]
        results = [self.finish(p) for p in procs]
        codes = [r[0] for r in results]
        self.assertEqual(codes.count(0), 1, results)
        self.assertEqual(tree(self.out), expected[codes.index(0)])
        loser = 1 - codes.index(0)
        self.assertIn("generation", results[loser][1])
        self.assertEqual(tree(contenders[loser]), expected[loser])
        # Rebuilding the candidate ledger atop the winner now appends a third entry.
        current = json.loads((self.out / "generations.json").read_bytes())
        next_ledger = self.generation(contenders[loser], current, contenders[loser].name)
        self.assertEqual(self.finish(self.start(contenders[loser])), (0, ""))
        self.assertEqual(json.loads((self.out / "generations.json").read_bytes()), next_ledger)
        self.assertEqual(len(next_ledger), 3)

    def test_first_publication_installs_one_complete_directory(self):
        stage = self.root / "stage"
        self.generation(stage, [], "first")
        expected = tree(stage)
        self.assertEqual(self.finish(self.start(stage)), (0, ""))
        self.assertEqual(tree(self.out), expected)
