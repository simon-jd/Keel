#!/usr/bin/env python3
"""Replace the deployment runner with a traced build, then always restore it.

Usage:
  trace_runner.py run -- <command> [args...]
  trace_runner.py stop
  trace_runner.py recover

The deployed binary and its sha256 are saved before the switch. A crash marker
under ~/Desktop/holdfast-data/trace-runner/ is written before the running
process is stopped. recover restores from that marker. runner.db is never
edited. A runner that is neither the saved normal binary nor this run's traced
process is left alone.
"""

import importlib.util
import json
import os
import shutil
import signal
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib import request as urlrequest

SCRIPTS = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS))
import runner_service

DEPLOY = Path("/home/postedism/Desktop/holdfast-data/runner-deploy")
DATA = Path("/home/postedism/Desktop/holdfast-data/trace-runner")
MARKER = DATA / "marker.json"
SAVED = DATA / "holdfast-runner.saved"
PII_LOG = DATA / "pii.jsonl"
BINARY = DEPLOY / "bin/holdfast-runner"
CONFIG = DEPLOY / "var/local/runner.json"


def atomic_write(path, payload):
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(payload, sort_keys=True) + "\n").encode()
    tmp = path.with_suffix(path.suffix + ".tmp")
    try:
        tmp.write_bytes(raw)
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def load_marker():
    if not MARKER.exists():
        return None
    return json.loads(MARKER.read_text())


def flag_value(argv, flag):
    try:
        index = list(argv).index(flag)
    except ValueError:
        return None
    if index + 1 >= len(argv) or not argv[index + 1]:
        return None
    return argv[index + 1]


def socket_path():
    return Path(json.loads(CONFIG.read_text())["server"]["unix_socket"])


def live_argv():
    if not CONFIG.exists():
        return None
    pid = runner_service.peer(socket_path())
    if not pid:
        return None
    if not runner_service.checked_process(pid, BINARY, CONFIG):
        return "stranger"
    return Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")


def classify(marker):
    argv = live_argv()
    if argv is None:
        return "down"
    if argv == "stranger" or b"-fault-file" in argv:
        return "stranger"
    otlp = flag_value(argv, b"-otlp-traces-endpoint")
    pii = flag_value(argv, b"-pii-endpoint")
    if otlp is None and pii is None:
        if marker and runner_service.digest(f"/proc/{runner_service.peer(socket_path())}/exe") != marker["sha256"]:
            return "stranger"
        return "normal"
    if marker and otlp == os.fsencode(marker["otlp"]) and pii == os.fsencode(marker["pii"]):
        return "traced"
    return "stranger"


def delegated_pass_fds(env):
    """Copy env and, when HOLDFAST_POOL_FD is set, keep that fd open in the child.

    The value must be an integer naming an open descriptor. An absent variable
    means this process was not given a delegated lock.
    """
    forwarded = dict(env)
    raw = forwarded.get("HOLDFAST_POOL_FD")
    if raw is None:
        return forwarded, ()
    try:
        fd = int(raw)
    except ValueError as exc:
        raise ValueError(f"HOLDFAST_POOL_FD is not an integer: {raw!r}") from exc
    try:
        os.fstat(fd)
    except OSError as exc:
        raise ValueError(f"HOLDFAST_POOL_FD does not name an open file descriptor: {exc}") from exc
    forwarded["HOLDFAST_POOL_FD"] = str(fd)
    return forwarded, (fd,)


def service(*args):
    try:
        env, pass_fds = delegated_pass_fds(os.environ)
    except ValueError as exc:
        raise SystemExit(f"refusing to start: {exc}")
    env["HOLDFAST_RUNNER_DEPLOY"] = str(DEPLOY)
    subprocess.run(
        ["/usr/bin/python3", "-B", str(SCRIPTS / "runner_service.py"), *args],
        cwd=SCRIPTS.parent,
        env=env,
        check=True,
        close_fds=True,
        pass_fds=pass_fds,
    )


def stop_child_process(process):
    if process is None:
        return
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
    else:
        process.wait()


def pii_helpers():
    path = SCRIPTS.parent.parent / "scripts" / "with_pii_sidecar.py"
    spec = importlib.util.spec_from_file_location("holdfast_with_pii_sidecar", path)
    if spec is None or spec.loader is None:
        raise SystemExit("refusing to start: with_pii_sidecar.py is missing")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def start_pii_sidecar():
    """Same uvicorn command line and health check as scripts/with_pii_sidecar.py."""
    helpers = pii_helpers()
    base = f"http://127.0.0.1:{helpers.free_port()}"
    port = base.rsplit(":", 1)[1]
    root = SCRIPTS.parent.parent
    sidecar_env = os.environ.copy()
    # The sidecar is not on the path to runner_service. Do not hand it a fd number
    # that close_fds will already have closed.
    sidecar_env.pop("HOLDFAST_POOL_FD", None)
    sidecar_env["PYTHONDONTWRITEBYTECODE"] = "1"
    process = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "services.pii.app:app", "--host", "127.0.0.1", "--port", port,
         "--workers", "1", "--loop", "asyncio", "--http", "h11", "--no-access-log", "--log-level", "warning"],
        cwd=root,
        env=sidecar_env,
    )
    try:
        helpers.wait_healthy(base + "/health", process)
    except BaseException:
        stop_child_process(process)
        raise
    return process, base + "/redact"


