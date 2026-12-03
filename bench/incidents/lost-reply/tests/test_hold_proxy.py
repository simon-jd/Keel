"""hold_proxy.py against a stand-in upstream: pass-through, one withheld reply after the upstream committed, discard on
client close, and event logs without bodies, tokens or keys."""

import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PROXY = Path(__file__).resolve().parent.parent / "hold_proxy.py"
KEY = "ops_" + "c" * 40
TOKEN = "t" * 43


class Upstream:
    """Records every request it handled; POST /refresh-jobs answers 202 with a job, everything else 200."""

    def __init__(self):
        self.handled = []
        outer = self

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _reply(self):
                n = int(self.headers.get("content-length") or 0)
                body = json.loads(self.rfile.read(n)) if n else None
                outer.handled.append({"method": self.command, "path": self.path, "auth": self.headers.get("authorization"), "body": body})
                status, payload = (202, {"job_id": "job_1", "state": "PENDING", "idempotency_key": KEY}) if (self.command, self.path) == ("POST", "/refresh-jobs") else (200, {"job": None})
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = _reply
            do_POST = _reply

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def request(port, method, path, body=None, timeout=5.0):
    """Raw HTTP/1.1 request; returns (status, json) or raises socket.timeout when no reply comes."""
    data = json.dumps(body).encode() if body is not None else b""
    sock = socket.create_connection(("127.0.0.1", port), timeout=timeout)
    head = f"{method} {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\nConnection: close\r\n\r\n"
    sock.sendall(head.encode() + data)
    raw = b""
    try:
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            raw += chunk
            if b"\r\n\r\n" in raw:
                header, _, rest = raw.partition(b"\r\n\r\n")
                length = int(next((ln.split(b":")[1] for ln in header.split(b"\r\n") if ln.lower().startswith(b"content-length")), b"0"))
                if len(rest) >= length:
                    break
    finally:
        sock.close()
    header, _, rest = raw.partition(b"\r\n\r\n")
    return int(header.split(b" ")[1]), json.loads(rest)


class HoldProxyTest(unittest.TestCase):
    def setUp(self):
        self.upstream = Upstream()
        self.dir = tempfile.TemporaryDirectory()
        self.events = Path(self.dir.name) / "events.jsonl"
        self.proc = subprocess.Popen([sys.executable, "-I", "-B", str(PROXY), "--target", self.upstream.url, "--events", str(self.events)],
                                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env={"PATH": os.environ.get("PATH", "")})
        line = self.proc.stdout.readline().strip()
        self.assertTrue(line.startswith("LISTENING "), line)
        self.port = int(line.split()[1])

    def tearDown(self):
        self.proc.terminate()
        self.proc.wait(timeout=10)
        self.proc.stdout.close()
        self.proc.stderr.close()
        self.upstream.close()
        self.dir.cleanup()

    def log(self):
        return [json.loads(ln) for ln in self.events.read_text().splitlines()]

    def wait_for(self, event, seconds=5.0):
        deadline = time.time() + seconds
        while time.time() < deadline:
            found = [e for e in self.log() if e["event"] == event]
            if found:
                return found
            time.sleep(0.05)
        self.fail(f"no {event} event in {self.log()}")

    def test_pass_through_keeps_status_body_and_authorization(self):
        status, body = request(self.port, "GET", f"/refresh-jobs/by-key/{KEY}")
        self.assertEqual((status, body), (200, {"job": None}))
        self.assertEqual(self.upstream.handled[0]["auth"], f"Bearer {TOKEN}")
        self.assertEqual([e["route"] for e in self.log() if e["event"] == "forwarded"], ["GET /refresh-jobs/by-key"])

    def test_first_submit_is_committed_upstream_then_withheld_and_discarded_when_the_client_goes(self):
        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        data = json.dumps({"plan_id": "plan_1", "approval_id": "approval_1", "idempotency_key": KEY}).encode()
        sock.sendall(f"POST /refresh-jobs HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {TOKEN}\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n".encode() + data)
        held = self.wait_for("held")
        self.assertEqual(held[0]["job_id"], "job_1")
        self.assertEqual(held[0]["status"], 202)
        self.assertEqual([h["path"] for h in self.upstream.handled], ["/refresh-jobs"])
        sock.settimeout(1.0)
        with self.assertRaises(socket.timeout):
            sock.recv(1)
        sock.close()
        self.assertEqual(self.wait_for("discarded")[0]["reason"], "client_gone")
        status, body = request(self.port, "POST", "/refresh-jobs", {"plan_id": "plan_1", "approval_id": "approval_1", "idempotency_key": KEY})
        self.assertEqual((status, body["job_id"]), (202, "job_1"))
        self.assertEqual(len([e for e in self.log() if e["event"] == "held"]), 1)
        text = self.events.read_text()
        self.assertNotIn(KEY, text)
        self.assertNotIn(TOKEN, text)

    def test_only_loopback_listen_addresses(self):
        p = subprocess.run([sys.executable, "-I", "-B", str(PROXY), "--target", self.upstream.url, "--events", str(self.events), "--listen", "0.0.0.0:0"],
                           capture_output=True, text=True, timeout=30)
        self.assertNotEqual(p.returncode, 0)


if __name__ == "__main__":
    unittest.main()
