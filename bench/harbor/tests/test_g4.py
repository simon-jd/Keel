"""Process-lifetime and evidence checks for the B3.4 pass, lock, and reserve rules."""
import json
import os
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import child_guard  # noqa: E402
import run_tb  # noqa: E402


REPO = Path(__file__).resolve().parents[3]


def _git_env():
    env = os.environ.copy()
    env.pop("GIT_DIR", None)
    env.pop("GIT_WORK_TREE", None)
    return env


def _script(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IEXEC)


HARBOR = """#!/usr/bin/env python3
import signal
import sys
import time

def stop(signum, _frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
if "--version" in sys.argv:
    print("0.28.0")
    raise SystemExit(0)
if "run" in sys.argv:
    time.sleep(90)
raise SystemExit(0)
"""

DOCKER = """#!/usr/bin/env python3
import sys
args = sys.argv[1:]
if args[:2] == ["image", "inspect"]:
    print("[]")
raise SystemExit(0)
"""

TSX = """#!/usr/bin/env python3
import signal
import time

def stop(signum, _frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
print("HOLDFAST_READY 9", flush=True)
time.sleep(90)
"""


def far_deadline():
    # These tests run the real clock, so the deadline must move with it.
    return (datetime.now(timezone.utc) + timedelta(hours=6)).isoformat()


def live_pids(token):
    found = []
    root = Path("/proc")
    for entry in root.iterdir():
        if not entry.name.isdigit():
            continue
        if entry.name == str(os.getpid()):
            continue
        try:
            command = (entry / "cmdline").read_bytes().replace(b"\0", b" ").decode("utf-8", "replace")
        except OSError:
            continue
        if token in command:
            found.append(int(entry.name))
    return found


def kill_token(token):
    for pid in live_pids(token):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass


