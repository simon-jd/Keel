"""Study-runner protocol for coding trials.

Run as ``/usr/bin/python3 -IB bench/write-staleness/study_runner.py <subcommand>``.
Drivers import the same functions in-process. Every deployment path is a
parameter; the defaults are the shared runner and must be overridden in tests.
"""

from __future__ import annotations

import argparse
import errno
import fcntl
import hashlib
import importlib.util
import json
import os
import shutil
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import time
import urllib.parse
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

INSPECT_BOUND_S = 900
TERMINAL = frozenset({"succeeded", "failed", "cancelled"})

REPO = Path(__file__).resolve().parents[2]
DEPLOY = Path(os.environ.get("HOLDFAST_DATA_ROOT", Path.home() / "Desktop/holdfast-data")) / "runner-deploy"
MARKER = Path(os.environ.get("HOLDFAST_DATA_ROOT", Path.home() / "Desktop/holdfast-data")) / "eval/study-runner-active.json"

_POOL_LOCK = None


class RestoreCheckError(RuntimeError):
    """Restore ran, and a post-restore check failed. The marker is kept."""


class ProtocolError(RuntimeError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


@dataclass
class StudyPaths:
    deploy: Path = field(default_factory=lambda: DEPLOY)
    runner_json: Path | None = None
    runner_db: Path | None = None
    deployed_binary: Path | None = None
    pool_lock: Path | None = None
    marker: Path = field(default_factory=lambda: MARKER)
    runner_sh: Path | None = None
    socket: Path | None = None
    proc_root: Path = field(default_factory=lambda: Path("/proc"))
    boot_id_file: Path = field(default_factory=lambda: Path("/proc/sys/kernel/random/boot_id"))
    use_rootlesskit: bool = True
    rootlesskit_bin: str = "/usr/bin/rootlesskit"

    def __post_init__(self):
        self.deploy = Path(self.deploy)
        self.marker = Path(self.marker)
        self.proc_root = Path(self.proc_root)
        self.boot_id_file = Path(self.boot_id_file)
        if self.runner_json is None:
            self.runner_json = self.deploy / "var" / "local" / "runner.json"
        if self.runner_db is None:
            self.runner_db = self.deploy / "var" / "local" / "runner.db"
        if self.deployed_binary is None:
            self.deployed_binary = self.deploy / "bin" / "holdfast-runner"
        if self.pool_lock is None:
            self.pool_lock = self.deploy / "pool.lock"
        if self.runner_sh is None:
            self.runner_sh = REPO / "runner" / "scripts" / "runner.sh"
        self.runner_json = Path(self.runner_json)
        self.runner_db = Path(self.runner_db)
        self.deployed_binary = Path(self.deployed_binary)
        self.pool_lock = Path(self.pool_lock)
        self.runner_sh = Path(self.runner_sh)
        if self.socket is not None:
            self.socket = Path(self.socket)


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def atomic_write(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    try:
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp, path)
    dir_fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(dir_fd)
    finally:
        os.close(dir_fd)


def read_journal(path, *, recover_tail=False, locked=False):
    path = Path(path)
    if not path.is_file():
        return []
    data = path.read_bytes()
    rows = []
    offset = 0
    for number, line in enumerate(data.splitlines(keepends=True), start=1):
        if line.strip():
            try:
                rows.append(json.loads(line))
            except (UnicodeError, ValueError) as exc:
                # A start is fsynced before the host is launched. Only an
                # incomplete *last append* of an initialized journal is safe
                # to discard. Complete corrupt records still require inspection.
                if (not recover_tail or offset + len(line) != len(data) or line.endswith(b"\n")
                        or not (path.parent / "run.json").is_file()):
                    raise ValueError(f"{path.name} line {number} is not valid JSON: {exc}") from exc
                if locked:
                    archive = path.with_name(f"{path.name}.torn-{hashlib.sha256(line).hexdigest()}")
                    atomic_write(archive, line)
                    atomic_write(path, data[:offset])
                return rows
        offset += len(line)
    if locked and data and not data.endswith(b"\n"):
        atomic_write(path, data + b"\n")
    return rows


def append_jsonl(path, record):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    line = (json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n").encode()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
    try:
        view = memoryview(line)
        while view:
            written = os.write(fd, view)
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)


def _proc_stat_tail(pid, proc_root):
    # comm can be non-UTF-8. Split on the last ") " as bytes.
    data = (Path(proc_root) / str(pid) / "stat").read_bytes()
    return data.rsplit(b") ", 1)[1].split()


def _state_name(state):
    if isinstance(state, bytes):
        return state.decode("ascii", "replace")
    return state


def _read_stat_tail(pid, proc_root):
    try:
        return _proc_stat_tail(pid, proc_root)
    except (OSError, IndexError, ValueError):
        return None


def _group_has_live_member(pgid, start_time, proc_root):
    """A group-leader driver is alive while a non-zombie helper remains.

    R6-2: helpers (the Node trial host) stay in the driver's process group, so
    a SIGKILLed driver whose helper is still inside PrepareWorkspace or
    releaseWorkspace counts as alive. R5-3: state Z or X is dead, so a group
    whose only member is the zombie leader is dead. Membership is field 5
    (pgrp, the third field after the last ')') of ``<proc_root>/<pid>/stat``;
    state is field 3. This scan replaces ``os.killpg`` (the same membership
    test, with zombies excluded). A member counts only when its start time is
    at least the driver's recorded start time.
    """
    try:
        entries = list(Path(proc_root).iterdir())
    except OSError:
        return False
    for entry in entries:
        if not entry.name.isdecimal():
            continue
        tail = _read_stat_tail(entry.name, proc_root)
        if tail is None or len(tail) <= 19:
            continue
        if _state_name(tail[0]) in ("Z", "X"):
            continue
        try:
            member_pgrp = int(tail[2])
            member_start = int(tail[19])
        except ValueError:
            continue
        if member_pgrp == int(pgid) and member_start >= int(start_time):
            return True
    return False


def driver_identity(pid, proc_root=None, boot_id_file=None):
    proc_root = Path(proc_root or "/proc")
    boot_id_file = Path(boot_id_file or "/proc/sys/kernel/random/boot_id")
    tail = _proc_stat_tail(pid, proc_root)
    return {
        "pid": int(pid),
        "start_time": int(tail[19]),
        "boot_id": boot_id_file.read_text(encoding="utf-8").strip(),
        "pgid": int(tail[2]),
    }


def identity_alive(identity, proc_root=None, boot_id_file=None):
    """Driver liveness (phase-b5.md §4.1, R5-3 and R6-2).

    A boot id that differs from the marker is dead before the pid or the group
    is considered, so a reused pgid after reboot cannot keep a dead driver
    alive. An existing pid with another start time is dead: the kernel does
    not reuse a pid while it is still a live process-group id, so the original
    group is gone. An existing pid with the same start time and a state other
    than Z or X is alive. Otherwise (pid gone, or a zombie) the group rule
    applies only when the driver led its own group (``pgid == pid``).
    """
    proc_root = Path(proc_root or "/proc")
    boot_id_file = Path(boot_id_file or "/proc/sys/kernel/random/boot_id")
    try:
        boot = boot_id_file.read_text(encoding="utf-8").strip()
    except OSError:
        return False
    if boot != str(identity["boot_id"]):
        return False
    pid = int(identity["pid"])
    start_time = int(identity["start_time"])
    raw_pgid = identity.get("pgid")
    pgid = None if raw_pgid is None else int(raw_pgid)
    tail = _read_stat_tail(pid, proc_root)
    if tail is not None:
        if len(tail) <= 19:
            return False
        try:
            state = tail[0]
            seen_start = int(tail[19])
        except ValueError:
            return False
        if seen_start != start_time:
            return False
        if _state_name(state) not in ("Z", "X"):
            return True
    if pgid is None or pgid != pid:
        return False
    return _group_has_live_member(pgid, start_time, proc_root)


def _load_pool_lock():
    global _POOL_LOCK
    if _POOL_LOCK is None:
        path = REPO / "runner" / "scripts" / "pool_lock.py"
        spec = importlib.util.spec_from_file_location("holdfast_pool_lock", path)
        if spec is None or spec.loader is None:
            raise ImportError(f"cannot load {path}")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _POOL_LOCK = module
    return _POOL_LOCK


def ro_connect(db_path):
    quoted = urllib.parse.quote(str(Path(db_path).resolve()))
    uri = "file:" + quoted + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA query_only=ON")
    return conn


def read_leases(db_path):
    conn = ro_connect(db_path)
    try:
        rows = conn.execute(
            "SELECT slot_id, workspace_id FROM volume_leases WHERE released=0"
        ).fetchall()
    finally:
        conn.close()
    return sorted([str(row["slot_id"]), str(row["workspace_id"])] for row in rows)


def read_open_workspaces(db_path):
    conn = ro_connect(db_path)
    try:
        rows = conn.execute(
            """
            SELECT w.id AS workspace_id, w.tenant_id AS tenant_id, w.run_id AS run_id,
                   w.epoch AS epoch, w.active_operation AS active_operation,
                   l.slot_id AS slot_id
            FROM workspaces w
            JOIN volume_leases l ON l.workspace_id = w.id
            WHERE w.released = 0 AND l.released = 0
            """
        ).fetchall()
    finally:
        conn.close()
    return [dict(row) for row in rows]


def read_nonterminal_ops(db_path, workspace_id):
    conn = ro_connect(db_path)
    try:
        rows = conn.execute(
            """
            SELECT id, status, dispatch_started, docker_start_intent
            FROM operations
            WHERE workspace_id = ? AND status NOT IN ('succeeded', 'failed', 'cancelled')
            """,
            (workspace_id,),
        ).fetchall()
    finally:
        conn.close()
    return [
        {
            "id": str(row["id"]),
            "status": str(row["status"]).lower(),
            "dispatch_started": int(row["dispatch_started"]),
            "docker_start_intent": int(row["docker_start_intent"]),
        }
        for row in rows
    ]


def read_operation_statuses(db_path, operation_ids):
    ids = [str(item) for item in operation_ids]
    found = {}
    if ids:
        conn = ro_connect(db_path)
        try:
            placeholders = ",".join("?" for _ in ids)
            rows = conn.execute(
                f"SELECT id, status FROM operations WHERE id IN ({placeholders})",
                ids,
            ).fetchall()
        finally:
            conn.close()
        found = {str(row["id"]): str(row["status"]).lower() for row in rows}
    return [
        {"operation_id": op_id, "status": found.get(op_id, "unknown")}
        for op_id in ids
    ]


def read_epoch(db_path, workspace_id):
    conn = ro_connect(db_path)
    try:
        row = conn.execute(
            "SELECT epoch FROM workspaces WHERE id = ?",
            (workspace_id,),
        ).fetchone()
    finally:
        conn.close()
    if row is None:
        return None
    return int(row["epoch"])


def find_prepare(raw_output, workspace_id, tenant, run_id):
    path = Path(raw_output) / "attempts.jsonl"
    if not path.is_file():
        return None
    found = None
    for line in path.read_bytes().splitlines(keepends=True):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except (UnicodeError, ValueError):
            if line.endswith(b"\n"):
                raise
            break  # uncommitted tail; the preceding prepare must identify this workspace
        if record.get("event") != "prepare":
            continue
        if (
            record.get("workspace_id") == workspace_id
            and record.get("tenant") == tenant
            and record.get("run_id") == run_id
        ):
            found = record
    return found


def socket_of(paths):
    if paths.socket is not None:
        return Path(paths.socket)
    doc = json.loads(Path(paths.runner_json).read_text(encoding="utf-8"))
    return Path(doc["server"]["unix_socket"])


def socket_peer(path):
    path = Path(path)
    if not path.exists():
        return None
    try:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(1)
            client.connect(str(path))
            raw = client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
    except OSError:
        return None
    pid, uid, _gid = struct.unpack("3i", raw)
    if pid <= 0 or uid != os.getuid():
        return None
    return pid


def proc_argv(pid, proc_root):
    try:
        raw = (Path(proc_root) / str(pid) / "cmdline").read_bytes()
    except OSError:
        return []
    return [part.decode("utf-8", "surrogateescape") for part in raw.split(b"\0") if part]


def exe_sha256(pid, proc_root):
    return sha256_file(Path(proc_root) / str(pid) / "exe")


def runner_command(binary, config, state_dir, use_rootlesskit=True, rootlesskit_bin="/usr/bin/rootlesskit"):
    binary = str(binary)
    config = str(config)
    if use_rootlesskit:
        return [
            str(rootlesskit_bin),
            "--net=host",
            "--propagation=rslave",
            "--state-dir=" + str(state_dir),
            binary,
            "-config",
            config,
        ]
    return [binary, "-config", config]


def _study_env():
    env = os.environ.copy()
    env.pop("HOLDFAST_POOL_FD", None)
    env.pop("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", None)
    env["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
    env["FORGE_METRICS_LISTEN"] = "127.0.0.1:0"
    return env


def _reap(pid, timeout, proc_root):
    deadline = time.monotonic() + timeout
    pid = int(pid)
    while True:
        try:
            got, _status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return True
        if got == pid:
            return True
        if not (Path(proc_root) / str(pid)).exists():
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.02)


def stop_popen(proc, term_s):
    if proc is None:
        return
    if proc.poll() is not None:
        return
    try:
        proc.send_signal(signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=term_s)
        return
    except subprocess.TimeoutExpired:
        pass
    except ChildProcessError:
        return
    try:
        proc.kill()
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=term_s)
    except (subprocess.TimeoutExpired, ChildProcessError):
        pass


