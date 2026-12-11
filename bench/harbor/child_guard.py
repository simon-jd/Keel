"""Keep one child alive only while the orchestrator is alive.

stdin is a pipe whose write end the orchestrator holds. The command runs in a
new session with stdin from /dev/null and the orchestrator's stdout and stderr.
On pipe EOF, SIGTERM, or SIGINT, the child's process group gets SIGTERM, then
SIGKILL if it is still alive after 60 seconds. The exit status is the child's
(128 plus the signal number when the child died from a signal).
"""
import os
import select
import signal
import subprocess
import sys

KILL_AFTER_SECONDS = 60


def _status(child):
    code = child.returncode
    if code is None:
        return 1
    if code < 0:
        return 128 - code
    return code


def _stop_group(child, kill_after=KILL_AFTER_SECONDS):
    if child.poll() is not None:
        return _status(child)
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        pass
    try:
        child.wait(timeout=kill_after)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        child.wait()
    return _status(child)


def main(argv):
    if "--" not in argv:
        return 2
    cmd = argv[argv.index("--") + 1:]
    if not cmd:
        return 2
    pass_fds = []
    lock_text = os.environ.get("HOLDFAST_LOCK_FD")
    if lock_text:
        lock_fd = int(lock_text)
        os.set_inheritable(lock_fd, True)
        pass_fds.append(lock_fd)
    # Handlers first: a signal before the child exists still stops it below.
    stop = False

    def mark(_signum, _frame):
        nonlocal stop
        stop = True

    signal.signal(signal.SIGTERM, mark)
    signal.signal(signal.SIGINT, mark)
    child = subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=None,
        stderr=None,
        start_new_session=True,
        close_fds=True,
        pass_fds=tuple(pass_fds),
    )
    stdin = sys.stdin.fileno()
    while not stop:
        if child.poll() is not None:
            return _status(child)
        try:
            readable, _, _ = select.select([stdin], [], [], 0.2)
        except InterruptedError:
            continue
        if not readable:
            continue
        try:
            chunk = os.read(stdin, 65536)
        except OSError:
            stop = True
            break
        if chunk == b"":
            stop = True
            break
    return _stop_group(child)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
