"""Offline contract for the Holdfast daemon, runner, and crash-matrix wrapper.

These checks do not start Docker, pull images, or mount volumes. They do not
take the deployment pool lock. The 11-case crash matrix is the proof of the
daemon, the runner, and the mounted-pool run. This file only checks that the
wrapper's flock is a real command held across the rootlesskit re-exec.
"""
import os
import subprocess
import tempfile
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
        body = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
        delegate = body.index('exec "$REPO/runner/scripts/with-pool-lock.sh" "$0"')
        verify = body.index('pool_lock.py" --lock "$LOCK"')
        stop = body.index('runner.sh" stop')
        kit = body.index('/usr/bin/rootlesskit --net=host')
        self.assertLess(delegate, verify)
        self.assertLess(verify, stop)
        self.assertLess(stop, kit)
        self.assertIn('"$0"', body[kit:])
        with tempfile.TemporaryDirectory() as directory:
            lock = Path(directory) / "pool.lock"
            lock.touch()
            # rootlesskit starts its own process tree. A separate open description
            # in that tree must conflict for the duration of the workload.
            cmd = ["/usr/bin/python3", "-IB", str(SCRIPTS / "pool_lock.py"), "--lock", str(lock), "--delegate",
                   "--", "/usr/bin/rootlesskit", "--net=host", "--propagation=rslave", "/bin/sh", "-c",
                   'flock -n "$1" true; test "$?" = 1', "probe", str(lock)]
            env = os.environ.copy()
            env.pop("HOLDFAST_POOL_FD", None)
            subprocess.run(["flock", str(lock), *cmd], env=env, check=True, capture_output=True, timeout=20)
            subprocess.run(["flock", "-n", str(lock), "true"], check=True)
        proc = run_script(script, "--help")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


def os_executable(path):
    return path.stat().st_mode & 0o111 != 0


if __name__ == "__main__":
    unittest.main()