def stop_pid(pid, term_s, proc_root):
    if not pid:
        return
    pid = int(pid)
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        _reap(pid, 0.1, proc_root)
        return
    if not _reap(pid, term_s, proc_root):
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        _reap(pid, term_s, proc_root)
    try:
        os.waitpid(pid, 0)
    except (ChildProcessError, OSError):
        pass


def wait_unserved(path, timeout):
    deadline = time.monotonic() + timeout
    while True:
        if socket_peer(path) is None:
            return True
        if time.monotonic() >= deadline:
            return socket_peer(path) is None
        time.sleep(0.02)


def run_runner_sh(paths, args, lock_fd):
    env = os.environ.copy()
    env["HOLDFAST_POOL_FD"] = str(int(lock_fd))
    env["HOLDFAST_RUNNER_DEPLOY"] = str(paths.deploy.resolve())
    return subprocess.run(
        [str(paths.runner_sh), *[str(arg) for arg in args]],
        env=env,
        capture_output=True,
        text=True,
        check=False,
        close_fds=True,
        pass_fds=(int(lock_fd),),
    )


def runner_status_running(paths):
    proc = subprocess.run(
        [str(paths.runner_sh), "status"],
        env={**os.environ, "HOLDFAST_RUNNER_DEPLOY": str(paths.deploy.resolve())},
        capture_output=True,
        text=True,
        check=False,
    )
    return proc.returncode == 0 and "running" in proc.stdout


