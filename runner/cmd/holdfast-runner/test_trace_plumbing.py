"""Offline checks for the traced-runner pool fd, stack teardown, and crash marker.

These tests use a temporary flock file. They never open the deployment pool lock,
never start runner_service, and never compose-up the Langfuse stack.
"""

import contextlib
import fcntl
import io
import json
import os
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "infra"))
sys.path.insert(0, str(ROOT / "runner" / "scripts"))
import trace_runner
import trace_stack

CHECK = """
import json, os, sys
from pathlib import Path
fd_raw = os.environ.get("HOLDFAST_POOL_FD", "")
path, out = sys.argv[1], sys.argv[2]
report = {"fd": fd_raw, "flock": False, "same": False, "error": None}
try:
    fd = int(fd_raw)
    info = Path("/proc/self/fdinfo/%s" % fd).read_text()
    report["flock"] = any(line.startswith("lock:") and "FLOCK" in line for line in info.splitlines())
    report["same"] = os.path.samestat(os.lstat(path), os.fstat(fd))
except Exception as exc:
    report["error"] = repr(exc)
Path(out).write_text(json.dumps(report))
"""


@contextlib.contextmanager
def patched(module, **names):
    saved = {}
    missing = []
    for name in names:
        if hasattr(module, name):
            saved[name] = getattr(module, name)
        else:
            missing.append(name)
    for name, value in names.items():
        setattr(module, name, value)
    try:
        yield
    finally:
        for name, value in saved.items():
            setattr(module, name, value)
        for name in missing:
            delattr(module, name)


@contextlib.contextmanager
def environ(**updates):
    saved = {}
    absent = []
    for key, value in updates.items():
        if key in os.environ:
            saved[key] = os.environ[key]
        else:
            absent.append(key)
        if value is None:
            os.environ.pop(key, None)
        else:
            os.environ[key] = value
    try:
        yield
    finally:
        for key in absent:
            os.environ.pop(key, None)
        os.environ.update(saved)


@contextlib.contextmanager
def saved_signals():
    previous = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        yield
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)


class TracePlumbingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.lock = Path(self.tmp.name) / "pool.lock"
        self.lock.touch()

    def flocked(self):
        fd = os.open(self.lock, os.O_RDWR)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd

    def read_report(self, out):
        self.assertTrue(out.is_file(), "child did not write a pool-fd report")
        return json.loads(out.read_text())

    def assert_same_flock(self, report):
        self.assertIsNone(report["error"], report)
        self.assertTrue(report["flock"], report)
        self.assertTrue(report["same"], report)

    def test_delegated_pool_fd_reaches_service_and_stack_child(self):
        fd = self.flocked()
        out = Path(self.tmp.name) / "service.json"
        real_run = trace_runner.subprocess.run

        def forward(cmd, **kwargs):
            command = [str(part) for part in cmd]
            if any(part.endswith("runner_service.py") for part in command):
                command = [sys.executable, "-c", CHECK, str(self.lock), str(out)]
            return real_run(command, **kwargs)

        with environ(HOLDFAST_POOL_FD=str(fd)), patched(trace_runner.subprocess, run=forward):
            trace_runner.service("stop")
        self.assert_same_flock(self.read_report(out))

        stack_out = Path(self.tmp.name) / "stack.json"
        calls = []

        def fake_compose(env, *args, check=True):
            calls.append(args[:1])
            return 0

        with saved_signals(), environ(HOLDFAST_POOL_FD=str(fd)), patched(
            trace_stack,
            compose=fake_compose,
            wait_healthy=lambda timeout=300: None,
            gpu_lock_held=lambda: False,
            port_busy=lambda port: False,
            project_containers=lambda: [],
        ):
            code = trace_stack.run([sys.executable, "-c", CHECK, str(self.lock), str(stack_out)])
        self.assertEqual(code, 0, calls)
        self.assert_same_flock(self.read_report(stack_out))

    def test_service_refuses_non_integer_pool_fd(self):
        def explode(*_args, **_kwargs):
            raise AssertionError("runner_service was started")

        with environ(HOLDFAST_POOL_FD="nope"), patched(trace_runner.subprocess, run=explode):
            with self.assertRaises(SystemExit) as caught:
                trace_runner.service("stop")
        self.assertIn("HOLDFAST_POOL_FD", str(caught.exception))

    def test_trace_stack_refuses_closed_pool_fd(self):
        calls = []

        def fake_compose(env, *args, check=True):
            calls.append(args)
            return 0

        stderr = io.StringIO()
        with saved_signals(), environ(HOLDFAST_POOL_FD="999999"), patched(
            trace_stack,
            compose=fake_compose,
            wait_healthy=lambda timeout=300: None,
            gpu_lock_held=lambda: False,
            port_busy=lambda port: False,
        ):
            with contextlib.redirect_stderr(stderr):
                code = trace_stack.run([sys.executable, "-c", "raise SystemExit(0)"])
        self.assertEqual(code, 2)
        self.assertEqual(calls, [])
        self.assertIn("HOLDFAST_POOL_FD", stderr.getvalue())

    def test_teardown_env_compose_config(self):
        env = os.environ.copy()
        env.update(trace_stack.placeholder_environment())
        result = subprocess.run(
            ["docker", "compose", "-p", "hfdev-b6-1-cfgtest", "-f", "infra/docker-compose.yml", "config", "-q"],
            cwd=ROOT,
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr[-2000:])

    def test_failing_down_makes_run_nonzero(self):
        def fake_compose(env, *args, check=True):
            if args and args[0] == "down":
                return 1
            return 0

        with saved_signals(), patched(
            trace_stack,
            compose=fake_compose,
            wait_healthy=lambda timeout=300: None,
            gpu_lock_held=lambda: False,
            port_busy=lambda port: False,
            project_containers=lambda: [],
        ):
            code = trace_stack.run([sys.executable, "-c", "import sys; sys.exit(0)"])
        self.assertNotEqual(code, 0)

    def test_child_exit_is_kept_when_teardown_fails(self):
        def fake_compose(env, *args, check=True):
            if args and args[0] == "down":
                return 1
            return 0

        with saved_signals(), patched(
            trace_stack,
            compose=fake_compose,
            wait_healthy=lambda timeout=300: None,
            gpu_lock_held=lambda: False,
            port_busy=lambda port: False,
            project_containers=lambda: [],
        ):
            code = trace_stack.run([sys.executable, "-c", "import sys; sys.exit(7)"])
        self.assertEqual(code, 7)

    def test_down_prints_compose_stderr_and_fails(self):
        def fake_run(cmd, **kwargs):
            if cmd[:2] == ["docker", "ps"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="invalid hostPort: unused\n")

        stderr = io.StringIO()
        with patched(trace_stack.subprocess, run=fake_run):
            with contextlib.redirect_stderr(stderr):
                code = trace_stack.down()
        self.assertNotEqual(code, 0)
        self.assertIn("invalid hostPort: unused", stderr.getvalue())

    def test_leftover_containers_fail_the_run(self):
        def fake_run(cmd, **kwargs):
            if cmd[:2] == ["docker", "ps"]:
                return subprocess.CompletedProcess(cmd, 0, stdout="abc123\n", stderr="")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        stderr = io.StringIO()
        with saved_signals(), patched(
            trace_stack.subprocess,
            run=fake_run,
        ), patched(
            trace_stack,
            wait_healthy=lambda timeout=300: None,
            gpu_lock_held=lambda: False,
            port_busy=lambda port: False,
        ):
            with contextlib.redirect_stderr(stderr):
                code = trace_stack.run([sys.executable, "-c", "import sys; sys.exit(0)"])
        self.assertNotEqual(code, 0)
        self.assertIn("abc123", stderr.getvalue())

    def test_port_busy_ignores_time_wait_and_sees_a_listener(self):
        """TIME-WAIT left by a closed connection is not a listener; a live one is."""
        port = self._dynamic_port()
        # Linux copies SO_REUSEADDR onto the accepted socket and its TIME-WAIT.
        # A later probe can bind over that TIME-WAIT only when both have the flag.
        listener = socket.socket()
        self.addCleanup(listener.close)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", port))
        listener.listen(1)
        client = socket.socket()
        self.addCleanup(client.close)
        client.connect(("127.0.0.1", port))
        accepted, _addr = listener.accept()
        self.addCleanup(accepted.close)
        accepted.close()
        client.close()
        listener.close()
        self._wait_time_wait(port)
        self.assertFalse(trace_stack.port_busy(port))

        live_port = self._dynamic_port()
        live = socket.socket()
        self.addCleanup(live.close)
        live.bind(("127.0.0.1", live_port))
        live.listen(1)
        self.assertTrue(trace_stack.port_busy(live_port))

    def _dynamic_port(self):
        reserved = {3001, 8080, 8081, 8083, 8084, 9090, 13000, 14317, 14318, 18000, 18080, 18089}
        for _ in range(32):
            sock = socket.socket()
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
            sock.close()
            if port not in reserved:
                return port
        self.fail("no dynamic port")

    def _wait_time_wait(self, port):
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            if self._in_time_wait(port):
                return
            time.sleep(0.02)
        self.fail("port %s did not enter TIME-WAIT" % port)

    def _in_time_wait(self, port):
        local = "0100007F:%04X" % port
        with open("/proc/net/tcp", encoding="ascii") as handle:
            for line in handle:
                parts = line.split()
                if len(parts) < 4 or parts[0] == "sl":
                    continue
                if parts[1].upper() == local and parts[3] == "06":
                    return True
        return False

    def _marker(self, sha):
        path = Path(self.tmp.name) / "marker.json"
        payload = {
            "saved": str(Path(self.tmp.name) / "saved"),
            "sha256": sha,
            "deploy": str(Path(self.tmp.name) / "deploy"),
            "otlp": "http://127.0.0.1:9/v1/traces",
            "pii": "http://127.0.0.1:9/redact",
            "pii_log": str(Path(self.tmp.name) / "pii.jsonl"),
            "worktree": str(ROOT),
        }
        path.write_text(json.dumps(payload))
        return path

    def test_marker_removed_after_successful_restore(self):
        sha = "a" * 64
        marker = self._marker(sha)
        calls = []

        def service(*args):
            calls.append(args)

        with patched(
            trace_runner,
            MARKER=marker,
            classify=lambda _marker: "down",
            service=service,
        ), patched(trace_runner.runner_service, digest=lambda _path: sha):
            trace_runner.restore_from_marker()
        self.assertEqual(calls[0][0], "start")
        self.assertFalse(marker.exists())

    def test_marker_kept_when_restore_sha_mismatches(self):
        sha = "a" * 64
        marker = self._marker(sha)
        with patched(
            trace_runner,
            MARKER=marker,
            classify=lambda _marker: "normal",
            service=lambda *_args: None,
        ), patched(trace_runner.runner_service, digest=lambda _path: "b" * 64):
            with self.assertRaises(SystemExit) as caught:
                trace_runner.restore_from_marker()
        self.assertIn("sha256", str(caught.exception))
        self.assertTrue(marker.exists())


if __name__ == "__main__":
    unittest.main()