def wait_rows(path, predicate, proc, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.is_file():
            rows = []
            for line in path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    rows.append(json.loads(line))
            if predicate(rows):
                return rows
        if proc.poll() is not None:
            return None
        time.sleep(0.05)
    return None


class ProcessTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory(prefix="hf-g4-")
        self.root = Path(self._td.name)
        self.tasks = self.root / "tasks" / "solo"
        self.tasks.mkdir(parents=True)
        (self.tasks / "task.toml").write_text(
            '[agent]\ntimeout_sec = 30\n[environment]\ndocker_image = "tb2-test/solo:1"\n',
            encoding="utf-8",
        )
        self.repo = self.root / "repo"
        profile = self.repo / "harness" / "profiles"
        profile.mkdir(parents=True)
        (profile / "C0.json").write_text("{}\n", encoding="utf-8")
        env = _git_env()
        subprocess.run(["git", "-C", str(self.repo), "init", "-q"], check=True, env=env, capture_output=True)
        subprocess.run(["git", "-C", str(self.repo), "config", "user.email", "dev@example.com"], check=True, env=env)
        subprocess.run(["git", "-C", str(self.repo), "config", "user.name", "dev"], check=True, env=env)
        subprocess.run(["git", "-C", str(self.repo), "add", "harness"], check=True, env=env, capture_output=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "init"], check=True, env=env, capture_output=True)
        bindir = self.root / "bin"
        _script(bindir / "harbor", HARBOR)
        _script(bindir / "docker", DOCKER)
        _script(self.repo / "node_modules" / ".bin" / "tsx", TSX)
        self.out = self.root / "out"
        self.key = self.root / "key"
        self.key.write_text("not-a-real-key\n", encoding="utf-8")
        self.cfg = {
            "tasks_dir": str(self.tasks.parent),
            "harbor_bin": "harbor",
            "out_dir": str(self.out),
            "key_file": str(self.key),
            "budget_usd": 60,
            "trial_cap_usd": 2,
            "reserve_usd": 1,
            "effort": "medium",
            "seed": 1,
            "n_tasks": 1,
            "model": "claude-sonnet-5-5",
            "holdfast_profile": "C0",
            "markers": [],
            "repo_root": str(self.repo),
            "parallel_pairs": 1,
        }
        sizes = run_tb.evidence_dir(self.cfg) / "image-sizes.json"
        sizes.parent.mkdir(parents=True)
        sizes.write_text(json.dumps({"images": {"solo": {"image": "tb2-test/solo:1", "disk_bytes": 1000}}}), encoding="utf-8")
        run_tb.select(self.cfg)
        run_tb.prereg(self.cfg, _VersionRunner())
        self.config_path = self.root / "config.json"
        self.config_path.write_text(json.dumps(self.cfg), encoding="utf-8")
        self.procs = []

    def tearDown(self):
        for proc in self.procs:
            if proc.poll() is None:
                try:
                    os.kill(proc.pid, signal.SIGKILL)
                except OSError:
                    pass
                proc.wait(timeout=5)
        kill_token(str(self.root))
        self._td.cleanup()

    def _env(self):
        env = _git_env()
        env["PATH"] = str(self.root / "bin") + os.pathsep + env.get("PATH", "")
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"
        return env

    def _spawn(self, *args):
        proc = subprocess.Popen(
            [sys.executable, str(REPO / "bench" / "harbor" / "run_tb.py"), "--config", str(self.config_path), *args],
            cwd=str(REPO),
            env=self._env(),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        self.procs.append(proc)
        return proc

    def _results(self):
        path = self.out / "results.jsonl"
        rows = []
        if path.is_file():
            for line in path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    rows.append(json.loads(line))
        return rows

    def test_sigterm_leaves_no_child_and_the_next_run_starts_attempt_2_once(self):
        proc = self._spawn("run", "--max-pairs", "1", "--deadline", far_deadline())
        try:
            rows = wait_rows(
                self.out / "results.jsonl",
                lambda found: any(row.get("event") == "trial_start" and row.get("attempt") == 1 for row in found),
                proc,
                20,
            )
            self.assertIsNotNone(rows, proc.stderr.read() if proc.poll() is not None else "no trial_start")
            os.kill(proc.pid, signal.SIGTERM)
            proc.wait(timeout=20)
            self.assertEqual(proc.returncode, 143)
            self.assertEqual(live_pids(str(self.root)), [])
            self.assertFalse(any(row.get("event") == "trial_end" for row in self._results()))
            again = self._spawn("run", "--max-pairs", "1", "--deadline", far_deadline())
            try:
                second = wait_rows(
                    self.out / "results.jsonl",
                    lambda found: sum(1 for row in found if row.get("event") == "trial_start" and row.get("attempt") == 2) == 1,
                    again,
                    20,
                )
                self.assertIsNotNone(second)
                self.assertEqual(sum(1 for row in second if row.get("attempt") == 2 and row.get("event") == "trial_start"), 1)
                self.assertEqual(sum(1 for row in second if row.get("event") == "trial_interrupted"), 1)
                self.assertFalse(any(row.get("attempt") == 3 for row in second))
                self.assertFalse(any(
                    row.get("event") == "trial_end" and row.get("attempt") == 1 for row in second
                ))
            finally:
                if again.poll() is None:
                    os.kill(again.pid, signal.SIGKILL)
                    again.wait(timeout=5)
        finally:
            if proc.poll() is None:
                os.kill(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)

    def test_sigkill_reaps_children_and_the_next_run_starts_attempt_2_once(self):
        proc = self._spawn("run", "--max-pairs", "1", "--deadline", far_deadline())
        try:
            rows = wait_rows(
                self.out / "results.jsonl",
                lambda found: any(row.get("event") == "trial_start" for row in found),
                proc,
                20,
            )
            self.assertIsNotNone(rows)
            os.kill(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline and live_pids(str(self.root)):
                time.sleep(0.05)
            self.assertEqual(live_pids(str(self.root)), [])
            self.assertFalse(any(row.get("event") == "trial_end" for row in self._results()))
            again = self._spawn("run", "--max-pairs", "1", "--deadline", far_deadline())
            try:
                second = wait_rows(
                    self.out / "results.jsonl",
                    lambda found: any(row.get("event") == "trial_start" and row.get("attempt") == 2 for row in found),
                    again,
                    20,
                )
                self.assertIsNotNone(second)
                self.assertEqual(sum(1 for row in second if row.get("attempt") == 2 and row.get("event") == "trial_start"), 1)
            finally:
                if again.poll() is None:
                    os.kill(again.pid, signal.SIGKILL)
                    again.wait(timeout=5)
        finally:
            if proc.poll() is None:
                os.kill(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)

    def test_a_second_run_exits_5_while_the_first_holds_the_lock(self):
        proc = self._spawn("run", "--max-pairs", "1", "--deadline", far_deadline())
        try:
            rows = wait_rows(
                self.out / "results.jsonl",
                lambda found: any(row.get("event") == "trial_start" for row in found),
                proc,
                20,
            )
            self.assertIsNotNone(rows)
            second = self._spawn("run", "--max-pairs", "1", "--deadline", far_deadline())
            try:
                try:
                    out, err = second.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    os.kill(second.pid, signal.SIGKILL)
                    second.wait(timeout=5)
                    self.fail("second run did not exit")
                self.assertEqual(second.returncode, 5)
                self.assertIn("lock", (out + err).lower())
            finally:
                if second.poll() is None:
                    os.kill(second.pid, signal.SIGKILL)
                    second.wait(timeout=5)
        finally:
            if proc.poll() is None:
                os.kill(proc.pid, signal.SIGKILL)
                proc.wait(timeout=5)

    def test_the_lock_outlives_run_tb_while_a_child_is_alive(self):
        cfg = dict(self.cfg, out_dir=str(self.root / "held"))
        fd = run_tb._acquire_lock(cfg)
        child = subprocess.Popen(["sleep", "30"], pass_fds=(fd,))
        try:
            run_tb._release_lock(fd)
            self.assertIsNone(run_tb._acquire_lock(cfg))
        finally:
            child.kill()
            child.wait(timeout=5)
        again = run_tb._acquire_lock(cfg)
        self.assertIsNotNone(again)
        run_tb._release_lock(again)

    def test_runner_passes_the_lock_fd_to_the_child(self):
        fd = os.open(self.root / "ledger.lock", os.O_RDWR | os.O_CREAT, 0o644)
        os.set_inheritable(fd, True)
        runner = run_tb.Runner()
        runner.lock_fd = fd
        try:
            code, tail = runner.run(
                [sys.executable, "-c", "import os; print(','.join(sorted(os.listdir('/proc/self/fd'), key=int)))"],
                {},
                None,
                10,
            )
        finally:
            os.close(fd)
        self.assertEqual(code, 0, tail)
        listed = [item.strip() for item in tail.replace(" ", "").split(",") if item.strip()]
        self.assertIn(str(fd), listed)

    def test_guard_kills_a_child_that_ignores_sigterm(self):
        child = subprocess.Popen(
            [sys.executable, "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print('up', flush=True); time.sleep(60)"],
            stdout=subprocess.PIPE, text=True, start_new_session=True,
        )
        try:
            self.assertEqual(child.stdout.readline(), "up\n")
            self.assertEqual(child_guard.KILL_AFTER_SECONDS, 60)
            started = time.monotonic()
            self.assertEqual(child_guard._stop_group(child, 0.3), 128 + signal.SIGKILL)
            self.assertGreaterEqual(time.monotonic() - started, 0.3)
        finally:
            child.kill()
            child.wait(timeout=5)
            child.stdout.close()

    def test_smoke_record_names_the_comparison_sample(self):
        path = REPO / "docs" / "evidence" / "terminal-bench" / "smoke-20261209.json"
        raw = path.read_text(encoding="utf-8")
        document = json.loads(raw)
        self.assertEqual(document["in_comparison_sample"], ["build-cython-ext"])
        self.assertTrue(any("build-cython-ext" in line and "30-task" in line for line in document["findings"]))
        self.assertEqual(len(document["findings"]), 5)
        self.assertIn("adaptive-rejection-sampler failed in both rounds", document["findings"][0])


class _VersionRunner:
    def run(self, cmd, env, cwd, timeout):
        return 0, "0.28.0\n"

    def now(self):
        return datetime(2026, 12, 9, 12, tzinfo=timezone.utc)


if __name__ == "__main__":
    unittest.main()
