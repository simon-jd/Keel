"""Crash-consistent campaign manifests. Callers hold the verified deployment lock."""

import hashlib
import json
import os
import stat
import tempfile
import time
import uuid
from pathlib import Path


def syncdir(directory):
    fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private_dir(path):
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = path.lstat()
    if (
        path.resolve() != path
        or not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise ValueError("campaign directory must be private and directly owned")
    return path


def persist(path, value, immutable=False):
    data = (
        json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n"
    ).encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        temp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            if immutable:
                try:
                    os.link(temp, path)
                except FileExistsError:
                    if path.read_bytes() != data:
                        raise ValueError("immutable campaign record changed")
            else:
                os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)
    syncdir(path.parent)


def load(path):
    return json.loads(path.read_bytes())


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def make_schedule(campaign, case=None):
    coords = [(p, t) for p in range(1, 7) for t in range(1, 6)]
    if case:
        point = {
            "lost-reply": 6,
            "lost-request": 1,
            "after-prepared": 2,
            "after-start-intent": 3,
            "explain-unknown": 3,
        }[case]
        coords = [(point, 1)]
    namespace = uuid.UUID(campaign)

    def stable(seed, label):
        return str(uuid.uuid5(namespace, seed + "/" + label))

    cells = []
    for point, trial in coords:
        seed = f"{campaign}/{point}/{trial}"
        run = stable(seed, "run")
        nonce = hashlib.sha256((seed + "/hold").encode()).hexdigest()
        kernel = point == 1 and case is None
        call_args = {"record": "effect"}
        identity = (
            [run, 1, "record_effect", call_args]
            if kernel
            else [campaign, point, trial, run]
        )
        operation = hashlib.sha256(
            json.dumps(
                identity, sort_keys=True, ensure_ascii=False, separators=(",", ":")
            ).encode()
        ).hexdigest()
        cells.append(
            {
                "point": point,
                "trial": trial,
                "case": case,
                "kernel": kernel,
                "profile": "C0" if trial in (2, 4) else "C1",
                "cut": "after_pending_commit"
                if trial in (3, 4)
                else "after_paid_reservation",
                "run_id": run,
                "tenant": "hf-b12",
                "runner_run": "b12-" + run,
                "workspace": "b12-" + stable(seed, "workspace"),
                "receiver": stable(seed, "receiver"),
                "assignment": stable(seed, "assignment"),
                "operation_id": operation,
                "nonce": nonce,
                "tool_args": call_args,
            }
        )
    return cells


class Campaign:
    def __init__(self, root, campaign):
        if str(uuid.UUID(campaign)) != campaign:
            raise ValueError("invalid campaign ID")
        self.root = private_dir(root)
        self.id = campaign
        self.dir = self.root / campaign
        self.pointer = self.root / "active.json"

    @classmethod
    def active(cls, root):
        path = root / "active.json"
        if not path.exists():
            return None
        ptr = load(path)
        c = cls(root, ptr["campaign"])
        if digest(c.dir / "manifest.json") != ptr["manifest_sha256"]:
            raise ValueError("campaign manifest identity changed")
        return c

    def start(self, manifest):
        if self.pointer.exists():
            raise ValueError("active campaign requires recovery")
        private_dir(self.dir)
        if manifest["id"] != self.id:
            raise ValueError("campaign mismatch")
        persist(self.dir / "manifest.json", manifest, immutable=True)
        persist(
            self.dir / "state.json",
            {"phase": "planned", "active": None, "resources": {}, "completed": []},
        )
        persist(
            self.pointer,
            {
                "campaign": self.id,
                "manifest_sha256": digest(self.dir / "manifest.json"),
            },
            immutable=True,
        )

    @property
    def manifest(self):
        return load(self.dir / "manifest.json")

    @property
    def state(self):
        return load(self.dir / "state.json")

    def update(self, **changes):
        state = self.state
        state.update(changes)
        persist(self.dir / "state.json", state)

    def intent(self, phase, **details):
        state = self.state
        seq = state.get("seq", 0) + 1
        record = {
            "seq": seq,
            "phase": phase,
            "active": state["active"],
            "monotonic_ns": time.monotonic_ns(),
            "details": details,
        }
        # Journal first. An interrupted write may leave exactly one extra intent.
        entries = private_dir(self.dir / "entries")
        path = entries / f"{seq:06}.json"
        if path.exists():
            old = load(path)
            if (
                old["phase"] != phase
                or old["details"] != details
                or old["active"] != state["active"]
            ):
                seq += 1
                record["seq"] = seq
                path = entries / f"{seq:06}.json"
            else:
                record = old
        persist(path, record, immutable=True)
        self.update(phase=phase, seq=seq)

    def close(
        self,
        *,
        final_occupancy,
        normal_ready,
        outstanding,
        exported,
        measurement_ok,
        failures,
    ):
        if outstanding or not normal_ready or not exported:
            raise RuntimeError(
                "campaign cleanup incomplete: "
                + ", ".join(outstanding or ["readiness or export"])
            )
        manifest = self.manifest
        changed = final_occupancy != manifest["occupied"]
        terminal = self.dir / "terminal.json"
        if not terminal.exists():
            state = self.state
            passed = (
                measurement_ok
                and not changed
                and not failures
                and len(state["completed"]) == len(manifest["schedule"])
            )
            record = {
                "state": "closed_passed" if passed else "closed_failed",
                "campaign": self.id,
                "manifest_sha256": digest(self.dir / "manifest.json"),
                "schedule": manifest["schedule"],
                "failures": failures,
                "occupied_before": manifest["occupied"],
                "occupied_after": final_occupancy,
                "foreign_change": changed,
                "completed": state["completed"],
            }
            persist(terminal, record, immutable=True)
        result = load(terminal)
        if (
            result["campaign"] != self.id
            or result["manifest_sha256"] != digest(self.dir / "manifest.json")
            or result["schedule"] != manifest["schedule"]
        ):
            raise ValueError("wrong campaign terminal record")
        if self.pointer.exists():
            ptr = load(self.pointer)
            if ptr != {
                "campaign": self.id,
                "manifest_sha256": result["manifest_sha256"],
            }:
                raise ValueError("different active campaign")
            self.pointer.unlink()
            syncdir(self.root)
        return result
