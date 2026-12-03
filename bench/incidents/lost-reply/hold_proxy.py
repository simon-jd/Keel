#!/usr/bin/env python3
"""Reply-holding proxy for the lost-reply incident (spec-b task B4.1).

Sits between LakeBridge's ops MCP server (LB_BRIDGE_URL points here) and the Consumer Bridge. Every request is forwarded
unchanged. The first request matching --hold (default "POST /refresh-jobs") is forwarded too and Bridge's reply is read in
full, so Bridge has committed the job; that reply is then withheld: nothing is written back, the connection is kept open
until the client goes away (the harness and its MCP child are SIGKILLed), and the reply is discarded. Later requests,
including the by-key lookup of the restarted control process, pass through.

Standard library only; LakeBridge's tree is not touched. Events are appended as JSON lines to --events (route classes
and status codes only: no request bodies, no Authorization header, no idempotency keys).

usage: hold_proxy.py --target http://127.0.0.1:<bridge-port> --events <file> [--listen 127.0.0.1:0] [--hold "POST /refresh-jobs"]
Prints "LISTENING <port>" on stdout once it accepts connections. SIGTERM stops it.
"""

import argparse
import http.client
import json
import re
import select
import signal
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

FORWARDED_HEADERS = ("authorization", "content-type", "accept")
ROUTES = [
    ("GET", re.compile(r"^/refresh-jobs/by-key/[^/]+$"), "GET /refresh-jobs/by-key"),
    ("GET", re.compile(r"^/refresh-jobs/[^/]+$"), "GET /refresh-jobs/:id"),
    ("POST", re.compile(r"^/refresh-plans/[^/]+/approvals$"), "POST /refresh-plans/:id/approvals"),
    ("GET", re.compile(r"^/refresh-plans/[^/]+$"), "GET /refresh-plans/:id"),
    ("GET", re.compile(r"^/comparisons/[^/]+$"), "GET /comparisons/:id"),
    ("GET", re.compile(r"^/(releases|runs|consumers)/.*$"), None),
]


def route_of(method, path):
    for verb, pattern, name in ROUTES:
        match = pattern.match(path)
        if verb == method and match:
            return name or f"{method} /{match.group(1)}/..."
    return f"{method} {path}"


class State:
    def __init__(self, target, events, hold):
        parts = urlsplit(target)
        if parts.scheme != "http" or not parts.hostname:
            raise SystemExit("hold_proxy: --target must be an http:// URL")
        self.host, self.port = parts.hostname, parts.port or 80
        self.events = events
        self.hold_method, self.hold_path = hold.split(" ", 1)
        self.holds_left = 1
        self.lock = threading.Lock()
        self.stopping = threading.Event()
        self.seq = 0

    def log(self, **event):
        with self.lock:
            self.seq += 1
            now_ms = time.time_ns() // 1_000_000  # one clock reading for the seconds and the milliseconds
            at = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now_ms // 1000)) + f".{now_ms % 1000:03d}Z"
            line = json.dumps({"seq": self.seq, "at": at, **event})
            with open(self.events, "a", encoding="utf-8") as out:
                out.write(line + "\n")
                out.flush()

    def take_hold(self, method, path):
        with self.lock:
            if self.holds_left > 0 and method == self.hold_method and path == self.hold_path:
                self.holds_left -= 1
                return True
            return False


def make_handler(state):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):  # silence the default stderr access log
            pass

        def _forward(self):
            path = urlsplit(self.path).path
            route = route_of(self.command, path)
            length = int(self.headers.get("content-length") or 0)
            body = self.rfile.read(length) if length else None
            hold = state.take_hold(self.command, path)
            headers = {k: v for k, v in self.headers.items() if k.lower() in FORWARDED_HEADERS}
            try:
                upstream = http.client.HTTPConnection(state.host, state.port, timeout=60)
                upstream.request(self.command, self.path, body=body, headers=headers)
                reply = upstream.getresponse()
                payload = reply.read()
                status, ctype = reply.status, reply.getheader("content-type", "application/json")
                upstream.close()
            except OSError as error:
                state.log(event="upstream_error", route=route, error=type(error).__name__)
                self.send_response(502)
                self.send_header("content-type", "application/json")
                data = b'{"error":{"code":"UNAVAILABLE","message":"hold_proxy: upstream unreachable"}}'
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            if hold:
                job_id = state_ = None
                try:
                    parsed = json.loads(payload)
                    job_id, state_ = parsed.get("job_id"), parsed.get("state")
                except (ValueError, AttributeError):
                    pass
                state.log(event="held", route=route, status=status, job_id=job_id, job_state=state_)
                self._hold()
                return
            state.log(event="forwarded", route=route, status=status)
            self.send_response(status)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def _hold(self):
            """Write nothing. Wait until the client closes the connection (or the proxy stops), then drop the reply."""
            conn = self.connection
            reason = "proxy_stopped"
            while not state.stopping.is_set():
                readable, _, _ = select.select([conn], [], [], 0.2)
                if not readable:
                    continue
                try:
                    if conn.recv(1, socket.MSG_PEEK) == b"":
                        reason = "client_gone"
                        break
                except OSError:
                    reason = "client_gone"
                    break
                time.sleep(0.05)
            state.log(event="discarded", reason=reason)
            self.close_connection = True

        do_GET = _forward
        do_POST = _forward
        do_PUT = _forward
        do_DELETE = _forward

    return Handler


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--target", required=True)
    parser.add_argument("--events", required=True)
    parser.add_argument("--listen", default="127.0.0.1:0")
    parser.add_argument("--hold", default="POST /refresh-jobs")
    args = parser.parse_args(argv)
    host, port = args.listen.rsplit(":", 1)
    if host not in ("127.0.0.1", "localhost"):
        raise SystemExit("hold_proxy: listen on loopback only")
    state = State(args.target, args.events, args.hold)
    server = ThreadingHTTPServer((host, int(port)), make_handler(state))
    server.daemon_threads = True

    def stop(*_):
        state.stopping.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    state.log(event="listening", port=server.server_address[1], hold=args.hold)
    print(f"LISTENING {server.server_address[1]}", flush=True)
    server.serve_forever(poll_interval=0.2)
    server.server_close()
    state.log(event="stopped")


if __name__ == "__main__":
    main(sys.argv[1:])