def load_marker(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def save_marker(path, marker):
    payload = (json.dumps(marker, sort_keys=True, indent=2) + "\n").encode()
    atomic_write(path, payload)


def write_plain_config(source, dest):
    atomic_write(dest, Path(source).read_bytes())
    return Path(dest)


def write_unconditional_config(source, dest):
    raw = Path(source).read_bytes()
    original = json.loads(raw.decode("utf-8"))
    if "allow_unconditional_patch" in original:
        raise ProtocolError(6, "shared runner.json already sets allow_unconditional_patch")
    head, sep, tail = raw.rpartition(b"}")
    if not sep:
        raise ProtocolError(6, "runner.json does not end with an object")
    if head.rstrip().endswith(b"{"):
        addition = b'\n  "allow_unconditional_patch": true\n'
    else:
        addition = b',\n  "allow_unconditional_patch": true'
    updated = head + addition + sep + tail
    doc = json.loads(updated.decode("utf-8"))
    check = dict(doc)
    removed = check.pop("allow_unconditional_patch", None)
    if removed is not True or check != original:
        raise ProtocolError(6, "unconditional config is not runner.json plus allow_unconditional_patch")
    atomic_write(dest, updated)
    return Path(dest)


def start_study_process(paths, marker, mode, config, readiness_s):
    binary = marker["tree_binary"]
    raw_out = marker["raw_output"]
    raw = Path(raw_out)
    log_path = raw / "runner" / "study-runner.txt"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    state_dir = raw / "runner" / "kit"
    state_dir.mkdir(parents=True, exist_ok=True)
    config_arg = str(Path(config).resolve())
    command = runner_command(
        binary,
        config_arg,
        state_dir,
        use_rootlesskit=paths.use_rootlesskit,
        rootlesskit_bin=paths.rootlesskit_bin,
    )
    sock = socket_of(paths)
    # SIGKILL of the study runner leaves the socket node. The runner refuses
    # to bind a path that already exists and never unlinks it
    # (runner/internal/runnerclient/transport.go:137-140, "unix socket already
    # exists"). Server.Close does not remove the node, and a pid SIGKILL never
    # calls it. runner.sh stop does unlink, but crash recovery kills by pid.
    # Drop the node only when a fresh peer check says nothing is serving.
    if socket_peer(sock) is not None:
        raise ProtocolError(6, "socket is already served")
    try:
        Path(sock).unlink()
    except FileNotFoundError:
        pass
    with open(log_path, "ab") as log:
        proc = subprocess.Popen(
            [sys.executable, "-IB", "-c",
             "import os, sys\nif os.read(0, 1) == b'1': os.execv(sys.argv[1], sys.argv[1:])",
             *command],
            env=_study_env(),
            stdin=subprocess.PIPE,
            stdout=log,
            stderr=log,
            close_fds=True,
            start_new_session=True,
        )
    # Only this driver holds the write end. Its death before the durable
    # launch record gives the waiting child EOF, so it cannot start serving.
    try:
        with proc.stdin:
            marker.update(launcher=driver_identity(proc.pid, paths.proc_root, paths.boot_id_file),
                          study_runner_pid=None, mode=mode, config_copy=config_arg)
            save_marker(paths.marker, marker)
            proc.stdin.write(b"1")
    except BaseException:
        stop_popen(proc, 2)
        raise
    deadline = time.monotonic() + readiness_s
    peer = None
    try:
        while time.monotonic() < deadline and proc.poll() is None:
            live = socket_peer(sock)
            if live and config_arg in proc_argv(live, paths.proc_root):
                if os.getsid(live) == proc.pid:
                    peer = live
                    break
            time.sleep(0.02)
        if peer is None:
            raise ProtocolError(6, "study runner did not serve the socket")
    except BaseException:
        stop_popen(proc, 2)
        raise
    return proc, peer, config_arg


def restore_problems(paths, marker):
    problems = []
    if not runner_status_running(paths):
        problems.append("shared runner status is not running")
    if sha256_file(paths.deployed_binary) != marker["saved_binary_sha256"]:
        problems.append("deployed binary sha256 differs from the marker")
    if sha256_file(paths.runner_json) != marker["runner_json_sha256"]:
        problems.append("runner.json sha256 differs from the marker")
    recorded = sorted([str(slot), str(workspace)] for slot, workspace in marker["leases"])
    if read_leases(paths.runner_db) != recorded:
        problems.append("unreleased lease set differs from the marker")
    return problems


def _workspace_call(workspace, epoch=None):
    return {
        "workspace_id": workspace["workspace_id"],
        "tenant_id": workspace["tenant_id"],
        "run_id": workspace["run_id"],
        "epoch": int(workspace["epoch"] if epoch is None else epoch),
    }


def _operation_rows(result):
    if isinstance(result, dict) and "operations" in result:
        result = result["operations"]
    if not isinstance(result, list):
        raise ProtocolError(6, "inspect result is not a list of operations")
    return result


def _apply_inspect(ops, result):
    by_id = {}
    for item in _operation_rows(result):
        by_id[str(item["operation_id"])] = str(item["status"]).lower()
    for op in ops:
        if op["id"] in by_id:
            op["status"] = by_id[op["id"]]


def _nonterminal(ops):
    return [op for op in ops if op["status"] not in TERMINAL]


def run_in_group(argv, input_bytes=None):
    """Run a helper in this process group. No new session, no pool-lock fd."""
    env = os.environ.copy()
    env.pop("HOLDFAST_POOL_FD", None)
    if isinstance(input_bytes, bytes):
        input_bytes = input_bytes.decode()
    return subprocess.run(
        [str(arg) for arg in argv],
        input=input_bytes,
        capture_output=True,
        text=True,
        env=env,
        close_fds=True,
        check=False,
    )


class NodeSettleRpc:
    """Settle helper. Stays in the caller's process group."""

    def __init__(self, socket, runner_json, tsx=None, script=None):
        self.socket = str(socket)
        self.runner_json = str(runner_json)
        self.tsx = str(tsx or (REPO / "node_modules" / ".bin" / "tsx"))
        self.script = str(script or (REPO / "workloads" / "coding" / "study" / "settle.ts"))

    def _call(self, action, workspace, operation_ids):
        payload = {
            "action": action,
            "workspace_id": workspace["workspace_id"],
            "tenant_id": workspace["tenant_id"],
            "run_id": workspace["run_id"],
            "epoch": workspace["epoch"],
            "operation_ids": list(operation_ids),
        }
        proc = run_in_group(
            [self.tsx, self.script, self.socket, self.runner_json],
            json.dumps(payload),
        )
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "settle failed").strip()
            raise ProtocolError(6, detail)
        return json.loads(proc.stdout)

    def inspect(self, workspace, operation_ids):
        body = self._call("inspect", workspace, operation_ids)
        if isinstance(body, dict) and "operations" in body:
            return body["operations"]
        return body

    def stop(self, workspace):
        return self._call("stop", workspace, [])

    def release(self, workspace):
        return self._call("release", workspace, [])


