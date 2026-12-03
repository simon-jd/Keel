"""The dispatch-gap stand-in calls recover(bound_s=...) and cancels intent 0.

Nothing here touches the deployment pool lock, marker, runner.db, or shared runner.
"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
SCRIPT = REPO / "bench" / "write-staleness" / "dispatch_gap_harness.py"


class DispatchGapHarnessTests(unittest.TestCase):
    def test_intent_zero_is_cancelled_and_released(self):
        source = SCRIPT.read_text(encoding="utf-8")
        self.assertIn("bound_s=BOUND_S", source)
        self.assertNotIn("--bound", source)
        self.assertIn("engine.go:1103", source)
        self.assertIn("reconcileLocked", source)
        self.assertIn("engine.go:51", source)
        self.assertIn("go-test.txt", source)
        self.assertIn("never_started", source)
        self.assertIn("container_absent", source)
        self.assertIn("reconciliation_required", source)
        work = Path(tempfile.mkdtemp(prefix="hf-b52d-gap-"))
        self.addCleanup(shutil.rmtree, work, True)
        env = os.environ.copy()
        env.pop("HOLDFAST_POOL_FD", None)
        env.pop("HOLDFAST_REAL_RUNNER", None)
        env.pop("HOLDFAST_WRITE_CODING_EVIDENCE", None)
        proc = subprocess.run(
            ["/usr/bin/python3", "-IB", str(SCRIPT), str(work)],
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
            cwd=REPO,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        report = json.loads(proc.stdout)
        self.assertTrue(report["ok"], proc.stdout)
        self.assertEqual(report["recover_code"], 0)
        self.assertEqual(report["status"], "cancelled")
        self.assertEqual(report["dispatch_started"], 1)
        self.assertEqual(report["docker_start_intent"], 0)
        self.assertTrue(report["never_started"])
        self.assertTrue(report["container_absent"])
        self.assertTrue(report["released"])
        self.assertTrue(report["baseline_held"])
        self.assertTrue(report["marker_gone"])
        self.assertTrue(report["order_ok"])
        self.assertLess(report["events"].index("stop"), report["events"].index("release"))
        self.assertLess(report["events"].index("inspect"), report["events"].index("stop"))
        self.assertEqual(report["bound_s"], 0.35)
        self.assertFalse((work / "marker.json").exists())
        real_marker = Path("/home/postedism/Desktop/holdfast-data/eval/study-runner-active.json")
        self.assertFalse(str(work).startswith("/home/postedism/Desktop/holdfast-data/runner-deploy"))
        self.assertNotEqual(work / "marker.json", real_marker)
