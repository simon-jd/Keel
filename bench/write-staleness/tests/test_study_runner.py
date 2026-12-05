"""Study-runner protocol: liveness, crash recovery, and the stop/start/restore cycle.

Every path points at a temporary directory. Nothing here touches the deployment
pool lock, marker, runner.db, or shared runner.
"""
import contextlib
import fcntl
import io
import json
import os
import shutil
import signal
import socket
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import unittest
from pathlib import Path

from study_runner import (
    INSPECT_BOUND_S,
    NodeSettleRpc,
    ProtocolError,
    RestoreCheckError,
    StudyPaths,
    StudySession,
    _load_pool_lock,
    driver_identity,
    identity_alive,
    recover,
    ro_connect,
    write_unconditional_config,
    run_in_group,
    runner_command,
    sha256_file,
)


def close_inherited_flocks():
    """Close flock descriptors inherited from a parent `flock` wrapper.

    util-linux flock leaves that descriptor open in the child. pool_lock.acquire
    refuses any other flock on the lock's filesystem (phase-b5.md §4.1). Closing
    this process's duplicate does not release the parent's lock. Descriptors the
    tests open later are left alone.
    """
    pool = _load_pool_lock()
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


def setUpModule():
    close_inherited_flocks()

PY = "/usr/bin/python3"
SCRIPT = Path(__file__).resolve().parents[1] / "study_runner.py"
PYTHON_BIN = Path("/usr/bin/python3").resolve()

# Columns read from runner/internal/runner/journal.go: workspaces, operations,
# volume_leases, plus the version-4 operation and lease columns the recovery
# queries (dispatch_started, docker_start_intent, lease epoch).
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
 dispatch_started INTEGER NOT NULL DEFAULT 1,docker_start_intent INTEGER NOT NULL DEFAULT 1,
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
  printf 'pool_fd:%s\\n' "${HOLDFAST_POOL_FD-unset}"
} >> "$LOG"
if [ -n "${HOLDFAST_POOL_FD:-}" ] && [ -e "/proc/self/fd/${HOLDFAST_POOL_FD}" ]; then
  printf 'pool_target:' >> "$LOG"
  readlink "/proc/self/fd/${HOLDFAST_POOL_FD}" >> "$LOG"
else
  printf 'pool_target:\\n' >> "$LOG"
fi
cmd=$1
if [ "$cmd" = "stop" ] || [ "$cmd" = "start" ]; then
  if [ -n "${STUDY_TEST_MARKER:-}" ] && [ ! -f "$STUDY_TEST_MARKER" ]; then
    printf 'marker-missing\\n' >> "$LOG"
    exit 9
  fi
fi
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


def _peer(path):
    if not Path(path).exists():
        return None
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(1)
        try:
            client.connect(str(path))
        except OSError:
            return None
        return struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0]


def _environ(pid):
    raw = Path(f"/proc/{pid}/environ").read_bytes()
    out = {}
    for item in raw.split(b"\0"):
        if b"=" not in item:
            continue
        key, value = item.split(b"=", 1)
        out[key.decode()] = value.decode()
    return out


def _proc_state(pid):
    text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    return text.rsplit(") ", 1)[1].split()[0]


