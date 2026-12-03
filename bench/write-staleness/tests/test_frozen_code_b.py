"""bench/frozen-code-b.sh lists the measurement closure and fails closed on a dirty tree.

The acceptance pipeline is `set -o pipefail && bash bench/frozen-code-b.sh | diff - <listing>`.
Without pipefail the pipeline status is diff's, so a dirty tree whose index listing is unchanged
would pass. That negative control is asserted below.
"""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "frozen-code-b.sh"


def _env():
    env = os.environ.copy()
    for key in list(env):
        if key.startswith("GIT_"):
            env.pop(key)
    return env


def _git(repo, *args, env):
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", *args],
        cwd=repo,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )


class FrozenCodeBTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self.tmp.name)
        self.env = _env()
        subprocess.run(
            ["git", "-c", "core.autocrlf=false", "init", "-q", "-b", "fixture", str(self.repo)],
            env=self.env,
            check=True,
            capture_output=True,
            text=True,
        )
        bench = self.repo / "bench"
        bench.mkdir()
        shutil.copy2(SCRIPT, bench / "frozen-code-b.sh")
        executor = self.repo / "packages" / "executor"
        executor.mkdir(parents=True)
        (executor / "kept.py").write_text("print('kept')\n", encoding="utf-8")
        notes = self.repo / "notes"
        notes.mkdir()
        (notes / "unlisted.txt").write_text("not in the closure\n", encoding="utf-8")
        _git(self.repo, "add", "bench/frozen-code-b.sh", "packages/executor/kept.py", "notes/unlisted.txt", env=self.env)
        _git(self.repo, "commit", "-q", "-m", "fixture", env=self.env)
        self.clean = self._run()
        self.assertEqual(self.clean.returncode, 0, self.clean.stderr)
        self.listing = self.repo / "listing.txt"
        self.listing.write_text(self.clean.stdout, encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self):
        return subprocess.run(
            ["bash", "bench/frozen-code-b.sh"],
            cwd=self.repo,
            env=self.env,
            capture_output=True,
            text=True,
        )

    def _pipeline(self, pipefail):
        script = "set -o pipefail && bash bench/frozen-code-b.sh | diff - listing.txt" if pipefail else \
            "bash bench/frozen-code-b.sh | diff - listing.txt"
        return subprocess.run(["bash", "-c", script], cwd=self.repo, env=self.env, capture_output=True, text=True)

    def test_clean_tree_lists_executor_and_skips_unlisted(self):
        self.assertIn("packages/executor/kept.py", self.clean.stdout)
        self.assertNotIn("notes/unlisted.txt", self.clean.stdout)
        self.assertNotIn(":(exclude)", (self.repo / "bench" / "frozen-code-b.sh").read_text(encoding="utf-8"))

    def test_modified_tracked_file_is_nonzero_but_listing_unchanged(self):
        target = self.repo / "packages" / "executor" / "kept.py"
        target.write_text("print('changed')\n", encoding="utf-8")
        dirty = self._run()
        self.assertNotEqual(dirty.returncode, 0, dirty.stderr)
        self.assertEqual(dirty.stdout, self.clean.stdout)
        self.assertNotEqual(self._pipeline(True).returncode, 0)
        # Negative control: without pipefail, diff sees the unchanged listing and the pipeline passes.
        self.assertEqual(self._pipeline(False).returncode, 0)

    def test_untracked_file_under_listed_path_is_nonzero(self):
        (self.repo / "packages" / "executor" / "new.py").write_text("x\n", encoding="utf-8")
        dirty = self._run()
        self.assertNotEqual(dirty.returncode, 0, dirty.stderr)
        self.assertEqual(dirty.stdout, self.clean.stdout)
        self.assertNotEqual(self._pipeline(True).returncode, 0)
        self.assertEqual(self._pipeline(False).returncode, 0)

    def test_untracked_file_under_unlisted_path_stays_clean(self):
        (self.repo / "notes" / "extra.txt").write_text("still unlisted\n", encoding="utf-8")
        clean = self._run()
        self.assertEqual(clean.returncode, 0, clean.stderr)
        self.assertEqual(clean.stdout, self.clean.stdout)
        self.assertEqual(self._pipeline(True).returncode, 0)