class StudySession:
    """Stop, replace and restore the shared runner while the caller holds the pool lock."""

    def __init__(self, paths, readiness_s=30.0, stop_term_s=10.0):
        self.paths = paths
        self.readiness_s = readiness_s
        self.stop_term_s = stop_term_s
        self._lock_fd = None
        self._proc = None

    def begin(self, raw_out, tree_binary, lock_fd):
        # The group rule is only meaningful when this process leads its group.
        # A driver started by a shell or by vitest without detached would share
        # the parent's pgid, and that parent would keep a dead driver "alive".
        if os.getpgrp() != os.getpid():
            raise RuntimeError(
                "driver must be started in its own process group "
                "(as scripts/gpu_run.py does with start_new_session=True, "
                "or detached: true from Node)"
            )
        raw_given = Path(raw_out)
        raw_resolved = raw_given.resolve()
        tree = Path(tree_binary).resolve()
        runner_dir = raw_given / "runner"
        runner_dir.mkdir(parents=True, exist_ok=True)
        saved = runner_dir / "saved-holdfast-runner"
        shutil.copyfile(self.paths.deployed_binary, saved)
        os.chmod(saved, 0o750)
        marker = {
            "driver": driver_identity(
                os.getpid(),
                proc_root=self.paths.proc_root,
                boot_id_file=self.paths.boot_id_file,
            ),
            "study_runner_pid": None,
            "mode": None,
            "config_copy": None,
            "saved_binary": str(saved),
            "saved_binary_sha256": sha256_file(saved),
            "tree_binary": str(tree),
            "tree_binary_sha256": sha256_file(tree),
            "runner_json_sha256": sha256_file(self.paths.runner_json),
            "leases": read_leases(self.paths.runner_db),
            "raw_output": str(raw_resolved),
            "started_at": utc_now(),
        }
        save_marker(self.paths.marker, marker)
        self._lock_fd = lock_fd
        proc = run_runner_sh(self.paths, ["stop"], lock_fd)
        if proc.returncode != 0:
            raise RuntimeError((proc.stderr or proc.stdout or "runner.sh stop failed").strip())

    def start(self, mode):
        if mode not in ("unconditional", "plain"):
            raise ValueError("mode must be unconditional or plain")
        marker = load_marker(self.paths.marker)
        if socket_peer(socket_of(self.paths)) is not None:
            raise RuntimeError("socket is already served")
        raw = Path(marker["raw_output"])
        dest = raw / "runner" / f"runner.{mode}.json"
        if mode == "plain":
            write_plain_config(self.paths.runner_json, dest)
        else:
            write_unconditional_config(self.paths.runner_json, dest)
        proc, peer, config_arg = start_study_process(
            self.paths,
            marker,
            mode,
            dest,
            self.readiness_s,
        )
        self._proc = proc
        marker["study_runner_pid"] = peer
        marker["mode"] = mode
        marker["config_copy"] = config_arg
        save_marker(self.paths.marker, marker)

    def stop_runner(self):
        marker = load_marker(self.paths.marker)
        pid = marker.get("study_runner_pid")
        proc = self._proc
        if proc is not None and (pid is None or proc.pid == int(pid) or proc.poll() is None):
            if proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
                try:
                    proc.wait(timeout=self.stop_term_s)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=self.stop_term_s)
            else:
                proc.wait(timeout=self.stop_term_s)
        elif pid:
            stop_pid(pid, self.stop_term_s, self.paths.proc_root)
        self._proc = None
        marker["study_runner_pid"] = None
        save_marker(self.paths.marker, marker)
        if not wait_unserved(socket_of(self.paths), self.stop_term_s):
            raise RuntimeError("study runner still serves the socket")

    def finish(self):
        if self._lock_fd is None:
            raise RuntimeError("finish requires begin")
        self.stop_runner()
        marker = load_marker(self.paths.marker)
        proc = run_runner_sh(
            self.paths,
            ["start", "--restore-binary", marker["saved_binary"], "--sha256", marker["saved_binary_sha256"]],
            self._lock_fd,
        )
        if proc.returncode != 0:
            raise RestoreCheckError((proc.stderr or proc.stdout or "runner.sh start failed").strip())
        problems = restore_problems(self.paths, marker)
        if problems:
            raise RestoreCheckError("; ".join(problems))
        Path(self.paths.marker).unlink()


