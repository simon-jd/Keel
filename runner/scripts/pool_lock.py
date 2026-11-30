"""Delegate one verified exclusive flock to synchronous deployment commands."""

import argparse
import fcntl
import os
import stat
import subprocess
import sys
from pathlib import Path

DEFAULT = Path("/home/postedism/Desktop/holdfast-data/runner-deploy/pool.lock")


def has_flock(fd):
    info = Path(f"/proc/self/fdinfo/{fd}").read_text()
    return any(line.startswith("lock:") and "FLOCK" in line for line in info.splitlines())


def acquire(path, provided=None):
    try:
        target = path.lstat()
    except FileNotFoundError:
        if provided is not None:
            raise
        target = None
    if target is not None and not stat.S_ISREG(target.st_mode):
        raise ValueError("pool lock must be a regular file")

    if provided is None:
        candidates = [int(name) for name in os.listdir("/proc/self/fd") if name.isdecimal()]
    else:
        candidates = [int(provided)]
    # util-linux flock leaves the locked description open without setting an
    # environment variable. Linux retains its original pathname after unlink.
    deleted_name = str(path.parent.resolve() / path.name) + " (deleted)"
    inherited = None
    other_locked_inode = False
    device = target.st_dev if target is not None else path.parent.stat().st_dev
    for fd in candidates:
        try:
            name = os.readlink(f"/proc/self/fd/{fd}")
            actual = os.fstat(fd)
        except FileNotFoundError:
            continue  # The descriptor used by listdir is already closed.
        if name == deleted_name:
            raise ValueError("inherited pool lock was unlinked")
        if target is not None and os.path.samestat(target, actual):
            if inherited is None or has_flock(fd):
                inherited = fd
        elif provided is None and stat.S_ISREG(actual.st_mode) and actual.st_dev == device:
            # After rename, procfs shows the new name. An inherited flock on a
            # different inode on this filesystem cannot prove a fresh bootstrap.
            other_locked_inode = other_locked_inode or has_flock(fd)
    if inherited is not None:
        locked = os.dup(inherited)
    elif provided is not None:
        raise ValueError("delegated descriptor does not name the configured pool lock")
    elif other_locked_inode:
        raise ValueError("inherited flock does not identify the configured pool lock")
    else:
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        locked = os.open(path, flags | (os.O_CREAT if target is None else 0), 0o600)
    try:
        actual = os.fstat(locked)
        if not stat.S_ISREG(actual.st_mode) or (target is not None and not os.path.samestat(target, actual)):
            raise ValueError("pool lock replaced during acquisition")
        fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not os.path.samestat(path.lstat(), actual):
            raise ValueError("pool lock replaced during acquisition")
        return locked
    except BaseException:
        os.close(locked)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lock", type=Path, default=DEFAULT)
    parser.add_argument("--delegate", action="store_true")
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command
    if command[:1] == ["--"]:
        command = command[1:]
    if not command:
        parser.error("missing command")
    fd = acquire(args.lock, os.environ.get("HOLDFAST_POOL_FD"))
    try:
        env = os.environ.copy()
        env.pop("HOLDFAST_POOL_FD", None)
        if args.delegate:
            env["HOLDFAST_POOL_FD"] = str(fd)
        return subprocess.run(
            command, check=False, env=env, close_fds=True, pass_fds=(fd,) if args.delegate else ()
        ).returncode
    finally:
        # A delegate can share the original open file description. Never unlock it.
        os.close(fd)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError) as exc:
        sys.exit("pool lock: " + str(exc))
