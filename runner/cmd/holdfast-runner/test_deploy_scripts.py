"""Offline contract for the Holdfast daemon, runner, and crash-matrix wrapper.

These checks do not start Docker, pull images, or mount volumes. They do not
take the deployment pool lock. The 11-case crash matrix is the proof of the
daemon, the runner, and the mounted-pool run. This file only checks that the
wrapper's flock is a real command held across the rootlesskit re-exec.
"""
import os
import re
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

RUNNER = Path(__file__).resolve().parents[2]
SCRIPTS = RUNNER / "scripts"


def run_script(path, *args):
    return subprocess.run([str(path), *args], capture_output=True, text=True, timeout=30)


class DeployScriptTests(unittest.TestCase):
    def test_rootless_docker_status_is_recognized(self):
        script = SCRIPTS / "rootless-docker.sh"
        self.assertTrue(script.is_file() and os_executable(script), "rootless-docker.sh missing")
        proc = run_script(script, "status")
        self.assertIn(proc.returncode, (0, 1), proc.stdout + proc.stderr)

    def test_rootless_docker_rejects_unknown_command(self):
        proc = run_script(SCRIPTS / "rootless-docker.sh", "nope")
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)

    def test_runner_status_is_recognized(self):
        script = SCRIPTS / "runner.sh"
        self.assertTrue(script.is_file() and os_executable(script), "runner.sh missing")
        proc = run_script(script, "status")
        self.assertIn(proc.returncode, (0, 1), proc.stdout + proc.stderr)

    def test_runner_rejects_unknown_command(self):
        proc = run_script(SCRIPTS / "runner.sh", "nope")
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)

    def test_crash_matrix_wrapper_holds_pool_lock_inside_rootlesskit(self):
        script = SCRIPTS / "faults" / "run-runner-matrix.sh"
        text = script.read_text()
        commented = text + "\n# flock -n 9\n# exec 9>&-\n# rootlesskit\n"
        self.assertEqual(depth0_bash(commented).count("flock -n 9"), depth0_bash(text).count("flock -n 9"))
        body = depth0_bash(text)
        lock_at = body.find('exec 9>"$LOCK"')
        flock_at = body.find("flock -n 9")
        stops = [item.start() for item in re.finditer(r'runner\.sh" stop', body)]
        remove_at = body.find('rm -rf "$STATE_DIR"')
        kit_at = body.find("/usr/bin/rootlesskit --net=host --propagation=rslave --state-dir=\"$STATE_DIR\"")
        self.assertGreaterEqual(lock_at, 0, body)
        self.assertLess(lock_at, flock_at, body)
        self.assertGreaterEqual(len(stops), 2, body)
        self.assertLess(flock_at, stops[0], body)
        self.assertLess(stops[0], stops[1], body)
        self.assertLess(stops[1], remove_at, body)
        self.assertLess(remove_at, kit_at, body)
        self.assertIn('"$0"', body[kit_at:], body)
        self.assertNotIn("9>&-", body)
        self.assertNotIn("flock -n 9", body[:lock_at])
        held = hold_lock_across_rootlesskit()
        self.assertTrue(held)
        proc = run_script(script, "--help")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


def os_executable(path):
    return path.stat().st_mode & 0o111 != 0


def strip_bash_comments(text):
    out = []
    i = 0
    quote = ""
    while i < len(text):
        c = text[i]
        if quote:
            out.append(c)
            if c == "\\" and quote != "'" and i + 1 < len(text):
                out.append(text[i + 1])
                i += 2
                continue
            if c == quote:
                quote = ""
            i += 1
            continue
        if c in ("'", '"'):
            quote = c
            out.append(c)
            i += 1
            continue
        if c == "#":
            while i < len(text) and text[i] != "\n":
                i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out)


def depth0_bash(text):
    """Keep only unquoted text outside parentheses and braces."""
    text = strip_bash_comments(text)
    out = []
    depth = 0
    quote = ""
    i = 0
    while i < len(text):
        c = text[i]
        if quote:
            if depth == 0:
                out.append(c)
            if c == "\\" and quote != "'" and i + 1 < len(text):
                if depth == 0:
                    out.append(text[i + 1])
                i += 2
                continue
            if c == quote:
                quote = ""
            i += 1
            continue
        if c in ("'", '"'):
            quote = c
            if depth == 0:
                out.append(c)
            i += 1
            continue
        if c in "({":
            depth += 1
            i += 1
            continue
        if c in ")}":
            depth = max(0, depth - 1)
            i += 1
            continue
        if depth == 0:
            out.append(c)
        i += 1
    return "".join(out)


def hold_lock_across_rootlesskit():
    """A temporary lock must stay busy inside rootlesskit and free after it exits."""
    with tempfile.TemporaryDirectory() as temporary:
        lock = os.path.join(temporary, "pool.lock")
        os.close(os.open(lock, os.O_CREAT | os.O_WRONLY, 0o600))
        proc = subprocess.Popen(
            [
                "/bin/bash",
                "-c",
                'exec 9>"$1"; flock -n 9 || exit 3; exec /usr/bin/rootlesskit --net=host --propagation=rslave /bin/sleep 30',
                "holdfast-lock-probe",
                lock,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = time.time() + 15
            while time.time() < deadline:
                if proc.poll() is not None:
                    err = proc.stderr.read().decode()
                    raise AssertionError("rootlesskit exited %s: %s" % (proc.returncode, err))
                try:
                    command = Path("/proc/%s/cmdline" % proc.pid).read_bytes()
                    held_fd = Path("/proc/%s/fd/9" % proc.pid).exists()
                except OSError:
                    time.sleep(0.05)
                    continue
                # Match argv[0], not any argument: bash's own cmdline carries the
                # -c script, which names rootlesskit, so a substring match let the
                # probe take the lock before bash's `flock -n 9` (exit 3).
                if command.split(b"\0", 1)[0] == b"/usr/bin/rootlesskit" and held_fd:
                    probe = subprocess.run(["/usr/bin/flock", "-n", lock, "-c", "true"], capture_output=True)
                    if probe.returncode != 0:
                        break
                time.sleep(0.05)
            else:
                raise AssertionError("flock was not held by the rootlesskit process")
        finally:
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
            proc.stderr.close()
        # The parent wait() returns before rootlesskit's child closes the
        # inherited flock fd. Measured release is under 20ms; a leaked child
        # would keep the lock for the rest of `sleep 30`.
        deadline = time.time() + 1
        probe = None
        while time.time() < deadline:
            probe = subprocess.run(["/usr/bin/flock", "-n", lock, "-c", "true"], capture_output=True, timeout=5)
            if probe.returncode == 0:
                break
            time.sleep(0.01)
        if probe is None or probe.returncode != 0:
            raise AssertionError(probe.stderr if probe is not None and probe.stderr else b"pool lock still held after rootlesskit exited")
    return True


if __name__ == "__main__":
    unittest.main()
