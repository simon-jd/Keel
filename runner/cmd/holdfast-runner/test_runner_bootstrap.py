"""Start a new deployment through the real lock and configuration lookup."""

import fcntl
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
import runner_service


class BootstrapTests(unittest.TestCase):
    def test_first_normal_start_generates_configuration_under_lock(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            lock = root / "pool.lock"
            self.assertFalse(lock.exists())
            config = root / "var/local/runner.json"
            calls = []

            def generate(argv, **kwargs):
                calls.append(Path(argv[-1]).name)
                with lock.open() as other, self.assertRaises(BlockingIOError):
                    fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
                config.parent.mkdir(parents=True)
                config.write_text(
                    json.dumps({"server": {"unix_socket": str(root / "runner.sock")}})
                )

            with (
                patch.object(runner_service, "SHARED", root),
                patch.dict(os.environ, HOLDFAST_RUNNER_DEPLOY=temp),
                patch.object(sys, "argv", ["runner.sh", "start"]),
                patch.object(runner_service.subprocess, "run", side_effect=generate),
                patch.object(
                    runner_service, "peer", side_effect=RuntimeError("socket reached")
                ) as peer,
            ):
                with self.assertRaisesRegex(RuntimeError, "socket reached"):
                    runner_service.main()
                self.assertEqual(calls, ["deploy-config.py"])
                peer.assert_called_once_with(root / "runner.sock")

    def test_pinned_restore_requires_its_original_configuration(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "pool.lock").touch()
            with (
                patch.object(runner_service, "SHARED", root),
                patch.dict(os.environ, HOLDFAST_RUNNER_DEPLOY=temp),
                patch.object(
                    sys,
                    "argv",
                    [
                        "runner.sh",
                        "start",
                        "--restore-binary",
                        "saved",
                        "--sha256",
                        "a" * 64,
                    ],
                ),
                patch.object(runner_service.subprocess, "run") as generate,
                self.assertRaises(FileNotFoundError),
            ):
                runner_service.main()
            generate.assert_not_called()
