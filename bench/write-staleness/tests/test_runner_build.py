"""Reproducible runner build: -trimpath -buildvcs=false, no VCS stamp."""
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from study_runner import build_tree_runner, sha256_file

TREE = Path(__file__).resolve().parents[3]


def _vcs_stamped(binary):
    out = subprocess.check_output(["go", "version", "-m", str(binary)], text=True)
    stamped = []
    for line in out.splitlines():
        for part in line.split():
            if part == "vcs" or part.startswith("vcs=") or part.startswith("vcs."):
                stamped.append(line)
    return out, stamped


@unittest.skipUnless(shutil.which("go"), "go is not on PATH")
class RunnerBuildTests(unittest.TestCase):
    def test_trimpath_build_matches_a_copy_outside_any_git_repository(self):
        env = os.environ.copy()
        os.environ["GOPROXY"] = "off"
        os.environ["GOSUMDB"] = "off"
        first = Path(tempfile.mkdtemp(prefix="hf-b52d-build-"))
        second = Path(tempfile.mkdtemp(prefix="hf-b52d-build-"))
        copy_root = Path(tempfile.mkdtemp(prefix="hf-b52d-runner-copy-"))
        try:
            self.assertFalse((copy_root / ".git").exists())
            shutil.copytree(TREE / "runner", copy_root / "runner", symlinks=True)
            self.assertFalse((copy_root / ".git").exists())
            built, digest = build_tree_runner(TREE, first)
            copied, copied_digest = build_tree_runner(copy_root, second)
            self.assertEqual(digest, copied_digest)
            self.assertEqual(digest, sha256_file(built))
            self.assertEqual(copied_digest, sha256_file(copied))
            self.assertNotEqual(built.resolve(), copied.resolve())
            _out, stamped = _vcs_stamped(built)
            self.assertEqual(stamped, [], _out)
            _copied_out, copied_stamped = _vcs_stamped(copied)
            self.assertEqual(copied_stamped, [], _copied_out)
        finally:
            os.environ.clear()
            os.environ.update(env)
            shutil.rmtree(first, ignore_errors=True)
            shutil.rmtree(second, ignore_errors=True)
            shutil.rmtree(copy_root, ignore_errors=True)
