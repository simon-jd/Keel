#!/usr/bin/env python3
"""Bring up the one-trace Langfuse stack, run a command, and always tear it down.

Usage:
  trace_stack.py run -- <command> [args...]
  trace_stack.py down

The compose project is hfdev-b6-1. Secrets stay in process memory. Ports are
127.0.0.1:13000 (Langfuse) and 127.0.0.1:14317/14318 (OTLP).
"""

import argparse
import base64
import os
import secrets
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COMPOSE = ROOT / "infra" / "docker-compose.yml"
CONFIG = ROOT / "infra" / "otel-collector.trace.yaml"
PROJECT = "hfdev-b6-1"
SERVICES = (
    "langfuse-postgres",
    "redis",
    "clickhouse",
    "minio",
    "langfuse",
    "langfuse-worker",
    "collector",
)
LANGFUSE = "http://127.0.0.1:13000"
OTLP = "http://127.0.0.1:14318/v1/traces"


def stack_environment():
    """Fresh random values. Never written to a file and never printed."""
    token = secrets.token_hex
    public, secret = f"pk-lf-{token(16)}", f"sk-lf-{token(16)}"
    return {
        "HOLDFAST_POSTGRES_PASSWORD": token(24),
        "LANGFUSE_POSTGRES_PASSWORD": token(24),
        "LANGFUSE_SALT": token(24),
        "LANGFUSE_ENCRYPTION_KEY": token(32),
        "LANGFUSE_NEXTAUTH_SECRET": token(24),
        "CLICKHOUSE_PASSWORD": token(24),
        "REDIS_PASSWORD": token(24),
        "MINIO_ROOT_USER": "holdfast" + token(4),
        "MINIO_ROOT_PASSWORD": token(24),
        "LANGFUSE_INIT_ORG_ID": "holdfast-b61",
        "LANGFUSE_INIT_ORG_NAME": "holdfast-b61",
        "LANGFUSE_INIT_PROJECT_ID": "holdfast-b61",
        "LANGFUSE_INIT_PROJECT_NAME": "holdfast-b61",
        "LANGFUSE_INIT_PROJECT_PUBLIC_KEY": public,
        "LANGFUSE_INIT_PROJECT_SECRET_KEY": secret,
        "LANGFUSE_OTLP_AUTH_BASE64": base64.b64encode(f"{public}:{secret}".encode()).decode(),
        "OTEL_COLLECTOR_CONFIG": str(CONFIG),
        "LANGFUSE_PORT": "13000",
        "OTEL_GRPC_PORT": "14317",
        "OTEL_HTTP_PORT": "14318",
    }


def placeholder_environment():
    """Values compose will accept while tearing a stack down.

    Every interpolated port, secret and mount is a real value. "unused" is not a
    host port, and a failed interpolation used to skip `compose down`.
    """
    values = {name: "unused" for name in stack_environment()}
    values.update({
        "LANGFUSE_ENCRYPTION_KEY": "0" * 64,
        "OTEL_COLLECTOR_CONFIG": str(CONFIG),
        "LANGFUSE_PORT": "13000",
        "OTEL_GRPC_PORT": "14317",
        "OTEL_HTTP_PORT": "14318",
        "HOLDFAST_POSTGRES_PORT": "15432",
        "HOLDFAST_REDIS_PORT": "16379",
        "MINIO_PORT": "19000",
        "HOLDFAST_POSTGRES_PASSWORD": "unusedpass",
        "LANGFUSE_POSTGRES_PASSWORD": "unusedpass",
        "LANGFUSE_SALT": "unusedpass",
        "LANGFUSE_NEXTAUTH_SECRET": "unusedpass",
        "CLICKHOUSE_PASSWORD": "unusedpass",
        "REDIS_PASSWORD": "unusedpass",
        "MINIO_ROOT_USER": "holdfast",
        "MINIO_ROOT_PASSWORD": "unused-password",
    })
    return values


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