def _statuses_for(paths, operation_ids, status_source):
    if status_source is not None:
        rows = status_source(list(operation_ids))
        return {str(row["operation_id"]): str(row["status"]).lower() for row in rows}
    rows = read_operation_statuses(paths.runner_db, operation_ids)
    return {row["operation_id"]: row["status"] for row in rows}


def _poll_ops(paths, rpc, workspaces, bound_s, poll_s):
    """Inspect until every tracked operation is terminal or bound_s elapses.

    The deadline starts at the first inspect, so a non-terminal operation is
    not stopped before that interval has passed.
    """
    if not any(_nonterminal(ws["ops"]) for ws in workspaces):
        return
    sock = socket_of(paths)
    deadline = None
    while True:
        for ws in workspaces:
            pending = [op["id"] for op in _nonterminal(ws["ops"])]
            if not pending:
                continue
            if socket_peer(sock) is None:
                raise ProtocolError(6, "socket is unserved during inspect")
            _apply_inspect(ws["ops"], rpc.inspect(_workspace_call(ws), pending))
        if not any(_nonterminal(ws["ops"]) for ws in workspaces):
            return
        now = time.monotonic()
        if deadline is None:
            deadline = now + bound_s
        if now >= deadline:
            return
        time.sleep(min(poll_s, max(0.0, deadline - now)))