class World:
    """Temporary deployment, journal, marker, and runner.sh stand-in."""

    def __init__(self):
        self.root = Path(tempfile.mkdtemp(prefix="hf-b52d-study-"))
        self.deploy = self.root / "deploy"
        self.raw = self.root / "raw"
        self.raw.mkdir()
        (self.deploy / "bin").mkdir(parents=True)
        (self.deploy / "var" / "local").mkdir(parents=True)
        self.log_path = self.root / "runner-sh.log"
        self.state = self.root / "sh-state"
        self.state.mkdir()
        self.runner_sh = self.root / "runner.sh"
        self.runner_sh.write_text(RUNNER_SH, encoding="utf-8")
        self.runner_sh.chmod(0o755)
        self.listener = self.root / "listener.py"
        self.listener.write_text(LISTENER, encoding="utf-8")
        self.listener.chmod(0o755)
        self.socket_path = self.root / "runner.sock"
        self.db_path = self.deploy / "var" / "local" / "runner.db"
        self.config_path = self.deploy / "var" / "local" / "runner.json"
        self.binary = self.deploy / "bin" / "holdfast-runner"
        self.binary.write_bytes(b"deployed-runner-bytes-v1\n")
        self.binary.chmod(0o755)
        self.lock_path = self.deploy / "pool.lock"
        self.lock_path.write_bytes(b"")
        self.marker_path = self.root / "study-runner-active.json"
        config = {
            "server": {"unix_socket": str(self.socket_path)},
            "signing_key_file": str(self.root / "signing.key"),
            "journal_path": str(self.db_path),
            "nested": {"keep": True},
        }
        self.config_path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
        (self.root / "signing.key").write_bytes(b"k" * 32)
        self._config_bytes = self.config_path.read_bytes()
        self._config_mtime = self.config_path.stat().st_mtime_ns
        self._init_db()
        self.add_workspace("slot-001", "baseline-ws", epoch=1)
        self.paths = StudyPaths(
            deploy=self.deploy,
            runner_json=self.config_path,
            runner_db=self.db_path,
            deployed_binary=self.binary,
            pool_lock=self.lock_path,
            marker=self.marker_path,
            runner_sh=self.runner_sh,
            socket=self.socket_path,
            proc_root=Path("/proc"),
            boot_id_file=Path("/proc/sys/kernel/random/boot_id"),
            use_rootlesskit=False,
        )
        forbidden = (
            str(self.deploy),
            str(self.marker_path),
            str(self.lock_path),
            str(self.db_path),
        )
        for path in forbidden:
            if path.startswith(str(Path.home() / "Desktop/holdfast-data/runner-deploy")):
                raise AssertionError(path)
            if path.endswith("study-runner-active.json") and "holdfast-data/eval" in path:
                raise AssertionError(path)
        self._env_before = {
            "STUDY_TEST_LOG": os.environ.get("STUDY_TEST_LOG"),
            "STUDY_TEST_STATE": os.environ.get("STUDY_TEST_STATE"),
            "STUDY_TEST_MARKER": os.environ.get("STUDY_TEST_MARKER"),
            "HOLDFAST_POOL_FD": os.environ.get("HOLDFAST_POOL_FD"),
        }
        os.environ["STUDY_TEST_LOG"] = str(self.log_path)
        os.environ["STUDY_TEST_STATE"] = str(self.state)
        os.environ["STUDY_TEST_MARKER"] = str(self.marker_path)
        os.environ.pop("HOLDFAST_POOL_FD", None)
        self.children = []
        # Popen objects must stay referenced until wait(), or Python warns
        # "subprocess is still running" when the only handle was the local
        # in serve_shared / serve_foreign.
        self.procs = []

    def close(self):
        for proc in list(self.procs):
            if proc.poll() is None:
                try:
                    proc.kill()
                except OSError:
                    pass
            try:
                proc.wait(timeout=5)
            except (subprocess.TimeoutExpired, OSError):
                pass
        self.procs = []
        for pid in list(self.children):
            self.kill(pid)
        # The study listener is start_new_session and is not in procs or children.
        peer = _peer(self.socket_path)
        if peer:
            self.kill(peer)
        for key, value in self._env_before.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        shutil.rmtree(self.root, ignore_errors=True)

    def kill(self, pid):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            os.waitpid(pid, 0)
        except ChildProcessError:
            pass

    def track(self, pid):
        self.children.append(pid)
        return pid

    def connect(self):
        conn = sqlite3.connect(self.db_path)
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _init_db(self):
        conn = sqlite3.connect(self.db_path)
        try:
            conn.executescript(SCHEMA)
            conn.commit()
        finally:
            conn.close()

    def add_workspace(self, slot, workspace, *, epoch=1, tenant="tenant-a", run_id="run-a",
                      released=0, active="", status=None, operation_id=None,
                      dispatch_started=1, docker_start_intent=0):
        conn = self.connect()
        try:
            conn.execute("INSERT OR IGNORE INTO volume_slots(id, spec_json) VALUES(?, '{}')", (slot,))
            conn.execute(
                "INSERT INTO workspaces(id, tenant_id, run_id, source_id, profile_id, epoch, revision, "
                "active_operation, baseline_hash, released) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (workspace, tenant, run_id, "src", "prof", epoch, 1, active, "baseline", released),
            )
            conn.execute(
                "INSERT INTO volume_leases(workspace_id, slot_id, tenant_id, run_id, source_id, profile_id, "
                "released, epoch, source_hash) VALUES(?,?,?,?,?,?,?,?,?)",
                (workspace, slot, tenant, run_id, "src", "prof", released, epoch, "baseline"),
            )
            if operation_id is not None:
                conn.execute(
                    "INSERT INTO operations(id, workspace_id, tenant_id, run_id, request_json, status, job_id, "
                    "before_hash, dispatch_started, docker_start_intent) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (operation_id, workspace, tenant, run_id, "{}", status or "unknown", "job-" + operation_id,
                     "before", dispatch_started, docker_start_intent),
                )
            conn.commit()
        finally:
            conn.close()

    def set_operation_status(self, operation_id, status):
        conn = self.connect()
        try:
            conn.execute("UPDATE operations SET status=? WHERE id=?", (status, operation_id))
            conn.commit()
        finally:
            conn.close()

    def release_lease(self, workspace):
        conn = self.connect()
        try:
            conn.execute("UPDATE volume_leases SET released=1 WHERE workspace_id=?", (workspace,))
            conn.execute("UPDATE workspaces SET released=1, active_operation='' WHERE id=?", (workspace,))
            conn.commit()
        finally:
            conn.close()

    def prepare(self, workspace, *, tenant="tenant-a", run_id="run-a", trial_id="window-admission/W0/ii",
                invocation="inv-1"):
        path = self.raw / "attempts.jsonl"
        record = {
            "event": "prepare",
            "trial_id": trial_id,
            "workspace_id": workspace,
            "tenant": tenant,
            "run_id": run_id,
            "invocation": invocation,
            "ts": "2026-12-03T00:00:00Z",
        }
        with path.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(record, sort_keys=True) + "\n")
        return record

    def dead_driver(self):
        pid = _unused_pid()
        return {"pid": pid, "start_time": 1, "boot_id": "not-a-boot-id", "pgid": pid}

    def base_marker(self, driver, **overrides):
        saved = self.raw / "runner" / "saved-holdfast-runner"
        saved.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(self.binary, saved)
        marker = {
            "driver": driver,
            "study_runner_pid": None,
            "mode": None,
            "config_copy": None,
            "saved_binary": str(saved),
            "saved_binary_sha256": sha256_file(saved),
            "tree_binary": str(self.listener),
            "tree_binary_sha256": sha256_file(self.listener),
            "runner_json_sha256": sha256_file(self.config_path),
            "leases": [["slot-001", "baseline-ws"]],
            "raw_output": str(self.raw),
            "started_at": "2026-12-03T00:00:00Z",
        }
        marker.update(overrides)
        return marker

    def write_marker(self, marker):
        raw = (json.dumps(marker, sort_keys=True) + "\n").encode()
        self.marker_path.write_bytes(raw)
        return raw

    def commands(self):
        if not self.log_path.exists():
            return []
        return [line[4:] for line in self.log_path.read_text(encoding="utf-8").splitlines() if line.startswith("cmd:")]

    def log_text(self):
        if not self.log_path.exists():
            return ""
        return self.log_path.read_text(encoding="utf-8")

    def assert_config_untouched(self, test):
        test.assertEqual(self.config_path.read_bytes(), self._config_bytes)
        test.assertEqual(self.config_path.stat().st_mtime_ns, self._config_mtime)

    def serve_shared(self):
        """Exec a copy of the Python ELF as the deployed binary and listen on the socket."""
        shutil.copyfile(PYTHON_BIN, self.binary)
        self.binary.chmod(0o755)
        proc = subprocess.Popen(
            [str(self.binary), str(self.listener), "-config", str(self.config_path)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
        self.procs.append(proc)
        self.track(proc.pid)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if _peer(self.socket_path) == proc.pid:
                return proc.pid
            if proc.poll() is not None:
                raise AssertionError("shared stand-in exited")
            time.sleep(0.02)
        raise AssertionError("shared stand-in did not serve the socket")

    def serve_foreign(self):
        proc = subprocess.Popen(
            [PY, str(self.listener), "-config", str(self.config_path)],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
        self.procs.append(proc)
        self.track(proc.pid)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if _peer(self.socket_path) == proc.pid:
                return proc.pid
            time.sleep(0.02)
        raise AssertionError("foreign stand-in did not serve the socket")


class _Case(unittest.TestCase):
    def setUp(self):
        os.environ.pop("HOLDFAST_POOL_FD", None)
        self.world = World()

    def tearDown(self):
        self.world.close()

    def recover(self, **kwargs):
        kwargs.setdefault("readiness_s", 5)
        kwargs.setdefault("stop_term_s", 2)
        buf = io.StringIO()
        started = time.monotonic()
        with contextlib.redirect_stdout(buf):
            code = recover(self.world.paths, **kwargs)
        return code, buf.getvalue(), time.monotonic() - started


class IdentityTests(_Case):
    def test_live_identity_exits_without_changes(self):
        self.world.add_workspace(
            "slot-009", "refused-ws", operation_id="op-refused", status="unknown",
            dispatch_started=1, docker_start_intent=0,
        )
        marker = self.world.base_marker(driver_identity(os.getpid()))
        marker["refused"] = [{
            "workspace_id": "refused-ws",
            "operation_id": "op-refused",
            "status": "unknown",
            "dispatch_started": 1,
            "docker_start_intent": 0,
            "refused_at": "2026-12-03T00:00:00Z",
        }]
        before = self.world.write_marker(marker)
        db_before = self.world.db_path.read_bytes()
        code, out, elapsed = self.recover(bound_s=30)
        self.assertEqual(code, 0)
        self.assertIn(f"study in progress (driver {os.getpid()} alive)", out)
        self.assertLess(elapsed, 5)
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(self.world.db_path.read_bytes(), db_before)
        self.assertEqual(self.world.commands(), [])
        self.assertIsNone(_peer(self.world.socket_path))
        self.world.assert_config_untouched(self)

    def test_live_driver_does_not_acquire_pool_lock(self):
        pool = _load_pool_lock()
        calls = []
        original = pool.acquire

        def wrapped(*args, **kwargs):
            calls.append(args)
            return original(*args, **kwargs)

        pool.acquire = wrapped
        try:
            self.world.write_marker(self.world.base_marker(driver_identity(os.getpid())))
            code, out, _elapsed = self.recover(bound_s=30)
        finally:
            pool.acquire = original
        self.assertEqual(code, 0)
        self.assertIn("study in progress", out)
        self.assertEqual(calls, [])

    def test_non_utf8_comm_is_still_alive(self):
        pid = os.fork()
        if pid == 0:
            try:
                fd = os.open("/proc/self/comm", os.O_WRONLY)
                os.write(fd, b"\xff\xfe")
                os.close(fd)
                time.sleep(30)
            finally:
                os._exit(0)
        self.addCleanup(self.world.kill, pid)
        ident = driver_identity(pid)
        self.assertEqual(ident["pid"], pid)
        self.assertTrue(identity_alive(ident))

    def test_other_start_time_boot_id_and_zombie_are_dead(self):
        live = driver_identity(os.getpid())
        reused = dict(live)
        reused["start_time"] = live["start_time"] + 1
        self.assertFalse(identity_alive(reused))
        other_boot = dict(live)
        other_boot["boot_id"] = live["boot_id"] + "-other"
        self.assertFalse(identity_alive(other_boot))

        child = os.fork()
        if child == 0:
            os._exit(0)
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline and _proc_state(child) != "Z":
                time.sleep(0.01)
            self.assertEqual(_proc_state(child), "Z")
            zombie = driver_identity(child)
            self.assertEqual(zombie["pid"], child)
            # This zombie is not a group leader (pgid is the test's group), so
            # the group rule does not apply. The parent is still in that group.
            self.assertNotEqual(zombie["pgid"], zombie["pid"])
            self.assertFalse(identity_alive(zombie))
            # A zombie must not count as a live driver even though its process
            # group still exists (the parent, this test, is in it).
            holder, stop = _hold_lock(self.world.lock_path)
            try:
                before = self.world.write_marker(self.world.base_marker(zombie))
                code, out, elapsed = self.recover(bound_s=30)
                self.assertEqual(code, 0)
                self.assertIn("pool in use", out)
                self.assertNotIn("study in progress", out)
                self.assertLess(elapsed, 5)
                self.assertEqual(self.world.marker_path.read_bytes(), before)
                self.assertEqual(self.world.commands(), [])
            finally:
                _release_holder(holder, stop)
        finally:
            os.waitpid(child, 0)

        # The same fall-through for a reused start time: liveness is false, so
        # a foreign lock holder is reported instead of "study in progress".
        holder, stop = _hold_lock(self.world.lock_path)
        try:
            before = self.world.write_marker(self.world.base_marker(reused))
            code, out, elapsed = self.recover(bound_s=30)
            self.assertEqual(code, 0)
            self.assertIn("pool in use", out)
            self.assertNotIn("study in progress", out)
            self.assertLess(elapsed, 5)
            self.assertEqual(self.world.marker_path.read_bytes(), before)
        finally:
            _release_holder(holder, stop)

    def test_dead_pid_with_a_live_group_member_is_alive(self):
        ident, member = _spawn_survivor_group()
        self.world.track(member)
        try:
            self.assertEqual(ident["pgid"], ident["pid"])
            self.assertFalse(Path(f"/proc/{ident['pid']}").exists())
            self.assertTrue(identity_alive(ident))
            before = self.world.write_marker(self.world.base_marker(ident))
            code, out, elapsed = self.recover(bound_s=30)
            self.assertEqual(code, 0)
            self.assertIn(f"study in progress (driver {ident['pid']} alive)", out)
            self.assertLess(elapsed, 5)
            self.assertEqual(self.world.marker_path.read_bytes(), before)
            self.assertEqual(self.world.commands(), [])
            self.assertIsNone(_peer(self.world.socket_path))
        finally:
            try:
                os.killpg(ident["pgid"], signal.SIGKILL)
            except ProcessLookupError:
                pass

    def test_boot_id_differs_with_a_live_group_member_is_dead(self):
        ident, member = _spawn_survivor_group()
        self.world.track(member)
        boot = self.world.root / "boot_id"
        boot.write_text("other-boot-id\n", encoding="utf-8")
        try:
            self.assertEqual(ident["pgid"], ident["pid"])
            self.assertFalse(Path(f"/proc/{ident['pid']}").exists())
            self.assertTrue(Path(f"/proc/{member}").exists())
            self.assertNotIn(_proc_state(member), ("Z", "X"))
            # The member would keep the driver alive on this boot. A different
            # boot id is dead before the group is considered.
            self.assertTrue(identity_alive(ident))
            self.assertFalse(
                identity_alive(ident, boot_id_file=boot),
                "a different boot id must be dead even when a live group member exists",
            )
        finally:
            try:
                os.killpg(ident["pgid"], signal.SIGKILL)
            except ProcessLookupError:
                pass

    def test_zombie_leader_with_live_member_is_alive_and_alone_is_dead(self):
        ident, leader, member = _spawn_zombie_group_leader()
        try:
            self.assertEqual(ident["pgid"], ident["pid"])
            self.assertEqual(_proc_state(leader), "Z")
            self.assertEqual(os.getpgid(member), ident["pid"])
            self.assertNotIn(_proc_state(member), ("Z", "X"))
            member_tail = Path(f"/proc/{member}/stat").read_text(encoding="utf-8").rsplit(") ", 1)[1].split()
            self.assertGreaterEqual(int(member_tail[19]), ident["start_time"])
            self.assertTrue(identity_alive(ident))
            before = self.world.write_marker(self.world.base_marker(ident))
            code, out, elapsed = self.recover(bound_s=30)
            self.assertEqual(code, 0)
            self.assertIn(f"study in progress (driver {ident['pid']} alive)", out)
            self.assertLess(elapsed, 5)
            self.assertEqual(self.world.marker_path.read_bytes(), before)
            self.assertEqual(self.world.commands(), [])

            os.kill(member, signal.SIGKILL)
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                if not Path(f"/proc/{member}").exists():
                    break
                if _proc_state(member) in ("Z", "X"):
                    break
                time.sleep(0.01)
            else:
                self.fail("group member did not die")
            self.assertFalse(identity_alive(ident))
        finally:
            try:
                os.kill(member, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                os.kill(leader, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                os.waitpid(leader, 0)
            except ChildProcessError:
                pass

    def test_gone_pid_outside_its_own_group_is_dead(self):
        # A driver that was not its own group leader must not stay "alive"
        # because the parent shell (this test) is still in that pgid.
        read_fd, write_fd = os.pipe()
        child = os.fork()
        if child == 0:
            os.close(read_fd)
            os.write(write_fd, b"x")
            os.close(write_fd)
            time.sleep(120)
            os._exit(0)
        os.close(write_fd)
        os.read(read_fd, 1)
        os.close(read_fd)
        try:
            ident = driver_identity(child)
            self.assertNotEqual(ident["pgid"], ident["pid"])
            self.assertEqual(os.getpgid(child), ident["pgid"])
            os.kill(child, signal.SIGKILL)
            os.waitpid(child, 0)
            self.assertFalse(Path(f"/proc/{ident['pid']}").exists())
            self.assertEqual(os.getpgrp(), ident["pgid"])
            # A second live member of this pgid, forked after the driver child.
            # Its start time is at least the driver's, so the start-time filter
            # would count it. Liveness is still false because pgid != pid.
            sleeper = os.fork()
            if sleeper == 0:
                time.sleep(120)
                os._exit(0)
            try:
                self.assertEqual(os.getpgid(sleeper), ident["pgid"])
                member_tail = Path(f"/proc/{sleeper}/stat").read_text(encoding="utf-8").rsplit(") ", 1)[1].split()
                self.assertGreaterEqual(int(member_tail[19]), ident["start_time"])
                self.assertNotIn(member_tail[0], ("Z", "X"))
                self.assertFalse(identity_alive(ident))
            finally:
                try:
                    os.kill(sleeper, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    os.waitpid(sleeper, 0)
                except ChildProcessError:
                    pass
        finally:
            try:
                os.kill(child, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                os.waitpid(child, 0)
            except ChildProcessError:
                pass

    def test_live_member_older_than_recorded_start_is_dead(self):
        # Leader is gone and a member of its group remains, so the driver is
        # alive. Moving the recorded start past that member's start (a reused
        # pgid) makes the same member too old to count.
        ident, member = _spawn_survivor_group()
        self.world.track(member)
        try:
            self.assertEqual(ident["pgid"], ident["pid"])
            self.assertFalse(Path(f"/proc/{ident['pid']}").exists())
            self.assertTrue(Path(f"/proc/{member}").exists())
            member_tail = Path(f"/proc/{member}/stat").read_text(encoding="utf-8").rsplit(") ", 1)[1].split()
            member_start = int(member_tail[19])
            self.assertGreaterEqual(member_start, ident["start_time"])
            self.assertNotIn(member_tail[0], ("Z", "X"))
            self.assertTrue(identity_alive(ident))
            moved = dict(ident)
            moved["start_time"] = member_start + 1
            self.assertFalse(identity_alive(moved))
        finally:
            try:
                os.killpg(ident["pgid"], signal.SIGKILL)
            except ProcessLookupError:
                pass


class RecoverTests(_Case):
    def test_lifecycle_selects_deployment_for_all_commands(self):
        from unittest.mock import patch
        import study_runner

        w = World()
        self.addCleanup(w.close)
        other = w.root / "other"
        other.mkdir()
        (other / "running").touch()
        w.runner_sh.write_text(RUNNER_SH.replace("STATE=$STUDY_TEST_STATE", 'STATE="$HOLDFAST_RUNNER_DEPLOY"'))
        w.write_marker(w.base_marker(w.dead_driver()))
        with patch.dict(os.environ, HOLDFAST_RUNNER_DEPLOY=str(other)), w.lock_path.open() as lock:
            self.assertFalse(study_runner.runner_status_running(w.paths))
            for cmd, expected in [("start", True), ("stop", False)]:
                result = study_runner.run_runner_sh(w.paths, [cmd], lock.fileno())
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((w.deploy / "running").exists(), expected)
                self.assertEqual(study_runner.runner_status_running(w.paths), expected)
                self.assertTrue((other / "running").is_file())

    def test_foreign_lock_holder_is_pool_in_use(self):
        self.world.add_workspace(
            "slot-009", "refused-ws", operation_id="op-refused", status="unknown",
        )
        marker = self.world.base_marker(self.world.dead_driver())
        marker["refused"] = [{
            "workspace_id": "refused-ws",
            "operation_id": "op-refused",
            "status": "unknown",
            "dispatch_started": 1,
            "docker_start_intent": 0,
            "refused_at": "2026-12-03T00:00:00Z",
        }]
        before = self.world.write_marker(marker)
        holder, stop = _hold_lock(self.world.lock_path)
        try:
            code, out, elapsed = self.recover(bound_s=30)
        finally:
            _release_holder(holder, stop)
        self.assertEqual(code, 0)
        self.assertIn("pool in use", out)
        self.assertNotIn("study in progress", out)
        self.assertLess(elapsed, 5)
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(self.world.commands(), [])
        self.world.assert_config_untouched(self)

    def test_foreign_flock_on_the_lock_filesystem_exits_2(self):
        # The CLI has no way to point recover at a temporary world, so a child
        # calls recover() after flocking a different file in that world. The
        # flock sits on the same filesystem as the temporary pool.lock.
        self.world.prepare("baseline-ws")
        marker = self.world.base_marker(self.world.dead_driver())
        before = self.world.write_marker(marker)
        mtime = self.world.marker_path.stat().st_mtime_ns
        db_before = self.world.db_path.read_bytes()
        attempts = self.world.raw / "attempts.jsonl"
        attempts_before = attempts.read_bytes()
        log_before = self.world.log_path.read_bytes() if self.world.log_path.exists() else None
        out_path = self.world.root / "recover-stdout.txt"
        pid = os.fork()
        if pid == 0:
            log = open(out_path, "w", encoding="utf-8")
            code = 1
            try:
                sys.stdout = log
                sys.stderr = log
                foreign = self.world.root / "foreign.lock"
                fd = os.open(foreign, os.O_RDWR | os.O_CREAT, 0o600)
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                code = recover(self.world.paths, bound_s=1, readiness_s=1, stop_term_s=1)
                if not isinstance(code, int):
                    code = 1
            except BaseException:
                traceback.print_exc(file=log)
                code = 1
            finally:
                log.flush()
                os._exit(code)
        _pid, status = os.waitpid(pid, 0)
        exit_code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else status
        out_text = out_path.read_text(encoding="utf-8") if out_path.exists() else ""
        self.assertEqual(exit_code, 2, out_text)
        self.assertIn(
            "cannot take pool.lock: inherited flock does not identify the configured pool lock",
            out_text,
        )
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(self.world.marker_path.stat().st_mtime_ns, mtime)
        self.assertEqual(self.world.db_path.read_bytes(), db_before)
        self.assertEqual(attempts.read_bytes(), attempts_before)
        if log_before is None:
            self.assertFalse(self.world.log_path.exists())
        else:
            self.assertEqual(self.world.log_path.read_bytes(), log_before)
        self.assertEqual(self.world.commands(), [])
        self.assertIsNone(_peer(self.world.socket_path))
        self.world.assert_config_untouched(self)

    def test_no_marker_running_and_down(self):
        self.assertFalse(self.world.marker_path.exists())
        (self.world.state / "running").write_text("1", encoding="utf-8")
        code, out, _elapsed = self.recover()
        self.assertEqual(code, 0)
        self.assertNotIn("shared runner down", out)
        self.assertEqual(self.world.commands(), ["status"])
        self.assertFalse(self.world.marker_path.exists())

        self.world.log_path.unlink()
        (self.world.state / "running").unlink()
        code, out, _elapsed = self.recover()
        self.assertEqual(code, 3)
        self.assertIn("shared runner down without a study marker", out)
        self.assertEqual(self.world.commands(), ["status"])
        self.assertFalse(self.world.marker_path.exists())
        self.world.assert_config_untouched(self)

    def test_open_workspace_without_prepare_refuses_before_serving(self):
        self.world.add_workspace("slot-002", "study-ws", epoch=3, active="op-1", operation_id="op-1")
        foreign = self.world.serve_foreign()
        before = self.world.write_marker(self.world.base_marker(self.world.dead_driver()))
        calls = []

        def explode(*_args, **_kwargs):
            calls.append("rpc")
            raise AssertionError("rpc")

        code, out, elapsed = self.recover(bound_s=30, rpc=_ExplodingRpc(explode))
        self.assertEqual(code, 5)
        self.assertLess(elapsed, 5)
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(calls, [])
        self.assertEqual(self.world.commands(), [])
        self.assertEqual(_peer(self.world.socket_path), foreign)
        self.assertIn("study-ws", out)
        self.world.assert_config_untouched(self)

    def test_case_ii_stops_only_after_the_bound_then_restores(self):
        self.world.add_workspace(
            "slot-002", "study-ws", epoch=4, active="op-1", operation_id="op-1",
            dispatch_started=1, docker_start_intent=0,
        )
        self.world.prepare("study-ws", trial_id="window-admission/W0/ii", invocation="inv-9")
        before_prepare = (self.world.raw / "attempts.jsonl").read_bytes()
        self.world.write_marker(self.world.base_marker(self.world.dead_driver()))
        bound = 0.45
        rpc = _NotingRpc(
            self.world.socket_path,
            unknown_until_stop=True,
            on_release=lambda: self.world.release_lease("study-ws"),
        )
        os.environ["HOLDFAST_PROC_TAG"] = "study-tag"
        os.environ["CODEX_TAKEOVER_SESSION"] = "sess-1"
        os.environ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] = "http://127.0.0.1:9"
        try:
            code, _out, _elapsed = self.recover(bound_s=bound, rpc=rpc, poll_s=0.05)
        finally:
            os.environ.pop("HOLDFAST_PROC_TAG", None)
            os.environ.pop("CODEX_TAKEOVER_SESSION", None)
            os.environ.pop("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", None)
        self.assertEqual(code, 0)
        self.assertFalse(self.world.marker_path.exists())
        kinds = [event[0] for event in rpc.events]
        self.assertIn("stop", kinds)
        self.assertIn("release", kinds)
        self.assertLess(kinds.index("stop"), kinds.index("release"))
        first = next(event[1] for event in rpc.events if event[0] == "inspect")
        stopped = next(event[1] for event in rpc.events if event[0] == "stop")
        self.assertGreaterEqual(stopped - first, bound - 0.1)
        self.assertEqual(sum(1 for event in rpc.events if event[0] == "stop"), 1)
        self.assertTrue(any(event[0] == "inspect" and event[1] < stopped and not event[2] for event in rpc.events))
        self.assertIsNotNone(rpc.peer)
        self.assertEqual(rpc.pgid, rpc.peer)
        self.assertNotEqual(rpc.pgid, os.getpgrp())
        self.assertFalse(Path(f"/proc/{rpc.peer}").exists())
        self.assertEqual(rpc.environ.get("HOLDFAST_PROC_TAG"), "study-tag")
        self.assertEqual(rpc.environ.get("CODEX_TAKEOVER_SESSION"), "sess-1")
        self.assertNotIn("HOLDFAST_POOL_FD", rpc.environ)
        self.assertNotIn("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", rpc.environ)
        self.assertNotIn(str(self.world.lock_path), " ".join(rpc.fds))
        released = json.loads((self.world.raw / "attempts.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        self.assertEqual(released["event"], "released")
        self.assertEqual(released["by"], "recover")
        self.assertEqual(released["trial_id"], "window-admission/W0/ii")
        self.assertEqual(released["workspace_id"], "study-ws")
        self.assertEqual(released["epoch"], 4)
        self.assertEqual(released["invocation"], "inv-9")
        self.assertTrue((self.world.raw / "attempts.jsonl").read_bytes().startswith(before_prepare))
        text = self.world.log_text()
        self.assertIn("cmd:start", text)
        self.assertIn("--restore-binary", text)
        self.assertIn("--sha256", text)
        self.assertIn(sha256_file(self.world.binary), text)
        self.assertNotIn("cmd:stop", text)
        self.assertRegex(text, r"pool_fd:\d+")
        self.assertIn(self.world.lock_path.name, text)
        self.assertNotIn("marker-missing", text)
        self.assertIsNone(_peer(self.world.socket_path))
        self.world.assert_config_untouched(self)

    def test_still_non_terminal_after_second_bound_rewrites_refused(self):
        self.world.add_workspace(
            "slot-002", "study-ws", epoch=2, active="op-a", operation_id="op-a",
            dispatch_started=1, docker_start_intent=0,
        )
        self.world.add_operation("study-ws", "op-b", dispatch_started=0, docker_start_intent=1)
        self.world.prepare("study-ws")
        self.world.write_marker(self.world.base_marker(self.world.dead_driver()))
        rpc = _NotingRpc(self.world.socket_path, unknown_until_stop=False)
        code, out, _elapsed = self.recover(bound_s=0.35, rpc=rpc, poll_s=0.05)
        self.assertEqual(code, 4)
        self.assertNotIn("cmd:start", self.world.log_text())
        self.assertEqual(self.world.commands(), [])
        self.assertNotIn("release", [event[0] for event in rpc.events])
        self.assertEqual(sum(1 for event in rpc.events if event[0] == "stop"), 1)
        self.assertIsNone(_peer(self.world.socket_path))
        self.assertFalse(Path(f"/proc/{rpc.peer}").exists())
        marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
        by_id = {item["operation_id"]: item for item in marker["refused"]}
        self.assertEqual(set(by_id), {"op-a", "op-b"})
        self.assertEqual(by_id["op-a"]["workspace_id"], "study-ws")
        self.assertEqual(by_id["op-a"]["status"], "unknown")
        self.assertEqual(by_id["op-a"]["dispatch_started"], 1)
        self.assertEqual(by_id["op-a"]["docker_start_intent"], 0)
        self.assertEqual(by_id["op-b"]["dispatch_started"], 0)
        self.assertEqual(by_id["op-b"]["docker_start_intent"], 1)
        self.assertRegex(by_id["op-a"]["refused_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$")
        self.assertEqual(marker["leases"], [["slot-001", "baseline-ws"]])
        self.assertIn("op-a", out)
        self.world.assert_config_untouched(self)

    def test_refused_marker_stays_while_any_operation_is_non_terminal(self):
        self.world.add_workspace(
            "slot-009", "refused-ws", operation_id="op-open", status="unknown",
            dispatch_started=1, docker_start_intent=0,
        )
        self.world.add_operation("refused-ws", "op-done", status="succeeded", dispatch_started=1, docker_start_intent=1)
        marker = self.world.base_marker(self.world.dead_driver())
        # The marker's own status text is stale (it says cancelled). Recovery must
        # read the journal, where op-open is still unknown.
        marker["refused"] = [
            {"workspace_id": "refused-ws", "operation_id": "op-done", "status": "succeeded",
             "dispatch_started": 1, "docker_start_intent": 1, "refused_at": "2026-12-03T00:00:00Z"},
            {"workspace_id": "refused-ws", "operation_id": "op-open", "status": "cancelled",
             "dispatch_started": 1, "docker_start_intent": 0, "refused_at": "2026-12-03T00:00:00Z"},
        ]
        before = self.world.write_marker(marker)
        code, out, elapsed = self.recover(bound_s=5)
        self.assertEqual(code, 4)
        self.assertLess(elapsed, 2)
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(self.world.commands(), [])
        self.assertIsNone(_peer(self.world.socket_path))
        self.assertIn("op-open", out)
        self.world.assert_config_untouched(self)

    def test_refused_marker_continues_when_status_source_says_terminal(self):
        # The journal still says unknown. The injected read-only source is what
        # lets recovery continue. The operations sit on the recorded baseline
        # workspace, so step 3 has nothing open and steps 4–7 still run.
        self.world.add_operation(
            "baseline-ws", "op-open", status="unknown", dispatch_started=1, docker_start_intent=0,
        )
        self.world.add_operation(
            "baseline-ws", "op-ok", status="unknown", dispatch_started=1, docker_start_intent=1,
        )
        marker = self.world.base_marker(self.world.dead_driver())
        marker["refused"] = [
            {"workspace_id": "baseline-ws", "operation_id": "op-open", "status": "unknown",
             "dispatch_started": 1, "docker_start_intent": 0, "refused_at": "2026-12-03T00:00:00Z"},
            {"workspace_id": "baseline-ws", "operation_id": "op-ok", "status": "unknown",
             "dispatch_started": 1, "docker_start_intent": 1, "refused_at": "2026-12-03T00:00:00Z"},
        ]
        self.world.write_marker(marker)
        seen = {}

        def source(operation_ids):
            seen["ids"] = list(operation_ids)
            return [
                {"operation_id": "op-open", "status": "cancelled"},
                {"operation_id": "op-ok", "status": "succeeded"},
            ]

        code, _out, _elapsed = self.recover(bound_s=0.2, status_source=source)
        self.assertEqual(sorted(seen["ids"]), ["op-ok", "op-open"])
        self.assertEqual(code, 0)
        self.assertFalse(self.world.marker_path.exists())
        self.assertIn("cmd:start", self.world.log_text())
        self.assertIn("--restore-binary", self.world.log_text())
        self.world.assert_config_untouched(self)

    def test_case_iii_releases_without_stop_or_restart(self):
        self.world.add_workspace(
            "slot-002", "study-ws", epoch=5, active="op-1", operation_id="op-1", status="unknown",
        )
        self.world.prepare("study-ws", trial_id="window-admission/W3/i", invocation="inv-3")
        shared = self.world.serve_shared()
        # Case (iii) is a shared runner that is already up. The stand-in reports
        # that only when its state file exists; step 7 asks runner.sh for it.
        (self.world.state / "running").write_text("1", encoding="utf-8")
        marker = self.world.base_marker(self.world.dead_driver())
        marker["saved_binary_sha256"] = sha256_file(self.world.binary)
        marker["runner_json_sha256"] = sha256_file(self.world.config_path)
        self.world.write_marker(marker)
        rpc = _ScriptedRpc(unknown_until_stop=False, become_terminal=True, on_release=lambda: self.world.release_lease("study-ws"))
        code, _out, _elapsed = self.recover(bound_s=2, rpc=rpc, poll_s=0.02)
        self.assertEqual(code, 0)
        self.assertFalse(self.world.marker_path.exists())
        self.assertNotIn("stop", [event[0] for event in rpc.events])
        self.assertIn("release", [event[0] for event in rpc.events])
        self.assertNotIn("cmd:start", self.world.log_text())
        self.assertNotIn("--restore-binary", self.world.log_text())
        self.assertEqual(_peer(self.world.socket_path), shared)
        released = json.loads((self.world.raw / "attempts.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        self.assertEqual(released["by"], "recover")
        self.assertEqual(released["epoch"], 5)
        self.world.assert_config_untouched(self)

    def test_case_iv_refuses(self):
        foreign = self.world.serve_foreign()
        before = self.world.write_marker(self.world.base_marker(self.world.dead_driver()))
        code, out, _elapsed = self.recover(bound_s=5)
        self.assertEqual(code, 6)
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(self.world.commands(), [])
        self.assertEqual(_peer(self.world.socket_path), foreign)
        self.assertIn("unexpected", out.lower())
        self.world.assert_config_untouched(self)

    def test_step7_lease_mismatch_keeps_the_marker(self):
        self.world.add_workspace("slot-002", "study-ws", epoch=2, active="")
        self.world.prepare("study-ws")
        shared = self.world.serve_shared()
        (self.world.state / "running").write_text("1", encoding="utf-8")
        marker = self.world.base_marker(self.world.dead_driver())
        marker["saved_binary_sha256"] = sha256_file(self.world.binary)
        self.world.write_marker(marker)
        rpc = _ScriptedRpc(unknown_until_stop=False, become_terminal=True)
        code, out, _elapsed = self.recover(bound_s=1, rpc=rpc)
        self.assertEqual(code, 7)
        self.assertTrue(self.world.marker_path.exists())
        self.assertNotIn("stop", [event[0] for event in rpc.events])
        self.assertIn("release", [event[0] for event in rpc.events])
        self.assertNotIn("--restore-binary", self.world.log_text())
        self.assertEqual(_peer(self.world.socket_path), shared)
        self.assertIn("lease", out.lower())
        self.world.assert_config_untouched(self)

    def test_case_ii_unlinks_an_unserved_socket_node(self):
        # The real runner refuses to bind a path that already exists
        # (runner/internal/runnerclient/transport.go:137-140) and never unlinks
        # it. SIGKILL leaves that node behind; runner.sh stop is what removes
        # it, and crash (b) does not call stop. This listener exits instead of
        # unlinking, so recovery can bind only if start_study_process removes
        # an unserved node first.
        strict = """#!/usr/bin/python3
import json, os, signal, socket, sys
signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
if "-config" not in sys.argv:
    sys.stderr.write("missing -config\\n")
    sys.exit(2)
config = sys.argv[sys.argv.index("-config") + 1]
doc = json.loads(open(config, encoding="utf-8").read())
path = doc["server"]["unix_socket"]
if os.path.exists(path):
    sys.stderr.write("unix socket already exists\\n")
    sys.exit(3)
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
        self.world.listener.write_text(strict, encoding="utf-8")
        self.world.socket_path.write_bytes(b"")
        self.world.write_marker(self.world.base_marker(self.world.dead_driver()))
        code, out, _elapsed = self.recover(bound_s=1)
        log = self.world.raw / "runner" / "study-runner.txt"
        detail = out
        if log.is_file():
            detail += "\n" + log.read_text(encoding="utf-8", errors="replace")
        self.assertEqual(code, 0, detail)
        self.assertFalse(self.world.marker_path.exists())
        self.assertIsNone(_peer(self.world.socket_path))
        self.assertIn("cmd:start", self.world.log_text())
        self.world.assert_config_untouched(self)


class StopFailureTests(_Case):
    """A Stop that returns reconciliation_required does not abort recover."""

    def _two_workspaces(self):
        self.world.add_workspace(
            "slot-002", "gap-ws", epoch=2, active="op-gap", operation_id="op-gap",
            dispatch_started=1, docker_start_intent=1, run_id="run-gap",
        )
        self.world.add_workspace(
            "slot-003", "other-ws", epoch=3, active="op-ok", operation_id="op-ok",
            dispatch_started=1, docker_start_intent=0, run_id="run-other",
        )
        self.world.prepare("gap-ws", run_id="run-gap", trial_id="window-admission/W0/i", invocation="inv-gap")
        self.world.prepare("other-ws", run_id="run-other", trial_id="window-admission/W0/ii", invocation="inv-other")

    def _assert_refused_only_the_gap(self, code, out, rpc):
        self.assertEqual(code, 4, out)
        self.assertIn("reconciliation_required", out)
        self.assertIn("stop failed gap-ws", out)
        stops = [event[1] for event in rpc.events if event[0] == "stop"]
        self.assertEqual(stops, ["gap-ws", "other-ws"])
        last_other = max(
            index for index, event in enumerate(rpc.events)
            if event[0] == "inspect" and event[1] == "other-ws"
        )
        stop_other = next(
            index for index, event in enumerate(rpc.events)
            if event[0] == "stop" and event[1] == "other-ws"
        )
        self.assertGreater(last_other, stop_other)
        marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
        refused = {item["operation_id"]: item for item in marker["refused"]}
        self.assertEqual(set(refused), {"op-gap"})
        self.assertEqual(refused["op-gap"]["workspace_id"], "gap-ws")
        self.assertEqual(refused["op-gap"]["docker_start_intent"], 1)
        self.assertEqual(refused["op-gap"]["dispatch_started"], 1)
        self.assertNotIn("cmd:start", self.world.log_text())
        self.assertIsNone(_peer(self.world.socket_path))

    def test_case_ii_stop_error_refuses_and_stops_the_started_runner(self):
        self._two_workspaces()
        self.world.write_marker(self.world.base_marker(self.world.dead_driver()))
        rpc = _StopFailsRpc("gap-ws", self.world.socket_path)
        code, out, _elapsed = self.recover(bound_s=0.25, rpc=rpc, poll_s=0.02)
        self._assert_refused_only_the_gap(code, out, rpc)
        self.assertIsNotNone(rpc.peer)
        self.assertFalse(Path(f"/proc/{rpc.peer}").exists())

    def test_case_i_stop_error_stops_the_adopted_runner(self):
        peer = self.world.serve_foreign()
        self._two_workspaces()
        marker = self.world.base_marker(self.world.dead_driver())
        marker["study_runner_pid"] = peer
        marker["mode"] = "plain"
        marker["config_copy"] = str(self.world.config_path)
        self.world.write_marker(marker)
        rpc = _StopFailsRpc("gap-ws", self.world.socket_path)
        code, out, _elapsed = self.recover(bound_s=0.25, rpc=rpc, poll_s=0.02)
        self._assert_refused_only_the_gap(code, out, rpc)
        self.assertEqual(rpc.peer, peer)
        self.assertFalse(Path(f"/proc/{peer}").exists())


class ReviewRecoveryTests(_Case):
    def _case_iii_marker(self):
        marker = self.world.base_marker(self.world.dead_driver())
        marker["saved_binary_sha256"] = sha256_file(self.world.binary)
        marker["runner_json_sha256"] = sha256_file(self.world.config_path)
        return marker

    def test_case_iii_does_not_stop_when_operations_stay_unknown(self):
        self.world.add_workspace(
            "slot-002", "study-ws", epoch=5, active="op-1", operation_id="op-1", status="unknown",
        )
        self.world.prepare("study-ws", trial_id="window-admission/W3/i", invocation="inv-3")
        shared = self.world.serve_shared()
        self.world.write_marker(self._case_iii_marker())
        rpc = _ScriptedRpc(unknown_until_stop=False, become_terminal=False)
        code, out, _elapsed = self.recover(bound_s=0.2, rpc=rpc, poll_s=0.02)
        self.assertEqual(code, 4, out)
        self.assertNotIn("stop", [event[0] for event in rpc.events])
        self.assertEqual(_peer(self.world.socket_path), shared)
        marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
        self.assertIn("refused", marker)

    def test_case_i_adopts_a_runner_with_the_recorded_config_path(self):
        peer = self.world.serve_foreign()
        self.world.add_workspace(
            "slot-002", "study-ws", epoch=4, active="op-1", operation_id="op-1", status="unknown",
        )
        self.world.prepare("study-ws")
        (self.world.state / "running").write_text("1", encoding="utf-8")
        marker = self.world.base_marker(self.world.dead_driver())
        marker["study_runner_pid"] = peer
        marker["mode"] = "plain"
        marker["config_copy"] = str(self.world.config_path)
        self.world.write_marker(marker)
        rpc = _ScriptedRpc(
            unknown_until_stop=False, become_terminal=True,
            on_release=lambda: self.world.release_lease("study-ws"),
        )
        code, out, _elapsed = self.recover(bound_s=1, rpc=rpc, poll_s=0.02)
        self.assertEqual(code, 0, out)
        self.assertFalse(self.world.marker_path.exists())
        self.assertNotIn("stop", [event[0] for event in rpc.events])
        self.assertIn("release", [event[0] for event in rpc.events])
        self.assertFalse(Path(f"/proc/{peer}").exists())
        self.assertIn("--restore-binary", self.world.log_text())

    def test_case_i_rejects_a_peer_whose_argv_lacks_the_config_path(self):
        peer = self.world.serve_foreign()
        marker = self.world.base_marker(self.world.dead_driver())
        marker["study_runner_pid"] = peer
        marker["config_copy"] = str(self.world.root / "not-the-config.json")
        before = self.world.write_marker(marker)
        code, out, _elapsed = self.recover(bound_s=1)
        self.assertEqual(code, 6, out)
        self.assertIn("unexpected", out.lower())
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(_peer(self.world.socket_path), peer)

    def test_case_iii_rejects_a_runner_json_sha_mismatch(self):
        shared = self.world.serve_shared()
        marker = self._case_iii_marker()
        marker["runner_json_sha256"] = "0" * 64
        before = self.world.write_marker(marker)
        code, out, _elapsed = self.recover(bound_s=1)
        self.assertEqual(code, 6, out)
        self.assertIn("unexpected", out.lower())
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertEqual(_peer(self.world.socket_path), shared)

    def test_case_ii_rejects_a_tree_binary_sha_mismatch(self):
        marker = self.world.base_marker(self.world.dead_driver())
        marker["tree_binary_sha256"] = "0" * 64
        before = self.world.write_marker(marker)
        code, out, _elapsed = self.recover(bound_s=1)
        self.assertEqual(code, 6, out)
        self.assertIn("tree binary", out)
        self.assertEqual(self.world.marker_path.read_bytes(), before)
        self.assertIsNone(_peer(self.world.socket_path))

    def test_release_uses_the_epoch_current_at_release(self):
        self.world.add_workspace(
            "slot-002", "study-ws", epoch=4, active="op-1", operation_id="op-1", status="unknown",
        )
        self.world.prepare("study-ws")
        self.world.serve_shared()
        (self.world.state / "running").write_text("1", encoding="utf-8")
        self.world.write_marker(self._case_iii_marker())

        class _BumpEpochRpc(_ScriptedRpc):
            def __init__(self, world):
                super().__init__(unknown_until_stop=False, become_terminal=True, on_release=lambda: world.release_lease("study-ws"))
                self.world = world
                self.bumped = False

            def inspect(self, workspace, operation_ids):
                if not self.bumped:
                    conn = self.world.connect()
                    try:
                        conn.execute("UPDATE workspaces SET epoch=9 WHERE id=?", (workspace["workspace_id"],))
                        conn.execute("UPDATE volume_leases SET epoch=9 WHERE workspace_id=?", (workspace["workspace_id"],))
                        conn.commit()
                    finally:
                        conn.close()
                    self.bumped = True
                return super().inspect(workspace, operation_ids)

        code, out, _elapsed = self.recover(bound_s=1, rpc=_BumpEpochRpc(self.world), poll_s=0.02)
        self.assertEqual(code, 0, out)
        released = json.loads((self.world.raw / "attempts.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        self.assertEqual(released["epoch"], 9)
        self.assertNotEqual(released["epoch"], 4)

    def test_ro_connect_refuses_writes_including_a_hash_in_the_path(self):
        conn = ro_connect(self.world.db_path)
        try:
            with self.assertRaises(sqlite3.OperationalError):
                conn.execute("UPDATE workspaces SET epoch=9")
        finally:
            conn.close()
        nested = self.world.root / "db#name"
        nested.mkdir()
        copied = nested / "runner.db"
        shutil.copy(self.world.db_path, copied)
        conn = ro_connect(copied)
        try:
            count = conn.execute("SELECT COUNT(*) AS n FROM workspaces").fetchone()["n"]
            self.assertGreater(count, 0)
            with self.assertRaises(sqlite3.OperationalError):
                conn.execute("UPDATE workspaces SET epoch=9")
        finally:
            conn.close()

    def test_unconditional_config_keeps_the_original_bytes(self):
        source = self.world.root / "runner.json"
        source.write_bytes(b'{\n  "z": 1,\n  "a": {"keep": true}\n}\n')
        dest = self.world.root / "runner.unconditional.json"
        write_unconditional_config(source, dest)
        raw = source.read_bytes()
        head, sep, tail = raw.rpartition(b"}")
        self.assertEqual(dest.read_bytes(), head + b',\n  "allow_unconditional_patch": true' + sep + tail)
        parsed = json.loads(dest.read_text(encoding="utf-8"))
        self.assertIs(parsed.pop("allow_unconditional_patch"), True)
        self.assertEqual(parsed, json.loads(raw))

    def test_node_settle_stop_exit_refuses(self):
        """A settle script that exits 1 on stop is the dispatch-gap refusal path."""
        script = self.world.root / "settle-standin.py"
        script.write_text(
            "#!/usr/bin/python3\n"
            "import json, sys\n"
            "req = json.loads(sys.stdin.read() or '{}')\n"
            "action = req.get('action')\n"
            "if action == 'inspect':\n"
            "    ops = [{'operation_id': op, 'status': 'unknown', 'error': ''}\n"
            "           for op in req.get('operation_ids') or []]\n"
            "    sys.stdout.write(json.dumps({'operations': ops}))\n"
            "    raise SystemExit(0)\n"
            "if action == 'stop':\n"
            "    sys.stderr.write('reconciliation_required\\n')\n"
            "    raise SystemExit(1)\n"
            "sys.stderr.write('unexpected action\\n')\n"
            "raise SystemExit(2)\n",
            encoding="utf-8",
        )
        script.chmod(0o755)
        self.world.add_workspace(
            "slot-002", "study-ws", epoch=4, active="op-1", operation_id="op-1",
            dispatch_started=1, docker_start_intent=1,
        )
        self.world.prepare("study-ws", trial_id="window-admission/W0/ii", invocation="inv-gap")
        before = self.world.write_marker(self.world.base_marker(self.world.dead_driver()))
        rpc = NodeSettleRpc(self.world.socket_path, self.world.config_path, tsx=PY, script=script)
        code, out, _elapsed = self.recover(bound_s=0.2, rpc=rpc, poll_s=0.02)
        self.assertEqual(code, 4, out)
        self.assertIn("reconciliation_required", out)
        self.assertNotEqual(self.world.marker_path.read_bytes(), before)
        marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
        self.assertEqual(len(marker["refused"]), 1)
        self.assertEqual(marker["refused"][0]["operation_id"], "op-1")
        self.assertEqual(marker["refused"][0]["status"], "unknown")
        self.assertIsNone(_peer(self.world.socket_path))
        self.assertNotIn("cmd:start", self.world.log_text())


class SessionTests(_Case):
    def test_driver_death_before_ready_marker_recovers_twice(self):
        import study_runner as sr

        world = self.world
        pid = os.fork()
        if pid == 0:
            try:
                os.setsid()
                fd = _load_pool_lock().acquire(world.lock_path, None)
                session = StudySession(world.paths, readiness_s=3)
                session.begin(world.raw, world.listener, fd)
                save = sr.save_marker

                def interrupt_ready(path, marker):
                    if marker.get("study_runner_pid") and _peer(world.socket_path):
                        os.kill(os.getpid(), signal.SIGKILL)
                    save(path, marker)

                sr.save_marker = interrupt_ready
                session.start("unconditional")
            finally:
                os._exit(88)
        _, status = os.waitpid(pid, 0)
        self.assertEqual(os.waitstatus_to_exitcode(status), -signal.SIGKILL)
        self.assertIsNotNone(_peer(world.socket_path))
        for _ in range(2):
            self.assertEqual(recover(world.paths, readiness_s=3, stop_term_s=2), 0)
            self.assertFalse(world.marker_path.exists())
        self.assertEqual(world.commands().count("start"), 1)


    def test_begin_start_finish_round_trip(self):
        if os.environ.get("STUDY_IN_OWN_GROUP") != "1":
            _run_as_group_leader(self, self.test_begin_start_finish_round_trip)
            return
        self.assertEqual(os.getpgrp(), os.getpid())
        self.world.add_workspace("slot-002", "other-ws", epoch=1)
        self.world.config_path.write_bytes(self.world._config_bytes)
        self.world._config_mtime = self.world.config_path.stat().st_mtime_ns
        (self.world.state / "running").write_text("1", encoding="utf-8")
        lock_fd = os.open(self.world.lock_path, os.O_RDWR)
        self.addCleanup(lambda: os.close(lock_fd))
        import fcntl
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        os.environ["HOLDFAST_POOL_FD"] = "99"
        os.environ["HOLDFAST_PROC_TAG"] = "kept-tag"
        os.environ["CODEX_TAKEOVER_SESSION"] = "kept-sess"
        os.environ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] = "http://127.0.0.1:9"
        session = StudySession(self.world.paths, readiness_s=5, stop_term_s=2)
        try:
            session.begin(self.world.raw, self.world.listener, lock_fd)
            marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
            ident = driver_identity(os.getpid())
            self.assertEqual(marker["driver"], ident)
            self.assertIsNone(marker["study_runner_pid"])
            self.assertIsNone(marker["mode"])
            self.assertIsNone(marker["config_copy"])
            self.assertEqual(marker["saved_binary_sha256"], sha256_file(self.world.binary))
            self.assertEqual(Path(marker["saved_binary"]).read_bytes(), self.world.binary.read_bytes())
            self.assertTrue(str(marker["saved_binary"]).startswith(str(self.world.raw)))
            self.assertEqual(Path(marker["tree_binary"]).resolve(), self.world.listener.resolve())
            self.assertEqual(marker["tree_binary_sha256"], sha256_file(self.world.listener))
            self.assertEqual(marker["runner_json_sha256"], sha256_file(self.world.config_path))
            self.assertEqual(marker["leases"], [["slot-001", "baseline-ws"], ["slot-002", "other-ws"]])
            self.assertEqual(marker["raw_output"], str(self.world.raw.resolve()))
            self.assertRegex(marker["started_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$")
            self.assertEqual(self.world.commands(), ["stop"])
            self.assertNotIn("marker-missing", self.world.log_text())
            self.assertIn(f"pool_fd:{lock_fd}", self.world.log_text())
            self.assertIn(self.world.lock_path.name, self.world.log_text())
            self.world.assert_config_untouched(self)

            session.start("unconditional")
            marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
            self.assertEqual(marker["mode"], "unconditional")
            copy = Path(marker["config_copy"])
            parsed = json.loads(copy.read_text(encoding="utf-8"))
            self.assertIs(parsed.pop("allow_unconditional_patch"), True)
            self.assertEqual(parsed, json.loads(self.world._config_bytes))
            pid = marker["study_runner_pid"]
            self.world.track(pid)
            self.assertEqual(_peer(self.world.socket_path), pid)
            self.assertEqual(os.getpgid(pid), pid)
            self.assertNotEqual(os.getpgid(pid), os.getpgrp())
            env = _environ(pid)
            self.assertEqual(env.get("HOLDFAST_PROC_TAG"), "kept-tag")
            self.assertEqual(env.get("CODEX_TAKEOVER_SESSION"), "kept-sess")
            self.assertNotIn("HOLDFAST_POOL_FD", env)
            self.assertNotIn("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", env)
            cmdline = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")
            self.assertNotIn(b"rootlesskit", cmdline)
            self.world.assert_config_untouched(self)

            session.stop_runner()
            self.assertIsNone(_peer(self.world.socket_path))
            session.start("plain")
            marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
            self.assertEqual(marker["mode"], "plain")
            plain = Path(marker["config_copy"]).read_bytes()
            self.assertEqual(plain, self.world._config_bytes)
            self.world.track(marker["study_runner_pid"])
            self.world.assert_config_untouched(self)

            session.finish()
            self.assertFalse(self.world.marker_path.exists())
            self.assertIsNone(_peer(self.world.socket_path))
            self.assertIn("cmd:start", self.world.log_text())
            self.assertIn("--restore-binary", self.world.log_text())
            self.assertIn("--sha256", self.world.log_text())
            self.assertIn(f"pool_fd:{lock_fd}", self.world.log_text())
            self.assertNotIn("marker-missing", self.world.log_text())
            self.world.assert_config_untouched(self)
        finally:
            os.environ.pop("HOLDFAST_POOL_FD", None)
            os.environ.pop("HOLDFAST_PROC_TAG", None)
            os.environ.pop("CODEX_TAKEOVER_SESSION", None)
            os.environ.pop("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", None)
            if self.world.marker_path.exists():
                try:
                    session.stop_runner()
                except Exception:
                    pass

    def test_finish_check_failure_keeps_the_marker(self):
        if os.environ.get("STUDY_IN_OWN_GROUP") != "1":
            _run_as_group_leader(self, self.test_finish_check_failure_keeps_the_marker)
            return
        self.assertEqual(os.getpgrp(), os.getpid())
        (self.world.state / "running").write_text("1", encoding="utf-8")
        lock_fd = os.open(self.world.lock_path, os.O_RDWR)
        self.addCleanup(lambda: os.close(lock_fd))
        import fcntl
        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        session = StudySession(self.world.paths, readiness_s=5, stop_term_s=2)
        session.begin(self.world.raw, self.world.listener, lock_fd)
        session.start("plain")
        marker = json.loads(self.world.marker_path.read_text(encoding="utf-8"))
        self.world.track(marker["study_runner_pid"])
        self.world.add_workspace("slot-009", "late-ws", epoch=1)
        with self.assertRaises(RestoreCheckError):
            session.finish()
        self.assertTrue(self.world.marker_path.exists())
        self.assertIn("--restore-binary", self.world.log_text())
        self.assertIsNone(_peer(self.world.socket_path))
        self.world.assert_config_untouched(self)

    def test_begin_refuses_when_not_a_group_leader(self):
        # Grandchild of a setsid() leader: its pgid is the leader, not its pid.
        result_path = self.world.root / "begin-refuse.txt"
        leader = os.fork()
        if leader == 0:
            try:
                os.setsid()
            except OSError as exc:
                result_path.write_text(f"setsid failed: {exc}", encoding="utf-8")
                os._exit(0)
            worker = os.fork()
            if worker == 0:
                try:
                    if os.getpgrp() == os.getpid():
                        result_path.write_text("worker unexpectedly a group leader", encoding="utf-8")
                        os._exit(0)
                    session = StudySession(self.world.paths, readiness_s=2, stop_term_s=1)
                    lock_fd = os.open(self.world.lock_path, os.O_RDWR)
                    try:
                        session.begin(self.world.raw, self.world.listener, lock_fd)
                    except Exception as exc:
                        message = str(exc)
                        if self.world.marker_path.exists():
                            result_path.write_text("marker written: " + message, encoding="utf-8")
                        elif self.world.log_text().strip():
                            result_path.write_text("runner log not empty: " + self.world.log_text(), encoding="utf-8")
                        elif "process group" not in message:
                            result_path.write_text("unexpected message: " + message, encoding="utf-8")
                        else:
                            result_path.write_text("OK", encoding="utf-8")
                    else:
                        result_path.write_text(
                            "begin did not raise; marker="
                            + str(self.world.marker_path.exists())
                            + "; log="
                            + self.world.log_text(),
                            encoding="utf-8",
                        )
                    os.close(lock_fd)
                except BaseException:
                    result_path.write_text(traceback.format_exc(), encoding="utf-8")
                os._exit(0)
            os.waitpid(worker, 0)
            os._exit(0)
        os.waitpid(leader, 0)
        text = result_path.read_text(encoding="utf-8") if result_path.exists() else "no result"
        self.assertEqual(text, "OK")
        self.assertFalse(self.world.marker_path.exists())
        self.assertEqual(self.world.commands(), [])
        self.assertFalse(self.world.log_path.exists())

    def test_rootlesskit_command_matches_the_shared_runner(self):
        command = runner_command(
            Path("/tmp/holdfast-runner"),
            Path("/tmp/runner.plain.json"),
            Path("/tmp/kit"),
            use_rootlesskit=True,
        )
        self.assertEqual(command, [
            "/usr/bin/rootlesskit",
            "--net=host",
            "--propagation=rslave",
            "--state-dir=/tmp/kit",
            "/tmp/holdfast-runner",
            "-config",
            "/tmp/runner.plain.json",
        ])

    def test_helper_stays_in_the_caller_process_group(self):
        out = self.world.root / "pgid.txt"
        fake_tsx = self.world.root / "tsx"
        fake_tsx.write_text(
            "#!/bin/sh\n/usr/bin/python3 -c 'import os; open(os.environ[\"STUDY_PGID_OUT\"], \"w\").write(str(os.getpgrp()))'\n"
            "printf '%s\\n' '{\"operations\":[]}'\n",
            encoding="utf-8",
        )
        fake_tsx.chmod(0o755)
        os.environ["STUDY_PGID_OUT"] = str(out)
        try:
            rpc = NodeSettleRpc(self.world.socket_path, self.world.config_path, tsx=fake_tsx, script=self.world.listener)
            result = rpc.inspect(
                {"workspace_id": "study-ws", "tenant_id": "tenant-a", "run_id": "run-a", "epoch": 1},
                ["op-1"],
            )
        finally:
            os.environ.pop("STUDY_PGID_OUT", None)
        self.assertEqual(result, [])
        self.assertEqual(int(out.read_text(encoding="utf-8")), os.getpgrp())
        proc = run_in_group([PY, "-c", "import os; print(os.getpgrp())"])
        self.assertEqual(int(proc.stdout.strip()), os.getpgrp())


class CliTests(unittest.TestCase):
    def test_recover_help_has_no_bound_option(self):
        self.assertGreaterEqual(INSPECT_BOUND_S, 900)
        proc = subprocess.run(
            [PY, "-IB", str(SCRIPT), "recover", "--help"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("--bound", proc.stdout)
        self.assertNotIn("bound_s", proc.stdout)
        self.assertNotRegex(proc.stdout, r"\bbound\b")
        rejected = subprocess.run(
            [PY, "-IB", str(SCRIPT), "recover", "--bound", "1"],
            capture_output=True, text=True, check=False,
        )
        self.assertNotEqual(rejected.returncode, 0)

    def test_top_level_help(self):
        proc = subprocess.run(
            [PY, "-IB", str(SCRIPT), "--help"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("recover", proc.stdout)
        self.assertIn("status", proc.stdout)
        self.assertIn("build", proc.stdout)


class _ScriptedRpc:
    def __init__(self, *, unknown_until_stop, become_terminal=False, on_release=None):
        self.unknown_until_stop = unknown_until_stop
        self.become_terminal = become_terminal
        self.on_release = on_release
        self.events = []
        self.stopped = False
        self.peer = None
        self.pgid = None
        self.environ = {}
        self.fds = []

    def _status(self):
        if self.become_terminal:
            return "succeeded"
        if self.unknown_until_stop and self.stopped:
            return "cancelled"
        return "unknown"

    def inspect(self, workspace, operation_ids):
        del workspace
        self.events.append(("inspect", time.monotonic(), self.stopped))
        return [{"operation_id": operation_id, "status": self._status()} for operation_id in operation_ids]

    def stop(self, workspace):
        del workspace
        self.events.append(("stop", time.monotonic(), self.stopped))
        self.stopped = True
        return {"ok": True}

    def release(self, workspace):
        del workspace
        self.events.append(("release", time.monotonic(), self.stopped))
        if self.on_release is not None:
            self.on_release()
        return {"ok": True}


class _StopFailsRpc(_ScriptedRpc):
    """Stop raises reconciliation_required for one workspace and settles the other."""

    def __init__(self, failing, socket_path):
        super().__init__(unknown_until_stop=False)
        self.failing = failing
        self.socket_path = socket_path
        self.stopped_ok = set()
        self.peer = None

    def inspect(self, workspace, operation_ids):
        if self.peer is None:
            self.peer = _peer(self.socket_path)
        workspace_id = workspace["workspace_id"]
        self.events.append(("inspect", workspace_id))
        status = "cancelled" if workspace_id in self.stopped_ok else "unknown"
        return [{"operation_id": operation_id, "status": status} for operation_id in operation_ids]

    def stop(self, workspace):
        workspace_id = workspace["workspace_id"]
        self.events.append(("stop", workspace_id))
        if workspace_id == self.failing:
            raise ProtocolError(6, "reconciliation_required")
        self.stopped_ok.add(workspace_id)
        return {"ok": True}


class _NotingRpc(_ScriptedRpc):
    def __init__(self, socket_path, **kwargs):
        super().__init__(**kwargs)
        self.socket_path = socket_path

    def inspect(self, workspace, operation_ids):
        self.events.append(("inspect", time.monotonic(), self.stopped))
        if self.peer is None:
            self.peer = _peer(self.socket_path)
            if self.peer is not None and Path(f"/proc/{self.peer}").exists():
                self.pgid = os.getpgid(self.peer)
                self.environ = _environ(self.peer)
                fd_dir = Path(f"/proc/{self.peer}/fd")
                self.fds = []
                for entry in fd_dir.iterdir():
                    try:
                        self.fds.append(os.readlink(entry))
                    except OSError:
                        continue
        return [{"operation_id": operation_id, "status": self._status()} for operation_id in operation_ids]


class _ExplodingRpc:
    def __init__(self, fn):
        self.fn = fn

    def inspect(self, workspace, operation_ids):
        return self.fn(workspace, operation_ids)

    def stop(self, workspace):
        return self.fn(workspace)

    def release(self, workspace):
        return self.fn(workspace)


def _hold_lock(path):
    read_fd, write_fd = os.pipe()
    stop_r, stop_w = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(read_fd)
        os.close(stop_w)
        fd = os.open(path, os.O_RDWR)
        import fcntl
        fcntl.flock(fd, fcntl.LOCK_EX)
        os.write(write_fd, b"1")
        os.close(write_fd)
        os.read(stop_r, 1)
        os._exit(0)
    os.close(write_fd)
    os.close(stop_r)
    os.read(read_fd, 1)
    os.close(read_fd)
    return pid, stop_w


def _release_holder(pid, stop_w):
    try:
        os.write(stop_w, b"1")
    except OSError:
        pass
    os.close(stop_w)
    os.waitpid(pid, 0)


def _status_code(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return -os.WTERMSIG(status)
    return status


def _run_as_group_leader(test, fn):
    """Run fn in a child that is its own process-group leader.

    begin() refuses to write the marker unless os.getpgrp() == os.getpid(),
    which a shell-started test process is not. The child reaps every stand-in
    it starts before os._exit, so nothing is left running.
    """
    result_path = test.world.root / "group-leader-result.txt"
    pid = os.fork()
    if pid == 0:
        try:
            os.setsid()
            os.environ["STUDY_IN_OWN_GROUP"] = "1"
            fn()
            result_path.write_text("OK", encoding="utf-8")
        except BaseException:
            result_path.write_text(traceback.format_exc(), encoding="utf-8")
        finally:
            for proc in list(test.world.procs):
                if proc.poll() is None:
                    try:
                        proc.kill()
                    except OSError:
                        pass
                try:
                    proc.wait(timeout=2)
                except (subprocess.TimeoutExpired, OSError):
                    pass
            for child_pid in list(test.world.children):
                test.world.kill(child_pid)
            os._exit(0)
    _pid, status = os.waitpid(pid, 0)
    text = result_path.read_text(encoding="utf-8") if result_path.exists() else f"no result (status {_status_code(status)})"
    if text != "OK":
        test.fail("group-leader child failed:\n" + text)


def _spawn_zombie_group_leader():
    """SIGKILL a setsid() leader without reaping it, leaving a sleeping member.

    Returns (identity, leader_pid, member_pid). The leader is a zombie in its
    own group; the caller must waitpid the leader.
    """
    read_fd, write_fd = os.pipe()
    leader = os.fork()
    if leader == 0:
        os.close(read_fd)
        try:
            os.setsid()
        except OSError:
            os._exit(41)
        member = os.fork()
        if member == 0:
            os.close(write_fd)
            time.sleep(300)
            os._exit(0)
        os.write(write_fd, f"{member}\n".encode())
        os.close(write_fd)
        time.sleep(300)
        os._exit(0)
    os.close(write_fd)
    data = b""
    while b"\n" not in data:
        chunk = os.read(read_fd, 64)
        if not chunk:
            break
        data += chunk
    os.close(read_fd)
    if not data.strip():
        os.waitpid(leader, 0)
        raise AssertionError("zombie group leader failed to start")
    member = int(data.strip())
    try:
        ident = driver_identity(leader)
    except BaseException:
        try:
            os.kill(member, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            os.kill(leader, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(leader, 0)
        raise
    os.kill(leader, signal.SIGKILL)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            if _proc_state(leader) == "Z":
                break
        except OSError:
            break
        time.sleep(0.01)
    return ident, leader, member


def _spawn_survivor_group():
    read_fd, write_fd = os.pipe()
    leader = os.fork()
    if leader == 0:
        os.close(read_fd)
        os.setpgrp()
        member = os.fork()
        if member == 0:
            os.close(write_fd)
            time.sleep(120)
            os._exit(0)
        os.write(write_fd, f"{member}\n".encode())
        os.close(write_fd)
        os._exit(0)
    os.close(write_fd)
    data = b""
    while b"\n" not in data:
        chunk = os.read(read_fd, 64)
        if not chunk:
            break
        data += chunk
    os.close(read_fd)
    member = int(data.strip())
    ident = driver_identity(leader)
    os.waitpid(leader, 0)
    return ident, member


# World.add_operation is used by the refusal test. Attach it here so the
# fixture stays next to the assertions that need a second operation row.
def _add_operation(self, workspace, operation_id, *, status="unknown", tenant="tenant-a", run_id="run-a",
                   dispatch_started=1, docker_start_intent=0):
    conn = self.connect()
    try:
        conn.execute(
            "INSERT INTO operations(id, workspace_id, tenant_id, run_id, request_json, status, job_id, "
            "before_hash, dispatch_started, docker_start_intent) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (operation_id, workspace, tenant, run_id, "{}", status, "job-" + operation_id, "before",
             dispatch_started, docker_start_intent),
        )
        conn.commit()
    finally:
        conn.close()


World.add_operation = _add_operation
