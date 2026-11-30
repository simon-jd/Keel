"""Local deployment and evidence readers. All shared calls run inside pool.lock."""

import hashlib
import json
import os
import signal
import socket
import sqlite3
import struct
import subprocess
import time
from pathlib import Path
from urllib.parse import quote

from campaign import digest, load, persist, syncdir

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = Path("/home/postedism/Desktop/holdfast-data/runner-deploy")
STORE = Path("/home/postedism/Desktop/holdfast-data/eval/cross-plane-faults")
LOCK = DEPLOY / "pool.lock"
RUNNER = ROOT / "runner/scripts/runner.sh"
JOURNAL = DEPLOY / "var/local/runner.db"
PG_IMAGE = "pgvector/pgvector:0.8.1-pg17"
DOCKER = "unix:///run/user/1000/holdfast-runner-docker.sock"
ROOTFUL = "unix:///var/run/docker.sock"


def run(argv, *, env=None, timeout=120, check=True, **kwargs):
    if str(argv[0]) == str(RUNNER):
        kwargs.setdefault("pass_fds", (int(os.environ["HOLDFAST_POOL_FD"]),))
    return subprocess.run(
        [str(arg) for arg in argv],
        cwd=ROOT,
        env=env,
        check=check,
        timeout=timeout,
        text=True,
        capture_output=True,
        **kwargs,
    )


def docker(host, *args, **kwargs):
    return run(["docker", "--host", host, *args], **kwargs)


def safe_config():
    with (DEPLOY / "var/local/runner.json").open() as stream:
        cfg = json.load(stream)
    if Path(cfg["journal_path"]).resolve() != JOURNAL or cfg["docker_host"] != DOCKER:
        raise ValueError("wrong deployment")
    return cfg