def _refuse(paths, marker, workspaces, own_pid, stop_term_s):
    if own_pid:
        stop_pid(own_pid, stop_term_s, paths.proc_root)
        wait_unserved(socket_of(paths), stop_term_s)
    refused_at = utc_now()
    refused = []
    for ws in workspaces:
        for op in _nonterminal(ws["ops"]):
            refused.append({
                "workspace_id": ws["workspace_id"],
                "operation_id": op["id"],
                "status": op["status"],
                "dispatch_started": op["dispatch_started"],
                "docker_start_intent": op["docker_start_intent"],
                "refused_at": refused_at,
            })
    marker["refused"] = refused
    marker["study_runner_pid"] = None
    save_marker(paths.marker, marker)
    for item in refused:
        print(
            f"refused {item['workspace_id']} {item['operation_id']} status={item['status']} "
            f"dispatch_started={item['dispatch_started']} docker_start_intent={item['docker_start_intent']}",
            flush=True,
        )
    return 4


def _release_open(paths, rpc, workspaces):
    sock = socket_of(paths)
    for ws in workspaces:
        if socket_peer(sock) is None:
            raise ProtocolError(6, "socket is unserved during release")
        epoch = read_epoch(paths.runner_db, ws["workspace_id"])
        if epoch is None:
            epoch = int(ws["epoch"])
        rpc.release(_workspace_call(ws, epoch))
        append_jsonl(Path(ws["raw_output"]) / "attempts.jsonl", {
            "event": "released",
            "trial_id": ws["trial_id"],
            "workspace_id": ws["workspace_id"],
            "epoch": epoch,
            "invocation": ws["invocation"],
            "ts": utc_now(),
            "by": "recover",
        })


