"""Install a complete incident directory on Linux. Writers lock its stable parent inode.

For a recorded run, the staged ledger must extend the currently visible one by
one entry. A concurrent loser keeps its staged measurements and exits nonzero.
"""
import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import stat
import sys


def read_json(path):
    return json.loads(path.read_bytes())


def checked_ledger(directory):
    ledger = read_json(directory / "generations.json")
    if not ledger or any(row["generation"] != i for i, row in enumerate(ledger, 1)):
        raise ValueError(f"invalid generation sequence in {directory}")
    digest = hashlib.sha256((directory / "summary.json").read_bytes()).hexdigest()
    if ledger[-1]["summary_sha256"] != digest:
        raise ValueError(f"summary digest differs from the last generation in {directory}")
    return ledger


def exchange(stage, visible):
    # rename() alone cannot replace a non-empty directory. Both names stay
    # valid throughout RENAME_EXCHANGE, including if the publisher is killed.
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    at_fdcwd, rename_exchange = -100, 2
    if rename(at_fdcwd, os.fsencode(stage), at_fdcwd, os.fsencode(visible), rename_exchange):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err))


def publish(stage, visible, mode):
    if mode not in ("record", "scratch"):
        raise ValueError("expected record or scratch")
    runs = read_json(stage / "summary.json")["runs"]
    if type(runs) is not int or runs < 1:
        raise ValueError("invalid run count")
    for i in range(1, runs + 1):
        for name in (f"runs/run-{i}.json", f"explain/run-{i}.json", f"explain/run-{i}-before-restart.json"):
            read_json(stage / name)
    if not (stage / "README.md").read_text().strip():
        raise ValueError("missing evidence description")
    ledger = checked_ledger(stage) if mode == "record" else None
    visible.parent.mkdir(parents=True, exist_ok=True)
    parent = os.open(visible.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(parent, fcntl.LOCK_EX)
        if ledger is not None:
            prior = []
            if visible.exists() and any(visible.iterdir()):
                prior = checked_ledger(visible)
                if not os.access(visible / "generations.json", os.W_OK):
                    raise PermissionError("the visible generation ledger is read-only")
            if ledger[:-1] != prior:
                raise ValueError("the visible generation changed; staged results were retained")
        if visible.exists():
            stage.chmod(stat.S_IMODE(visible.stat().st_mode))
            exchange(stage, visible)
        else:
            stage.chmod(0o755)
            stage.rename(visible)
    finally:
        os.close(parent)


if __name__ == "__main__":
    publish(Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3])
