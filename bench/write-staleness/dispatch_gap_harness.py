#!/usr/bin/python3
"""Stand-in for the dispatch-gap Stop case.

A runner built from this tree cannot be the subject of this case. Open refuses
a Docker backend that has a log policy when VolumeSlots is empty
(runner/internal/runner/engine.go:51, "strict log spool requires fixed quota
volumes"). Those slots are pre-provisioned ext4 images; creating another set
needs privileges this process does not have, and borrowing the deployment
pool's slots from a second journal would alias the live volume owners.
sandbox.TestBackend does not implement EnforcesStartIntent, so
allow_test_backend would not reproduce the probe either.

Stop's disposition is stopAndAdopt → reconcileLocked(ctx, o, true) at
engine.go:1103. The r6 probe
(~/Desktop/holdfast-data/review-scratch/PLAN-B5-6/gostop/go-test.txt,
TestReviewR6InspectThenStop) recorded two outcomes for a missing container:
intent 0 becomes cancelled with never_started and container_absent after
StopWorkspace, and Release then succeeds; intent 1 stays unknown, Stop returns
reconciliation_required, and Release is refused. This stand-in copies the
intent-0 outcome and leaves an intent other than 0 unknown.

The journal row is set the way runner/internal/runner/dispatch_gap_test.go
does: reserve a run_command (dispatch_started 0, docker_start_intent 0), then
UPDATE dispatch_started=1, docker_start_intent=0, cancel_requested=0.

bound_s is the BOUND_S literal passed to recover(). It is not a CLI option.
The only argument is a work directory, which must not be the deployment.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import signal
import sqlite3
import sys
import traceback
from pathlib import Path

BOUND_S = 0.35
REAL_DEPLOY = Path(os.environ.get("HOLDFAST_DATA_ROOT", Path.home() / "Desktop/holdfast-data")) / "runner-deploy"
REAL_MARKER = Path(os.environ.get("HOLDFAST_DATA_ROOT", Path.home() / "Desktop/holdfast-data")) / "eval/study-runner-active.json"

SCHEMA = """
CREATE TABLE workspaces (
 id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,run_id TEXT NOT NULL,source_id TEXT NOT NULL,profile_id TEXT NOT NULL,
 epoch INTEGER NOT NULL CHECK(epoch>0),revision INTEGER NOT NULL CHECK(revision>0),active_operation TEXT NOT NULL DEFAULT '',
 adopting INTEGER NOT NULL DEFAULT 0,released INTEGER NOT NULL DEFAULT 0,baseline_hash TEXT NOT NULL,
 stopped INTEGER NOT NULL DEFAULT 0,
 UNIQUE(tenant_id,run_id,id));
CREATE TABLE operations (
 id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id),tenant_id TEXT NOT NULL,run_id TEXT NOT NULL,
 request_json TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN('prepared','running','succeeded','failed','cancelled','unknown')),
 job_id TEXT NOT NULL,before_hash TEXT NOT NULL,expected_after_hash TEXT NOT NULL DEFAULT '',after_hash TEXT NOT NULL DEFAULT '',
 after_revision INTEGER NOT NULL DEFAULT 0,result_json TEXT NOT NULL DEFAULT '{}',receipt_json TEXT NOT NULL DEFAULT '{}',
 error TEXT NOT NULL DEFAULT '',cancel_requested INTEGER NOT NULL DEFAULT 0,
 dispatch_started INTEGER NOT NULL DEFAULT 0,docker_start_intent INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(tenant_id,run_id,workspace_id) REFERENCES workspaces(tenant_id,run_id,id));
CREATE TABLE volume_slots(id TEXT PRIMARY KEY,spec_json TEXT NOT NULL);
CREATE TABLE volume_leases(
 workspace_id TEXT PRIMARY KEY,slot_id TEXT NOT NULL REFERENCES volume_slots(id),tenant_id TEXT NOT NULL,run_id TEXT NOT NULL,
 source_id TEXT NOT NULL,profile_id TEXT NOT NULL,released INTEGER NOT NULL DEFAULT 0,
 epoch INTEGER NOT NULL DEFAULT 0,source_hash TEXT NOT NULL DEFAULT '');
"""

LISTENER = """#!/usr/bin/python3
import json, os, signal, socket, sys
signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
if "-config" not in sys.argv:
    sys.stderr.write("missing -config\\n")
    sys.exit(2)