def _classify(paths, marker, readiness_s):
    """Return (case, popen_or_none, peer_pid_or_none). May start case (ii)."""
    launcher = marker.get("launcher")
    launch_alive = launcher and identity_alive(launcher, paths.proc_root, paths.boot_id_file)
    peer = socket_peer(socket_of(paths))
    if launch_alive and peer is None:
        # The gate may have opened immediately before the driver died.
        deadline = time.monotonic() + readiness_s
        while peer is None and identity_alive(launcher, paths.proc_root, paths.boot_id_file):
            if time.monotonic() >= deadline:
                stop_pid(launcher["pid"], readiness_s, paths.proc_root)
                break
            time.sleep(0.02)
            peer = socket_peer(socket_of(paths))
        peer = socket_peer(socket_of(paths))
    if peer is not None:
        config_copy = marker.get("config_copy")
        study_pid = marker.get("study_runner_pid")
        if (
            ((not launcher and study_pid and peer == int(study_pid)) or
             (launch_alive and os.getsid(peer) == launcher["pid"]))
            and config_copy
            and str(config_copy) in proc_argv(peer, paths.proc_root)
        ):
            return "i", None, peer
        try:
            same_binary = exe_sha256(peer, paths.proc_root) == marker["saved_binary_sha256"]
        except OSError:
            same_binary = False
        same_config = sha256_file(paths.runner_json) == marker["runner_json_sha256"]
        if same_binary and same_config and str(paths.runner_json) in proc_argv(peer, paths.proc_root):
            return "iii", None, peer
        print(f"unexpected socket server pid {peer}", flush=True)
        raise ProtocolError(6, f"unexpected socket server pid {peer}")
    tree = Path(marker["tree_binary"])
    if sha256_file(tree) != marker["tree_binary_sha256"]:
        raise ProtocolError(6, "tree binary sha256 does not match the marker")
    raw = Path(marker["raw_output"])
    dest = raw / "runner" / "runner.plain.json"
    write_plain_config(paths.runner_json, dest)
    proc, peer, config_arg = start_study_process(paths, marker, "plain", dest, readiness_s)
    marker["study_runner_pid"] = peer
    marker["mode"] = "plain"
    marker["config_copy"] = config_arg
    save_marker(paths.marker, marker)
    return "ii", proc, peer


def _open_study_workspaces(paths, marker):
    recorded = {(str(slot), str(workspace)) for slot, workspace in marker["leases"]}
    opened = []
    for row in read_open_workspaces(paths.runner_db):
        pair = (str(row["slot_id"]), str(row["workspace_id"]))
        if pair in recorded:
            continue
        prepare = find_prepare(
            marker["raw_output"],
            row["workspace_id"],
            row["tenant_id"],
            row["run_id"],
        )
        if prepare is None:
            print(f"open workspace has no prepare record: {row['workspace_id']}", flush=True)
            raise ProtocolError(5, f"open workspace has no prepare record: {row['workspace_id']}")
        opened.append({
            "workspace_id": row["workspace_id"],
            "tenant_id": row["tenant_id"],
            "run_id": row["run_id"],
            "epoch": int(row["epoch"]),
            "slot_id": row["slot_id"],
            "trial_id": prepare.get("trial_id"),
            "invocation": prepare.get("invocation"),
            "raw_output": marker["raw_output"],
            "ops": read_nonterminal_ops(paths.runner_db, row["workspace_id"]),
        })
    opened.sort(key=lambda item: item["workspace_id"])
    return opened