def compose(env, *args, check=True):
    result = subprocess.run(
        ["docker", "compose", "-p", PROJECT, "-f", str(COMPOSE), *args],
        env={**os.environ, **env},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    if result.returncode != 0:
        tail = "\n".join((result.stderr or "").splitlines()[-40:])
        if tail:
            print(tail, file=sys.stderr)
        if check:
            raise SystemExit(f"docker compose {args[0]} failed ({result.returncode})")
    return result.returncode


def project_containers():
    result = subprocess.run(
        ["docker", "ps", "-a", "--filter", "label=com.docker.compose.project=" + PROJECT, "-q"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if result.returncode != 0:
        detail = (result.stderr or "").strip() or "docker ps failed"
        print(detail, file=sys.stderr)
        return ["docker-ps-failed"]
    return [line for line in result.stdout.splitlines() if line.strip()]


def teardown(env):
    """Remove the project. Return 0 only when compose and the container list agree."""
    code = compose(env, "down", "--volumes", "--remove-orphans", check=False)
    left = project_containers()
    if left:
        print("hfdev-b6-1 containers still present after down: " + " ".join(left), file=sys.stderr)
    if code != 0 or left:
        return 1
    return 0


def gpu_lock_held():
    path = "/var/tmp/rtx4090.lock"
    if not os.path.exists(path):
        return False
    try:
        fd = os.open(path, os.O_RDWR)
    except OSError:
        return True
    try:
        import fcntl
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    finally:
        os.close(fd)


def port_busy(port):
    sock = socket.socket()
    try:
        # TIME-WAIT from the previous stack must not look like a listener.
        # A socket that is actually listening still makes this bind fail.
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
    except OSError:
        return True
    finally:
        sock.close()
    return False


def wait_healthy(timeout=300):
    deadline = time.monotonic() + timeout
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while time.monotonic() < deadline:
        try:
            with opener.open(LANGFUSE + "/api/public/health", timeout=2) as response:
                if response.status == 200 and otlp_ready():
                    return
        except OSError:
            pass
        time.sleep(1)
    raise SystemExit("langfuse health check timed out")


def otlp_ready():
    sock = socket.socket()
    sock.settimeout(1)
    try:
        sock.connect(("127.0.0.1", 14318))
        return True
    except OSError:
        return False
    finally:
        sock.close()


def down():
    return teardown(placeholder_environment())


def run(command):
    if command[:1] == ["--"]:
        command = command[1:]
    if not command:
        print("usage: trace_stack.py run -- <command>", file=sys.stderr)
        return 2
    try:
        delegated_pass_fds(os.environ)
    except ValueError as exc:
        print(f"refusing to start: {exc}", file=sys.stderr)
        return 2
    if gpu_lock_held() or any(port_busy(port) for port in (13000, 14317, 14318)):
        print("refusing to start: GPU lock held or ports 13000/14317/14318 are in use", file=sys.stderr)
        return 3
    env = stack_environment()
    started = False
    code = 1
    tear = 0
    try:
        started = True
        compose(env, "up", "-d", *SERVICES)
        wait_healthy()
        child_env, pass_fds = delegated_pass_fds(os.environ)
        child_env.update({
            "LANGFUSE_HOST": LANGFUSE,
            "LANGFUSE_BASE_URL": LANGFUSE,
            "LANGFUSE_PUBLIC_KEY": env["LANGFUSE_INIT_PROJECT_PUBLIC_KEY"],
            "LANGFUSE_SECRET_KEY": env["LANGFUSE_INIT_PROJECT_SECRET_KEY"],
            "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": OTLP,
        })
        proc = subprocess.Popen(command, env=child_env, close_fds=True, pass_fds=pass_fds)
        def stop_child(signum, _frame):
            proc.terminate()
        signal.signal(signal.SIGTERM, stop_child)
        signal.signal(signal.SIGINT, stop_child)
        code = proc.wait()
        if code < 0:
            code = 128 - code
    finally:
        if started:
            tear = teardown(env)
    if code != 0:
        return code
    return tear


def main(argv):
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    run_parser = sub.add_parser("run")
    run_parser.add_argument("command", nargs=argparse.REMAINDER)
    sub.add_parser("down")
    args = parser.parse_args(argv)
    if args.cmd == "down":
        return down()
    return run(args.command)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