config = sys.argv[sys.argv.index("-config") + 1]
doc = json.loads(open(config, encoding="utf-8").read())
path = doc["server"]["unix_socket"]
if os.path.exists(path):
    os.unlink(path)
srv = socket.socket(socket.AF_UNIX)
srv.bind(path)
os.chmod(path, 0o600)
srv.listen(16)
while True:
    try:
        conn, _ = srv.accept()
    except InterruptedError:
        continue
    conn.close()
"""

RUNNER_SH = """#!/bin/sh
LOG=$STUDY_TEST_LOG
STATE=$STUDY_TEST_STATE
mkdir -p "$STATE"
{
  printf 'cmd:%s\\n' "$1"
  printf 'args:%s\\n' "$*"
} >> "$LOG"
cmd=$1
case "$cmd" in
  status)
    if [ -f "$STATE/running" ]; then
      printf '%s\\n' "holdfast runner: running"
      exit 0
    fi
    printf '%s\\n' "holdfast runner: stopped" >&2
    exit 1
    ;;
  stop)
    rm -f "$STATE/running"
    exit 0
    ;;
  start)
    : > "$STATE/running"
    exit 0
    ;;
esac
printf '%s\\n' "unknown runner.sh command" >&2
exit 2
"""


def _study_runner():
    path = Path(__file__).resolve().parent / "study_runner.py"
    name = "holdfast_study_runner_gap"
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    # dataclasses consult sys.modules while the class body runs.
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(name, None)
        raise
    return module


def _forbid(path):
    resolved = Path(path).resolve()
    deploy = REAL_DEPLOY.resolve()
    if resolved == deploy or deploy in resolved.parents:
        raise RuntimeError(f"refusing deployment path {resolved}")
    if resolved == REAL_MARKER.resolve():
        raise RuntimeError(f"refusing the real study marker {resolved}")


def _unused_pid():
    pid = 1_000_000_000
    while True:
        if Path(f"/proc/{pid}").exists():
            pid += 1
            continue
        try:
            os.killpg(pid, 0)
        except ProcessLookupError:
            return pid
        except PermissionError:
            pid += 1
            continue
        pid += 1


def _close_inherited_flocks(study):
    """Drop flock fds inherited from a parent wrapper.

    Closing this process's duplicate does not release the parent's lock.
    recover() would otherwise refuse a temporary lock on the same filesystem.
    """
    pool = study._load_pool_lock()
    for name in list(os.listdir("/proc/self/fd")):
        if not name.isdecimal():
            continue
        fd = int(name)
        if fd < 3:
            continue
        try:
            locked = pool.has_flock(fd)
        except OSError:
            continue
        if locked:
            try:
                os.close(fd)
            except OSError:
                pass


class _GapRpc:
    """Inspect stays unknown until Stop, which cancels only intent 0.

    An intent other than 0 is left unknown: the r6 probe's intent-1 row stayed
    unknown and Stop returned reconciliation_required, so Release was refused.
    """

    def __init__(self, db_path):
        self.db_path = db_path
        self.events = []
        self.stopped = False

    def _connect(self):
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _row(self, conn):
        return conn.execute(
            "SELECT id, status, dispatch_started, docker_start_intent, result_json "
            "FROM operations WHERE id='gap-op'"
        ).fetchone()

    def inspect(self, workspace, operation_ids):
        del workspace
        self.events.append("inspect")
        conn = self._connect()
        try:
            row = self._row(conn)
            if not self.stopped:
                conn.execute("UPDATE operations SET status='unknown' WHERE id='gap-op' AND status='prepared'")
                conn.commit()
                status = "unknown"
            else:
                status = str(row["status"])
        finally:
            conn.close()
        return [{"operation_id": operation_id, "status": status} for operation_id in operation_ids]

    def stop(self, workspace):
        self.events.append("stop")
        conn = self._connect()
        try:
            row = self._row(conn)
            # intent 1 (or a row that was never dispatched) is not cancelled.
            if int(row["dispatch_started"]) != 1 or int(row["docker_start_intent"]) != 0:
                return {"status": "unknown", "reconciliation_required": True}
            conn.execute(
                "UPDATE operations SET status='cancelled', result_json=? WHERE id=?",
                ('{"never_started":true,"container_absent":true}', row["id"]),
            )
            conn.execute(
                "UPDATE workspaces SET active_operation='' WHERE id=?",
                (workspace["workspace_id"],),
            )
            conn.commit()
            self.stopped = True
        finally:
            conn.close()
        return {"status": "cancelled"}

    def release(self, workspace):
        self.events.append("release")
        conn = self._connect()
        try:
            conn.execute(
                "UPDATE volume_leases SET released=1 WHERE workspace_id=?",
                (workspace["workspace_id"],),
            )
            conn.execute(
                "UPDATE workspaces SET released=1, active_operation='' WHERE id=?",
                (workspace["workspace_id"],),
            )
            conn.commit()
        finally:
            conn.close()
        return {"ok": True}


def _execute(study, work):
    work.mkdir(parents=True, exist_ok=True)
    os.chmod(work, 0o700)
    _forbid(work)
    deploy = work / "deploy"
    raw = work / "raw"
    state = work / "sh-state"
    (deploy / "bin").mkdir(parents=True)
    (deploy / "var" / "local").mkdir(parents=True)
    raw.mkdir()
    state.mkdir()
    db_path = deploy / "var" / "local" / "runner.db"
    config_path = deploy / "var" / "local" / "runner.json"
    binary = deploy / "bin" / "holdfast-runner"
    binary.write_bytes(b"deployed-runner-bytes-v1\n")
    binary.chmod(0o755)
    lock_path = deploy / "pool.lock"
    lock_path.write_bytes(b"")
    marker_path = work / "marker.json"
    socket_path = work / "runner.sock"
    listener = work / "listener.py"
    listener.write_text(LISTENER, encoding="utf-8")
    listener.chmod(0o755)
    runner_sh = work / "runner.sh"
    runner_sh.write_text(RUNNER_SH, encoding="utf-8")
    runner_sh.chmod(0o755)
    for path in (work, deploy, db_path, config_path, binary, lock_path, marker_path, socket_path, raw):
        _forbid(path)
    config_path.write_text(json.dumps({
        "server": {"unix_socket": str(socket_path)},
        "journal_path": str(db_path),
        "nested": {"keep": True},
    }, indent=2) + "\n", encoding="utf-8")
    conn = sqlite3.connect(db_path)
    try:
        conn.executescript(SCHEMA)
        conn.execute("PRAGMA foreign_keys=ON")
        for slot, workspace, active, epoch in (
            ("slot-001", "baseline-ws", "", 1),
            ("slot-002", "gap-ws", "gap-op", 4),
        ):
            conn.execute("INSERT INTO volume_slots(id, spec_json) VALUES(?, '{}')", (slot,))
            conn.execute(
                "INSERT INTO workspaces(id, tenant_id, run_id, source_id, profile_id, epoch, revision, "
                "active_operation, baseline_hash, released) VALUES(?,?,?,?,?,?,?,?,?,0)",
                (workspace, "tenant-a", "run-a", "src", "prof", epoch, 1, active, "baseline"),
            )
            conn.execute(
                "INSERT INTO volume_leases(workspace_id, slot_id, tenant_id, run_id, source_id, profile_id, "
                "released, epoch, source_hash) VALUES(?,?,?,?,?,?,0,?,?)",
                (workspace, slot, "tenant-a", "run-a", "src", "prof", epoch, "baseline"),
            )
        request = json.dumps({
            "operation_id": "gap-op",
            "kind": "run_command",
            "args": {"command": ["fixture"]},
        })
        conn.execute(
            "INSERT INTO operations(id, workspace_id, tenant_id, run_id, request_json, status, job_id, "
            "before_hash, dispatch_started, docker_start_intent, cancel_requested) "
            "VALUES('gap-op','gap-ws','tenant-a','run-a',?,'prepared','fixture-container','before',0,0,0)",
            (request,),
        )
        conn.execute(
            "UPDATE operations SET dispatch_started=1, docker_start_intent=0, cancel_requested=0 WHERE id='gap-op'"
        )
        conn.commit()
    finally:
        conn.close()
    study.append_jsonl(raw / "attempts.jsonl", {
        "event": "prepare",
        "trial_id": "window-admission/W0/ii",
        "workspace_id": "gap-ws",
        "tenant": "tenant-a",
        "run_id": "run-a",
        "invocation": "inv-gap",
        "ts": "2026-12-03T00:00:00Z",
    })
    saved = raw / "runner" / "saved-holdfast-runner"
    saved.parent.mkdir(parents=True, exist_ok=True)
    saved.write_bytes(binary.read_bytes())
    saved.chmod(0o750)
    pid = _unused_pid()
    paths = study.StudyPaths(
        deploy=deploy,
        runner_json=config_path,
        runner_db=db_path,
        deployed_binary=binary,
        pool_lock=lock_path,
        marker=marker_path,
        runner_sh=runner_sh,
        socket=socket_path,
        use_rootlesskit=False,
    )
    study.save_marker(marker_path, {
        "driver": {"pid": pid, "start_time": 1, "boot_id": "not-a-boot-id", "pgid": pid + 1},
        "study_runner_pid": None,
        "mode": None,
        "config_copy": None,
        "saved_binary": str(saved),
        "saved_binary_sha256": study.sha256_file(saved),
        "tree_binary": str(listener),
        "tree_binary_sha256": study.sha256_file(listener),
        "runner_json_sha256": study.sha256_file(config_path),
        "leases": [["slot-001", "baseline-ws"]],
        "raw_output": str(raw.resolve()),
        "started_at": "2026-12-03T00:00:00Z",
    })
    os.environ.pop("HOLDFAST_POOL_FD", None)
    os.environ["STUDY_TEST_LOG"] = str(work / "runner-sh.log")
    os.environ["STUDY_TEST_STATE"] = str(state)
    os.environ["STUDY_TEST_MARKER"] = str(marker_path)
    _close_inherited_flocks(study)
    rpc = _GapRpc(db_path)
    buf = io.StringIO()
    try:
        with contextlib.redirect_stdout(buf):
            code = study.recover(
                paths,
                bound_s=BOUND_S,
                rpc=rpc,
                readiness_s=5,
                stop_term_s=2,
                poll_s=0.05,
            )
    finally:
        peer = study.socket_peer(socket_path)
        if peer:
            try:
                os.kill(peer, signal.SIGKILL)
            except ProcessLookupError:
                pass
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        op = conn.execute(
            "SELECT status, dispatch_started, docker_start_intent, result_json FROM operations WHERE id='gap-op'"
        ).fetchone()
        gap = conn.execute(
            "SELECT released FROM volume_leases WHERE workspace_id='gap-ws'"
        ).fetchone()
        base = conn.execute(
            "SELECT released FROM volume_leases WHERE workspace_id='baseline-ws'"
        ).fetchone()
        workspace = conn.execute("SELECT released FROM workspaces WHERE id='gap-ws'").fetchone()
    finally:
        conn.close()
    result = json.loads(op["result_json"]) if op is not None else {}
    names = list(rpc.events)
    stop_at = names.index("stop") if "stop" in names else -1
    release_at = names.index("release") if "release" in names else -1
    order_ok = (
        stop_at > 0
        and release_at > stop_at
        and "inspect" in names[:stop_at]
        and "inspect" in names[stop_at + 1:release_at]
    )
    report = {
        "bound_s": BOUND_S,
        "recover_code": code,
        "recover_stdout": buf.getvalue(),
        "status": None if op is None else op["status"],
        "dispatch_started": None if op is None else int(op["dispatch_started"]),
        "docker_start_intent": None if op is None else int(op["docker_start_intent"]),
        "never_started": bool(result.get("never_started")),
        "container_absent": bool(result.get("container_absent")),
        "released": bool(gap and gap["released"] and workspace and workspace["released"]),
        "baseline_held": bool(base and base["released"] == 0),
        "marker_gone": not marker_path.exists(),
        "events": names,
        "order_ok": order_ok,
    }
    report["ok"] = bool(
        code == 0
        and report["status"] == "cancelled"
        and report["never_started"]
        and report["container_absent"]
        and report["dispatch_started"] == 1
        and report["docker_start_intent"] == 0
        and report["released"]
        and report["baseline_held"]
        and report["marker_gone"]
        and order_ok
    )
    return report


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) != 1:
        sys.stderr.write("usage: dispatch_gap_harness.py <work-dir>\n")
        return 2
    study = _study_runner()
    try:
        report = _execute(study, Path(argv[0]))
    except Exception:
        traceback.print_exc()
        return 1
    sys.stdout.write(json.dumps(report, sort_keys=True) + "\n")
    return 0 if report.get("ok") else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:
        sys.exit(0)
