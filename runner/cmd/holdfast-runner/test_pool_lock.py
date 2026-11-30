"""Exercise the same descriptor checks as the deployment and real-test launchers."""

import fcntl
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HELPER = Path(__file__).resolve().parents[2] / "scripts/pool_lock.py"


class PoolLockTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "pool.lock"
        self.path.touch()
        self.env = os.environ.copy()
        self.env.pop("HOLDFAST_POOL_FD", None)
        self.cmd = [sys.executable, "-IB", str(HELPER), "--lock", str(self.path), "--delegate", "--"]

    def test_outer_flock_and_nested_delegate_share_exclusion(self):
        check = [
            sys.executable,
            "-IB",
            "-c",
            'import subprocess,sys;sys.exit(0 if subprocess.run(["flock","-n",sys.argv[1],"true"]).returncode==1 else 1)',
            str(self.path),
        ]
        subprocess.run(
            ["flock", str(self.path), *self.cmd, *self.cmd, *check], check=True, env=self.env, timeout=5
        )
        subprocess.run(["flock", "-n", str(self.path), "true"], check=True)

    def test_same_inode_open_is_not_exclusion(self):
        with self.path.open("rb") as owner, self.path.open("rb") as imposter:
            fcntl.flock(owner, fcntl.LOCK_EX)
            result = subprocess.run(
                self.cmd + ["true"],
                env=dict(self.env, HOLDFAST_POOL_FD=str(imposter.fileno())),
                pass_fds=(imposter.fileno(),),
                capture_output=True,
                check=False,
                timeout=3,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"temporarily unavailable", result.stderr)

    def test_foreign_or_closed_designated_fd_is_refused(self):
        with open(os.devnull, "rb") as other:
            for fd in (other.fileno(), 8888):
                result = subprocess.run(
                    self.cmd + ["true"],
                    env=dict(self.env, HOLDFAST_POOL_FD=str(fd)),
                    pass_fds=(other.fileno(),),
                    capture_output=True,
                    check=False,
                    timeout=3,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(b"does not name", result.stderr)

    def test_missing_designated_lock_does_not_create_a_replacement(self):
        with self.path.open("rb") as owner:
            fcntl.flock(owner, fcntl.LOCK_EX)
            self.path.unlink()
            result = subprocess.run(
                self.cmd + ["true"],
                env=dict(self.env, HOLDFAST_POOL_FD=str(owner.fileno())),
                pass_fds=(owner.fileno(),),
                capture_output=True,
                check=False,
                timeout=3,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(self.path.exists())

    def test_displaced_implicit_outer_flock_refuses_delegation(self):
        marker = self.path.with_name("delegated")
        for move in ("unlink", "rename"):
            for replace in ("yes", "no"):
                with self.subTest(move=move, replace=replace):
                    script = (
                        'if [ "$2" = unlink ]; then rm -- "$1"; else mv -- "$1" "$1.old"; fi; '
                        'if [ "$3" = yes ]; then touch -- "$1"; fi; shift 3; exec "$@"'
                    )
                    result = subprocess.run(
                        [
                            "flock",
                            str(self.path),
                            "sh",
                            "-ec",
                            script,
                            "outer",
                            str(self.path),
                            move,
                            replace,
                            *self.cmd,
                            "touch",
                            str(marker),
                        ],
                        check=False,
                        env=self.env,
                        capture_output=True,
                        timeout=5,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertFalse(marker.exists())
                    self.assertEqual(self.path.exists(), replace == "yes")