def serving(config):
    path = config["server"]["unix_socket"]
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(1)
        try:
            s.connect(path)
        except (FileNotFoundError, ConnectionRefusedError):
            return None
        pid, uid, _ = struct.unpack(
            "3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        )
        if uid != os.getuid():
            raise RuntimeError("unexpected runner peer")
    proc = Path("/proc") / str(pid)
    argv = (proc / "cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    if argv[:3] != [
        os.fsencode(DEPLOY / "bin/holdfast-runner"),
        b"-config",
        os.fsencode(DEPLOY / "var/local/runner.json"),
    ]:
        raise RuntimeError("unexpected runner command")
    arm = argv.index(b"-fault-file") if b"-fault-file" in argv else None
    return {
        "pid": pid,
        "ticks": ticks(pid),
        "sha256": digest(proc / "exe"),
        "socket": path,
        "fault_file": os.fsdecode(argv[arm + 1]) if arm is not None else None,
    }


def ticks(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
        return None if fields[0] == "Z" else fields[19]
    except FileNotFoundError:
        return None


def launcher(campaign, *args, **options):
    path = campaign.dir / "launcher"
    expected = campaign.manifest["launcher_sha256"]
    if tree_hash(path) != expected:
        raise ValueError("pinned deployment launcher changed")
    return run(
        [path / "runner.sh", *args],
        pass_fds=(int(os.environ["HOLDFAST_POOL_FD"]),),
        **options,
    )


def stop_owned(process):
    pid = process["pid"]
    if ticks(pid) != process["ticks"] or not process["ticks"]:
        return
    fd = os.pidfd_open(pid)
    try:
        if ticks(pid) != process["ticks"]:
            return
        for sig in (signal.SIGTERM, signal.SIGKILL):
            signal.pidfd_send_signal(fd, sig)
            end = time.monotonic() + 5
            while ticks(pid) == process["ticks"] and time.monotonic() < end:
                time.sleep(0.03)
            if ticks(pid) != process["ticks"]:
                return
        raise RuntimeError("owned process did not exit")
    finally:
        os.close(fd)


def workspace(cell):
    db = sqlite3.connect(JOURNAL.as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    try:
        db.execute("BEGIN")
        row = db.execute(
            "SELECT id,tenant_id,run_id,epoch,revision,active_operation,stopped,released,baseline_hash FROM workspaces WHERE id=?",
            (cell["workspace"],),
        ).fetchone()
        lease = db.execute(
            "SELECT slot_id,workspace_id,released FROM volume_leases WHERE workspace_id=?",
            (cell["workspace"],),
        ).fetchone()
        if row and (row["tenant_id"], row["run_id"]) != (
            cell["tenant"],
            cell["runner_run"],
        ):
            raise ValueError("workspace enrollment mismatch")
        operations = []
        for op in db.execute(
            """SELECT o.id,o.status,o.error,o.dispatch_started,o.docker_start_intent,o.job_id,o.result_json,o.receipt_json,l.container_id
             FROM operations o LEFT JOIN operation_logs l ON l.operation_id=o.id WHERE o.workspace_id=? ORDER BY o.id""",
            (cell["workspace"],),
        ):
            item = dict(op)
            for key in ("result_json", "receipt_json"):
                item[key] = json.loads(item[key]) if item[key] else None
            operations.append(item)
        return {
            "workspace": dict(row) if row else None,
            "lease": dict(lease) if lease else None,
            "operations": operations,
        }
    finally:
        db.close()


def tree_hash(directory):
    rows = []
    for path in sorted(directory.rglob("*")):
        if path.is_symlink():
            raise ValueError("unexpected source symlink")
        if path.is_file():
            name = os.fsencode(path.relative_to(directory))
            mode = b"true" if path.stat().st_mode & 0o111 else b"false"
            rows.append(
                str(len(name)).encode()
                + b":"
                + name
                + b":"
                + digest(path).encode()
                + b":"
                + mode
                + b"\n"
            )
    return hashlib.sha256(b"".join(rows)).hexdigest()


class Database:
    def __init__(self, campaign):
        self.c = campaign
        self.name = "hfdev-b1-2-" + campaign.id
        self.volume = self.name + "-pgdata"
        self.labels = [
            "--label",
            "project=holdfast",
            "--label",
            "holdfast.campaign=" + campaign.id,
        ]

    def container(self):
        out = docker(
            ROOTFUL,
            "container",
            "inspect",
            "--format",
            '{{json .Id}} {{json .Name}} {{json (index .Config.Labels "holdfast.campaign")}} {{json .Config.Image}} {{json .Mounts}}',
            self.name,
            check=False,
        )
        if out.returncode:
            if "no such" in out.stderr.lower():
                return None
            raise RuntimeError("cannot verify campaign PG")
        fields = out.stdout.strip().split(" ", 4)
        identity, name, campaign, image, mounts = map(json.loads, fields)
        if (
            name != "/" + self.name
            or campaign != self.c.id
            or image != PG_IMAGE
            or len(mounts) != 1
            or mounts[0].get("Name") != self.volume
            or mounts[0]["Destination"] != "/var/lib/postgresql/data"
        ):
            raise ValueError("PG container identity mismatch")
        saved = self.c.state["resources"].get("pg")
        if saved and saved != identity:
            raise ValueError("campaign PG container was replaced")
        return identity

    def has_volume(self):
        out = docker(
            ROOTFUL,
            "volume",
            "inspect",
            "--format",
            '{{index .Labels "holdfast.campaign"}}',
            self.volume,
            check=False,
        )
        if out.returncode:
            if "no such" in out.stderr.lower():
                return False
            raise RuntimeError("cannot verify campaign volume")
        if out.stdout.strip() != self.c.id:
            raise ValueError("PG volume identity mismatch")
        return True

    def start(self):
        self.c.intent("pg-create", name=self.name, volume=self.volume)
        if not self.has_volume():
            docker(ROOTFUL, "volume", "create", *self.labels, self.volume)
        access = self.c.dir / "pg-access"
        if not access.exists():
            persist(access, os.urandom(32).hex(), immutable=True)
        password = load(access)
        if not self.container():
            docker(
                ROOTFUL,
                "create",
                "--pull=never",
                "--name",
                self.name,
                *self.labels,
                "--memory",
                "512m",
                "--cpus",
                "1",
                "--publish",
                "127.0.0.1::5432",
                "--mount",
                "type=volume,source="
                + self.volume
                + ",target=/var/lib/postgresql/data",
                "--env",
                "POSTGRES_PASSWORD",
                PG_IMAGE,
                env={**os.environ, "POSTGRES_PASSWORD": password},
            )
        identity = self.container()
        self.c.update(resources={**self.c.state["resources"], "pg": identity})
        docker(ROOTFUL, "start", identity)
        self._ready(identity)
        self.sql(
            identity,
            "CREATE SCHEMA IF NOT EXISTS hf_measurement; "
            "CREATE TABLE IF NOT EXISTS hf_measurement.campaign(singleton boolean PRIMARY KEY CHECK(singleton), id uuid NOT NULL); "
            f"INSERT INTO hf_measurement.campaign VALUES (true,'{self.c.id}') ON CONFLICT DO NOTHING",
        )
        self.verify_identity(identity)
        self.c.update(resources={**self.c.state["resources"], "pg_initialized": True})
        return self.url(identity)

    @staticmethod
    def sql(identity, statement):
        return docker(
            ROOTFUL,
            "exec",
            identity,
            "psql",
            "-XAtq",
            "--set",
            "ON_ERROR_STOP=1",
            "-U",
            "postgres",
            "-d",
            "postgres",
            "-c",
            statement,
        ).stdout.strip()

    def verify_identity(self, identity):
        if (
            self.sql(identity, "SELECT id FROM hf_measurement.campaign WHERE singleton")
            != self.c.id
        ):
            raise ValueError("PG campaign schema does not match the manifest")

    @staticmethod
    def _ready(identity):
        end = time.monotonic() + 45
        # The image's temporary initialization server accepts Unix connections
        # before shutting down. Only the final server listens on loopback TCP.
        while docker(
            ROOTFUL,
            "exec",
            identity,
            "pg_isready",
            "-h",
            "127.0.0.1",
            "-U",
            "postgres",
            check=False,
        ).returncode:
            if time.monotonic() > end:
                raise RuntimeError("private PG readiness timeout")
            time.sleep(0.2)

    def reconnect(self):
        identity = self.container()
        if not identity or not self.has_volume():
            raise ValueError("original campaign PG is unavailable")
        docker(ROOTFUL, "start", identity)
        self._ready(identity)
        self.verify_identity(identity)
        return self.url(identity)

    def url(self, identity):
        password = load(self.c.dir / "pg-access")
        port = docker(ROOTFUL, "port", identity, "5432/tcp").stdout.strip()
        if not port.startswith("127.0.0.1:") or not port.split(":")[1].isdecimal():
            raise ValueError("PG port is not loopback")
        return (
            "postgresql://postgres:"
            + quote(password, safe="")
            + "@"
            + port
            + "/postgres"
        )

    def close(self):
        self.c.intent("pg-remove", name=self.name, volume=self.volume)
        identity = self.container()
        if identity:
            if self.c.state["resources"].get("pg_initialized"):
                self.reconnect()
            docker(ROOTFUL, "rm", "-f", identity)
        if self.has_volume():
            docker(ROOTFUL, "volume", "rm", self.volume)
        if self.container() or self.has_volume():
            raise RuntimeError("private PG resources remain")
        (self.c.dir / "pg-access").unlink(missing_ok=True)
        syncdir(self.c.dir)