def restore_from_marker():
    marker = load_marker()
    if not marker:
        raise SystemExit("no trace-runner marker")
    kind = classify(marker)
    if kind == "stranger":
        raise SystemExit("refusing to stop an unrelated runner")
    if kind == "traced":
        service("stop")
        kind = classify(marker)
        if kind == "stranger":
            raise SystemExit("refusing to stop an unrelated runner")
    if kind != "normal":
        service("start", "--restore-binary", marker["saved"], "--sha256", marker["sha256"])
    if runner_service.digest(BINARY) != marker["sha256"]:
        raise SystemExit("restored binary sha256 mismatch")
    MARKER.unlink()


class _Proxy(BaseHTTPRequestHandler):
    upstream = ""
    log_path = PII_LOG
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def do_POST(self):
        if self.path != "/redact":
            self.send_error(404)
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        record = json.dumps({"ua": self.headers.get("User-Agent", ""), "body": body.decode("utf-8", "replace")})
        with self.log_path.open("a") as stream:
            stream.write(record + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        req = urlrequest.Request(self.upstream, data=body, headers={"content-type": "application/json"}, method="POST")
        try:
            with urlrequest.urlopen(req, timeout=1) as response:
                payload = response.read()
                status = response.status
                media = response.headers.get("Content-Type", "application/json")
        except OSError:
            self.send_error(502)
            return
        self.send_response(status)
        self.send_header("content-type", media)
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def start_proxy(upstream, log_path):
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text("")
    handler = type("RecordingProxy", (_Proxy,), {"upstream": upstream, "log_path": log_path})
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    return server, thread, f"http://127.0.0.1:{port}/redact"


def stop_proxy(server, thread):
    server.shutdown()
    thread.join(timeout=5)
    server.server_close()


def run(command):
    if command[:1] == ["--"]:
        command = command[1:]
    if not command:
        print("usage: trace_runner.py run -- <command>", file=sys.stderr)
        return 2
    try:
        delegated_pass_fds(os.environ)
    except ValueError as exc:
        print(f"refusing to start: {exc}", file=sys.stderr)
        return 2
    sidecar = None
    upstream = os.environ.get("HOLDFAST_TEST_PII_ENDPOINT")
    if not upstream:
        sidecar, upstream = start_pii_sidecar()
    try:
        return run_with_upstream(command, upstream)
    finally:
        stop_child_process(sidecar)


def run_with_upstream(command, upstream):
    marker = load_marker()
    kind = classify(marker)
    if kind == "stranger":
        raise SystemExit("refusing to stop an unrelated runner")
    if marker and kind != "normal":
        restore_from_marker()
        kind = classify(load_marker())
        if kind == "stranger":
            raise SystemExit("refusing to stop an unrelated runner")
    if not BINARY.is_file():
        raise SystemExit("deployment binary is missing")
    DATA.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(BINARY, SAVED)
    SAVED.chmod(0o750)
    sha = runner_service.digest(SAVED)
    if runner_service.digest(BINARY) != sha:
        raise SystemExit("saved binary sha256 mismatch")
    server, thread, pii = start_proxy(upstream, PII_LOG)
    otlp = os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "http://127.0.0.1:14318/v1/traces")
    written = False
    code = 1
    try:
        atomic_write(MARKER, {
            "saved": str(SAVED),
            "sha256": sha,
            "deploy": str(DEPLOY),
            "otlp": otlp,
            "pii": pii,
            "pii_log": str(PII_LOG),
            "worktree": str(SCRIPTS.parent.parent),
        })
        written = True
        if kind == "normal":
            service("stop")
        service("start", "--otlp-endpoint", otlp, "--pii-endpoint", pii)
        child_env, pass_fds = delegated_pass_fds(os.environ)
        child_env["HOLDFAST_PII_ENDPOINT"] = pii
        child_env["HOLDFAST_TRACE_PII_LOG"] = str(PII_LOG)
        child_env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"] = otlp
        proc = subprocess.Popen(command, env=child_env, close_fds=True, pass_fds=pass_fds)
        def stop_child(signum, _frame):
            proc.terminate()
        signal.signal(signal.SIGTERM, stop_child)
        signal.signal(signal.SIGINT, stop_child)
        code = proc.wait()
        if code < 0:
            code = 128 - code
    finally:
        try:
            if written:
                restore_from_marker()
        finally:
            stop_proxy(server, thread)
    return code


def main(argv):
    if not argv or argv[0] not in {"run", "stop", "recover"}:
        print("usage: trace_runner.py run -- <command> | stop | recover", file=sys.stderr)
        return 2
    if argv[0] == "run":
        return run(argv[1:])
    if argv[0] in {"stop", "recover"}:
        if len(argv) != 1:
            print("usage: trace_runner.py stop|recover", file=sys.stderr)
            return 2
        if not MARKER.exists():
            return 0
        restore_from_marker()
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
