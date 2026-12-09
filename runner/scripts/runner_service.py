"""Manage the deployment's rootlesskit wrapper under its configured pool lock."""

import argparse
import hashlib
import json
import os
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlparse

SCRIPTS = Path(__file__).resolve().parent
# Isolated Python does not add the script directory to sys.path.
sys.path.insert(0, str(SCRIPTS))
from pool_lock import acquire

SHARED = Path("/home/postedism/Desktop/holdfast-data/runner-deploy")


def durable(path, value):
    raw = (json.dumps(value, sort_keys=True) + "\n").encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        try:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(stream.name, path)
        finally:
            Path(stream.name).unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def digest(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def ticks(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(") ", 1)[1].split()
        return None if fields[0] == "Z" else fields[19]
    except FileNotFoundError:
        return None


def peer(path):
    if not path.exists():
        return None
    if not stat.S_ISSOCK(path.lstat().st_mode):
        raise ValueError("configured socket path is not a socket")
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(1)
        try:
            client.connect(str(path))
        except (FileNotFoundError, ConnectionRefusedError):
            return None
        pid, uid, _ = struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != os.getuid():
            raise ValueError("runner socket belongs to a different user")
        return pid


def checked_process(pid, binary, config):
    if not ticks(pid):
        return False
    args = Path(f"/proc/{pid}/cmdline").read_bytes().rstrip(b"\0").split(b"\0")
    return os.fsencode(binary) in args and os.fsencode(config) in args


def stop(pidfile, sock, state, binary, config):
    pid = int(pidfile.read_text()) if pidfile.exists() else None
    live = peer(sock)
    if live and not checked_process(live, binary, config):
        raise ValueError("socket is serving a different deployment")
    if pid and ticks(pid):
        fd = os.pidfd_open(pid)
        try:
            if not checked_process(pid, binary, config):
                raise ValueError("pidfile does not name the enrolled wrapper")
            for sig, limit in ((signal.SIGTERM, 10), (signal.SIGKILL, 3)):
                if not ticks(pid):
                    break
                signal.pidfd_send_signal(fd, sig)
                end = time.monotonic() + limit
                while ticks(pid) and time.monotonic() < end:
                    time.sleep(0.05)
            if ticks(pid):
                raise ValueError("runner wrapper failed to exit")
        finally:
            os.close(fd)
    if peer(sock):
        raise ValueError("runner is still listening after wrapper shutdown")
    pidfile.unlink(missing_ok=True)
    sock.unlink(missing_ok=True)
    if state.exists():
        shutil.rmtree(state)


def supervise(args):
    waitfile, pidfile, *command = args
    child = subprocess.Popen(command, close_fds=True, stdin=subprocess.DEVNULL)
    durable(Path(pidfile), child.pid)
    status = child.wait()
    durable(Path(waitfile), {"wrapper_pid": child.pid, "status": status, "observed_ns": time.monotonic_ns()})
    return status if status >= 0 else 128 - status


def _loopback(url, *, schemes, path_ok):
    parsed = urlparse(url)
    if parsed.scheme not in schemes or parsed.hostname != "127.0.0.1" or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError(f"endpoint must use {schemes} on 127.0.0.1 without userinfo, query, or fragment")
    if not path_ok(parsed.path):
        raise ValueError("endpoint path is not accepted")
    return parsed


def traced_pair(args):
    """Both numeric-loopback endpoints, or neither. Never combined with a fault file."""
    otlp, pii = args.otlp_endpoint, args.pii_endpoint
    if bool(otlp) != bool(pii):
        raise ValueError("traced mode requires both otlp and pii endpoints")
    if otlp and args.fault_file:
        raise ValueError("traced mode cannot be combined with a fault file")
    if not otlp:
        return None
    _loopback(otlp, schemes={"http", "https"}, path_ok=lambda path: path.endswith("/v1/traces"))
    try:
        _loopback(pii, schemes={"http"}, path_ok=lambda path: path == "/redact")
    except ValueError as err:
        if urlparse(pii).path != "/redact":
            raise ValueError("pii endpoint path must be /redact") from err
        raise
    return otlp, pii


def _flag_value(argv, flag):
    try:
        index = list(argv).index(flag)
    except ValueError:
        return None
    if index + 1 >= len(argv) or not argv[index + 1]:
        return None
    return argv[index + 1]


def same_trace_mode(argv, args):
    """True when the live process was started with the same traced-mode pair."""
    otlp = _flag_value(argv, b"-otlp-traces-endpoint")
    pii = _flag_value(argv, b"-pii-endpoint")
    want_otlp = None if not args.otlp_endpoint else os.fsencode(args.otlp_endpoint)
    want_pii = None if not args.pii_endpoint else os.fsencode(args.pii_endpoint)
    return otlp == want_otlp and pii == want_pii


def trace_arguments(args):
    pair = traced_pair(args)
    if not pair:
        return []
    otlp, pii = pair
    return ["-otlp-traces-endpoint", otlp, "-pii-endpoint", pii]


def main():
    if sys.argv[1:2] == ["--wait-child"]:
        return supervise(sys.argv[2:])
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("start", "stop", "status"))
    parser.add_argument("--fault-file", type=Path)
    parser.add_argument("--wait-file", type=Path)
    parser.add_argument("--restore-binary", type=Path)
    parser.add_argument("--sha256")
    parser.add_argument("--otlp-endpoint")
    parser.add_argument("--pii-endpoint")
    args = parser.parse_args()
    if bool(args.fault_file) != bool(args.wait_file) or bool(args.restore_binary) != bool(args.sha256):
        parser.error("fault-file needs wait-file and restore-binary needs sha256")
    if args.action != "start" and (args.fault_file or args.restore_binary or args.otlp_endpoint or args.pii_endpoint):
        parser.error("launch options require start")
    if args.action == "start":
        traced_pair(args)
    deploy = Path(os.environ.get("HOLDFAST_RUNNER_DEPLOY", SHARED)).resolve(strict=True)
    local = deploy / "var/local"
    config = local / "runner.json"
    binary = deploy / "bin/holdfast-runner"
    runtime = Path(f"/run/user/{os.getuid()}") if deploy == SHARED else deploy / "runtime"
    state = runtime / "holdfast-runnerkit"
    pidfile = runtime / "holdfast-runner.wrapper.pid"

    def configured_socket():
        return Path(json.loads(config.read_text())["server"]["unix_socket"])

    if args.action == "status":
        sock = configured_socket()
        live = peer(sock)
        if live and checked_process(live, binary, config):
            print("holdfast runner: running", sock)
            return 0
        print("holdfast runner: stopped", file=sys.stderr)
        return 1
    fd = acquire(deploy / "pool.lock", os.environ.get("HOLDFAST_POOL_FD"))
    try:
        normal_build = args.action == "start" and deploy == SHARED and not args.restore_binary
        bootstrap = normal_build and not args.fault_file and not config.exists()
        if bootstrap:
            subprocess.run(["/usr/bin/python3", "-IB", SCRIPTS / "deploy-config.py"], check=True)
        sock = configured_socket()
        if args.action == "stop":
            stop(pidfile, sock, state, binary, config)
            return 0
        expected = args.sha256 if args.restore_binary else None
        live = peer(sock)
        if live:
            if not checked_process(live, binary, config):
                raise ValueError("socket belongs to another deployment")
            argv = Path(f"/proc/{live}/cmdline").read_bytes().split(b"\0")
            armed = b"-fault-file" in argv
            if armed != bool(args.fault_file) or (armed and os.fsencode(args.fault_file) not in argv):
                raise ValueError("stop the current mode before starting a different runner mode")
            if not same_trace_mode(argv, args):
                raise ValueError("stop the current mode before starting a different runner mode")
            if expected and digest(f"/proc/{live}/exe") != expected:
                raise ValueError("running binary differs from requested restore")
            print("holdfast runner: already running", sock)
            return 0
        stop(pidfile, sock, state, binary, config)
        runtime.mkdir(exist_ok=True, mode=0o700)
        binary.parent.mkdir(exist_ok=True)
        if args.restore_binary:
            if digest(args.restore_binary) != expected:
                raise ValueError("saved deployment binary digest mismatch")
            with tempfile.NamedTemporaryFile(dir=binary.parent, delete=False) as tmp:
                name = Path(tmp.name)
            try:
                shutil.copyfile(args.restore_binary, name)
                name.chmod(0o750)
                if digest(name) != expected:
                    raise ValueError("restored deployment binary digest mismatch")
                os.replace(name, binary)
            finally:
                name.unlink(missing_ok=True)
        else:
            if normal_build and not bootstrap:
                subprocess.run(["/usr/bin/python3", "-IB", SCRIPTS / "deploy-config.py"], check=True)
                sock = configured_socket()
                if peer(sock):
                    raise ValueError("configured socket is already serving a process")
            subprocess.run(
                ["go", "build", "-o", binary, "./cmd/holdfast-runner"], cwd=SCRIPTS.parent, check=True
            )
            expected = digest(binary)
        cmd = [
            "/usr/bin/rootlesskit",
            "--net=host",
            "--propagation=rslave",
            "--state-dir=" + str(state),
            str(binary),
            "-config",
            str(config),
        ]
        cmd.extend(trace_arguments(args))
        if args.fault_file:
            if not args.wait_file.is_absolute() or args.wait_file.exists():
                raise ValueError("need a unique absolute wait-status path")
            cmd.extend(["-allow-fault-injection", "-fault-file", str(args.fault_file)])
            cmd = [sys.executable, "-IB", __file__, "--wait-child", str(args.wait_file), str(pidfile), *cmd]
        env = os.environ.copy()
        for key in ("HOLDFAST_POOL_FD", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"):
            env.pop(key, None)
        if not args.fault_file:
            for key in ("CODEX_TAKEOVER_SESSION", "HOLDFAST_PROC_TAG"):
                env.pop(key, None)
        env.update(
            XDG_RUNTIME_DIR=f"/run/user/{os.getuid()}",
            FORGE_METRICS_LISTEN="127.0.0.1:18199" if deploy == SHARED else "127.0.0.1:0",
        )
        with (local / "runner.txt").open("ab") as log:
            child = subprocess.Popen(
                cmd,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=log,
                close_fds=True,
                start_new_session=True,
            )
        if not args.fault_file:
            durable(pidfile, child.pid)
        end = time.monotonic() + 30
        while time.monotonic() < end and child.poll() is None:
            live = peer(sock)
            if live and checked_process(live, binary, config) and digest(f"/proc/{live}/exe") == expected:
                print(
                    json.dumps(
                        {
                            "socket": str(sock),
                            "pid": live,
                            "start_ticks": ticks(live),
                            "sha256": expected,
                            "checkout": str(SCRIPTS.parent.parent),
                            "fault": bool(args.fault_file),
                        }
                    )
                )
                return 0
            time.sleep(0.1)
        stop(pidfile, sock, state, binary, config)
        raise RuntimeError("runner failed readiness; see deployment runner.txt")
    finally:
        os.close(fd)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