def _recover_locked(paths, marker, lock_fd, bound_s, rpc, status_source, readiness_s, stop_term_s, poll_s):
    refused = marker.get("refused")
    if refused:
        ids = [item["operation_id"] for item in refused]
        statuses = _statuses_for(paths, ids, status_source)
        pending = []
        for item in refused:
            status = statuses.get(str(item["operation_id"]), "unknown")
            if status not in TERMINAL:
                pending.append((item, status))
        if pending:
            for item, status in pending:
                print(
                    f"refused {item['workspace_id']} {item['operation_id']} status={status}",
                    flush=True,
                )
            return 4
    workspaces = _open_study_workspaces(paths, marker)
    case, proc, peer = _classify(paths, marker, readiness_s)
    own_pid = peer if case in ("i", "ii") else None
    try:
        if any(ws["ops"] for ws in workspaces):
            if rpc is None:
                rpc = NodeSettleRpc(socket_of(paths), paths.runner_json)
            _poll_ops(paths, rpc, workspaces, bound_s, poll_s)
            if any(_nonterminal(ws["ops"]) for ws in workspaces) and case in ("i", "ii"):
                # A failing Stop (reconciliation_required on a dispatch-gap
                # operation) is recorded and does not skip the other workspaces
                # or the second inspection. Non-terminal operations then take
                # the refusal path, which stops this runner.
                for ws in workspaces:
                    if not _nonterminal(ws["ops"]):
                        continue
                    if socket_peer(socket_of(paths)) is None:
                        print(f"stop failed {ws['workspace_id']}: socket is unserved during stop", flush=True)
                        continue
                    try:
                        rpc.stop(_workspace_call(ws))
                    except ProtocolError as exc:
                        print(f"stop failed {ws['workspace_id']}: {exc}", flush=True)
                _poll_ops(paths, rpc, workspaces, bound_s, poll_s)
            if any(_nonterminal(ws["ops"]) for ws in workspaces):
                if proc is not None:
                    stop_popen(proc, stop_term_s)
                    proc = None
                    own_pid = None
                return _refuse(paths, marker, workspaces, own_pid, stop_term_s)
        if workspaces:
            if rpc is None:
                rpc = NodeSettleRpc(socket_of(paths), paths.runner_json)
            raw = Path(marker["raw_output"])
            with (raw / "driver.lock").open("a+b") as journal_lock:
                try:
                    fcntl.flock(journal_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError as exc:
                    raise ProtocolError(2, "another driver holds <out>/driver.lock") from exc
                read_journal(raw / "attempts.jsonl", recover_tail=True, locked=True)
                _release_open(paths, rpc, workspaces)
        if case in ("i", "ii"):
            if proc is not None:
                stop_popen(proc, stop_term_s)
                proc = None
            elif own_pid:
                stop_pid(own_pid, stop_term_s, paths.proc_root)
            if not wait_unserved(socket_of(paths), stop_term_s):
                raise ProtocolError(6, "study runner still serves the socket")
            marker["study_runner_pid"] = None
            save_marker(paths.marker, marker)
            started = run_runner_sh(
                paths,
                ["start", "--restore-binary", marker["saved_binary"], "--sha256", marker["saved_binary_sha256"]],
                lock_fd,
            )
            if started.returncode != 0:
                detail = (started.stderr or started.stdout or "runner.sh start failed").strip()
                print(detail, flush=True)
                return 7
        problems = restore_problems(paths, marker)
        if problems:
            print("; ".join(problems), flush=True)
            return 7
        Path(paths.marker).unlink()
        return 0
    finally:
        if proc is not None:
            stop_popen(proc, stop_term_s)


def recover(paths=None, *, bound_s=INSPECT_BOUND_S, rpc=None, status_source=None,
            readiness_s=30.0, stop_term_s=10.0, poll_s=0.05):
    """Crash recovery. ``bound_s`` is a function argument only; the CLI has no such option."""
    paths = paths or StudyPaths()
    print(f"INSPECT_BOUND_S={INSPECT_BOUND_S}", flush=True)
    marker_path = Path(paths.marker)
    if not marker_path.exists():
        if runner_status_running(paths):
            return 0
        print("shared runner down without a study marker", flush=True)
        return 3
    marker = load_marker(marker_path)
    if identity_alive(marker["driver"], proc_root=paths.proc_root, boot_id_file=paths.boot_id_file):
        print(f"study in progress (driver {marker['driver']['pid']} alive)", flush=True)
        return 0
    pool = _load_pool_lock()
    try:
        lock_fd = pool.acquire(Path(paths.pool_lock), os.environ.get("HOLDFAST_POOL_FD"))
    except BlockingIOError:
        print("pool in use", flush=True)
        return 0
    except OSError as exc:
        if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
            print("pool in use", flush=True)
            return 0
        raise
    except ValueError as exc:
        # Refused description, unlinked lock, a foreign inherited flock on this
        # filesystem, or a delegated fd that does not name the lock.
        print(f"cannot take pool.lock: {exc}", flush=True)
        return 2
    try:
        try:
            return _recover_locked(
                paths, marker, lock_fd, bound_s, rpc, status_source, readiness_s, stop_term_s, poll_s,
            )
        except ProtocolError as exc:
            print(str(exc), flush=True)
            return exc.code
    finally:
        os.close(lock_fd)


def status_report(paths=None):
    paths = paths or StudyPaths()
    marker_path = Path(paths.marker)
    if not marker_path.exists():
        return {"marker": None, "driver_alive": None}
    marker = load_marker(marker_path)
    alive = identity_alive(marker["driver"], proc_root=paths.proc_root, boot_id_file=paths.boot_id_file)
    return {"marker": marker, "driver_alive": alive}


def build_tree_runner(tree_root, out_dir):
    tree_root = Path(tree_root)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    binary = out_dir / "holdfast-runner"
    env = os.environ.copy()
    # Go's work directory follows TMPDIR. The session default may be unset on disk;
    # keep the build inside out_dir instead of creating that shared directory.
    tmp = env.get("TMPDIR")
    if tmp and not Path(tmp).is_dir():
        local_tmp = out_dir / "go-tmp"
        local_tmp.mkdir(parents=True, exist_ok=True)
        env["TMPDIR"] = str(local_tmp)
    proc = subprocess.run(
        ["go", "build", "-trimpath", "-buildvcs=false", "-o", str(binary), "./cmd/holdfast-runner"],
        cwd=tree_root / "runner",
        capture_output=True,
        text=True,
        check=False,
        env=env,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "")[-4000:]
        raise RuntimeError(f"go build failed ({proc.returncode}): {detail}")
    return binary, sha256_file(binary)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Study-runner protocol for coding trials.")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("recover", help="Settle a crashed study and restore the shared runner.")
    sub.add_parser("status", help="Print the study marker and driver liveness.")
    build = sub.add_parser("build", help="Build the tree runner binary.")
    build.add_argument("tree_root")
    build.add_argument("out_dir")
    args = parser.parse_args(argv)
    if args.command == "recover":
        return recover()
    if args.command == "status":
        print(json.dumps(status_report(), indent=2))
        return 0
    if args.command == "build":
        path, digest = build_tree_runner(args.tree_root, args.out_dir)
        print(json.dumps({"path": str(path), "sha256": digest}))
        return 0
    return 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:
        sys.exit(0)
    except KeyboardInterrupt:
        sys.exit(130)
