"""Offline tests for the local Anthropic proxy. No network except 127.0.0.1."""
import json
import os
import socket
import subprocess
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import anthropic_proxy  # noqa: E402


PRICES = {"input": 2.0, "output": 10.0, "cache_write": 2.5, "cache_read": 0.10}
KEY = "hf-proxy-test-key-9f3c2a7b6e1d"


def expected_cost(usage, prices=None):
    prices = prices or PRICES
    return (
        usage["input_tokens"] * prices["input"]
        + usage["cache_creation_input_tokens"] * prices["cache_write"]
        + usage["cache_read_input_tokens"] * prices["cache_read"]
        + usage["output_tokens"] * prices["output"]
    ) / 1_000_000


def sse(events):
    parts = []
    for name, payload in events:
        parts.append(f"event: {name}\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n")
    return "".join(parts).encode()


class UpstreamHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length)
        record = {
            "path": self.path,
            "body": body,
            "x-api-key": self.headers.get("x-api-key"),
            "authorization": self.headers.get("authorization"),
            "anthropic-version": self.headers.get("anthropic-version"),
            "anthropic-beta": self.headers.get("anthropic-beta"),
        }
        self.server.requests.append(record)
        self.server.responder(self, record)

    def log_message(self, fmt, *args):
        return


class Upstream(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, responder):
        self.responder = responder
        self.requests = []
        super().__init__(("127.0.0.1", 0), UpstreamHandler)


def json_response(status, payload, content_type="application/json"):
    def responder(handler, _record):
        data = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        handler.send_response(status)
        handler.send_header("Content-Type", content_type)
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)
    return responder


def usage_message(usage, extra=None):
    body = {"type": "message", "usage": usage}
    if extra:
        body.update(extra)
    return body


class ProxyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.id().replace(".", "_"))
        # Per-test directory under the system temp, cleaned in tearDown.
        import tempfile
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.servers = []
        self.procs = []
        os.environ["NO_PROXY"] = "127.0.0.1,localhost"
        os.environ["no_proxy"] = "127.0.0.1,localhost"

    def tearDown(self):
        for proc in self.procs:
            self._kill(proc)
        for server in self.servers:
            threading.Thread(target=server.shutdown, daemon=True).start()
        for server in self.servers:
            server.shutdown()
            server.server_close()
        self._td.cleanup()

    def _kill(self, proc):
        if proc.poll() is not None:
            return
        try:
            os.killpg(proc.pid, 15)
        except ProcessLookupError:
            return
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, 9)
            except ProcessLookupError:
                pass
            proc.wait(timeout=3)

    def _serve(self, server):
        self.servers.append(server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server.server_address[1]

    def _key_file(self, text=KEY):
        path = self.tmp / "key"
        path.write_text(text, encoding="utf-8")
        return path

    def _start_proxy(self, upstream, ledger=None, **kwargs):
        ledger = ledger or (self.tmp / "ledger.jsonl")
        options = dict(
            port=0,
            key_file=str(self._key_file()),
            ledger=str(ledger),
            budget_usd=60,
            trial_cap_usd=10,
            upstream=f"http://127.0.0.1:{upstream}",
            reserve_usd=1.0,
        )
        options.update(kwargs)
        server = anthropic_proxy.make_server(**options)
        return self._serve(server), ledger

    def _post(self, port, path, body, headers=None):
        data = json.dumps(body).encode()
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=data,
            headers={"content-type": "application/json", **(headers or {})},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=5) as response:
                return response.status, response.read()
        except urllib.error.HTTPError as error:
            return error.code, error.read()

    def _spend(self, port):
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/spend", timeout=5) as response:
            return json.loads(response.read().decode())

    def _ledger(self, path):
        if not path.exists():
            return []
        rows = []
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                rows.append(json.loads(line))
        return rows

    def test_key_injected_and_absent_from_outputs(self):
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 1, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        key_path = self._key_file(KEY + "\n")
        ledger = self.tmp / "ledger.jsonl"
        script = Path(anthropic_proxy.__file__).resolve()
        proc = subprocess.Popen(
            [
                sys.executable, str(script),
                "--port", "0",
                "--key-file", str(key_path),
                "--ledger", str(ledger),
                "--budget-usd", "60",
                "--trial-cap-usd", "10",
                "--upstream", f"http://127.0.0.1:{up_port}",
                "--effort", "medium",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        self.procs.append(proc)
        line = proc.stdout.readline().decode()
        self.assertTrue(line.startswith("PROXY_READY "), line)
        port = int(line.split()[1])
        status, _body = self._post(
            port,
            "/t/trial.key/v1/messages",
            {"model": "claude-sonnet-5-5", "messages": [{"role": "user", "content": "hi"}]},
            {"x-api-key": "client-sent-key-do-not-forward", "authorization": "Bearer client-token"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(upstream.requests), 1)
        seen = upstream.requests[0]
        self.assertEqual(seen["x-api-key"], KEY)
        self.assertIn(seen["authorization"], (None, ""))
        self.assertNotIn("client-sent-key-do-not-forward", seen["x-api-key"])
        spend = urllib.request.urlopen(f"http://127.0.0.1:{port}/spend", timeout=5).read().decode()
        self._kill(proc)
        try:
            out, err = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            out, err = b"", b""
        blob = line + out.decode(errors="replace") + err.decode(errors="replace")
        ledger_text = ledger.read_text(encoding="utf-8")
        self.assertNotIn(KEY, ledger_text)
        self.assertNotIn(KEY, blob)
        self.assertNotIn(KEY, spend)
        self.assertNotIn("client-sent-key-do-not-forward", ledger_text)

    def test_spend_omits_key(self):
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 2, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        port, _ledger = self._start_proxy(up_port)
        self._post(port, "/t/t1/v1/messages", {"model": "claude-sonnet-5-5", "messages": []})
        raw = urllib.request.urlopen(f"http://127.0.0.1:{port}/spend", timeout=5).read().decode()
        self.assertNotIn(KEY, raw)
        parsed = json.loads(raw)
        self.assertIn("global_usd", parsed)
        self.assertIn("t1", parsed["trials"])

    def test_rewrite_cache_control_and_effort(self):
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 1, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        port, _ledger = self._start_proxy(up_port, effort="medium")
        original = {
            "model": "claude-sonnet-5-5",
            "max_tokens": 128,
            "temperature": 1,
            "messages": [{"role": "user", "content": "hello", "extra": [1, 2, {"z": False}]}],
            "output_config": {"format": {"type": "text"}, "keep": True},
            "metadata": {"user": "abc"},
        }
        status, _body = self._post(port, "/t/trial.one/v1/messages", original)
        self.assertEqual(status, 200)
        forwarded = json.loads(upstream.requests[0]["body"].decode())
        self.assertEqual(forwarded["cache_control"], {"type": "ephemeral"})
        self.assertEqual(forwarded["output_config"]["effort"], "medium")
        self.assertEqual(forwarded["output_config"]["format"], {"type": "text"})
        self.assertIs(forwarded["output_config"]["keep"], True)
        rest = json.loads(json.dumps(forwarded))
        del rest["cache_control"]
        del rest["output_config"]["effort"]
        self.assertEqual(rest, original)

        custom = dict(original)
        custom["cache_control"] = {"type": "ephemeral", "scope": "keep"}
        self._post(port, "/t/trial.one/v1/v1/messages", custom)
        second = json.loads(upstream.requests[1]["body"].decode())
        self.assertEqual(second["cache_control"], {"type": "ephemeral", "scope": "keep"})
        self.assertEqual(upstream.requests[0]["path"], "/v1/messages")
        self.assertEqual(upstream.requests[1]["path"], "/v1/messages")
        self.assertEqual(upstream.requests[0]["anthropic-version"], "2023-06-01")

    def test_block_level_cache_control_is_not_given_a_top_level_breakpoint(self):
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 1, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        port, _ledger = self._start_proxy(up_port, effort="medium")
        bodies = [
            {
                "model": "claude-sonnet-5-5",
                "max_tokens": 64,
                "messages": [{
                    "role": "user",
                    "content": [{
                        "type": "text",
                        "text": "hello",
                        "cache_control": {"type": "ephemeral"},
                    }],
                }],
            },
            {
                "model": "claude-sonnet-5-5",
                "max_tokens": 64,
                "messages": [{"role": "user", "content": "hello"}],
                "system": [{
                    "type": "text",
                    "text": "system",
                    "cache_control": {"type": "ephemeral"},
                }],
            },
            {
                "model": "claude-sonnet-5-5",
                "max_tokens": 64,
                "messages": [{"role": "user", "content": "hello"}],
                "tools": [{
                    "name": "bash",
                    "input_schema": {"type": "object"},
                    "cache_control": {"type": "ephemeral"},
                }],
            },
        ]
        for index, original in enumerate(bodies):
            status, _body = self._post(port, f"/t/trial.block/v1/messages", original)
            self.assertEqual(status, 200)
            forwarded = json.loads(upstream.requests[index]["body"].decode())
            self.assertNotIn("cache_control", forwarded)
            self.assertEqual(forwarded["output_config"]["effort"], "medium")
            rest = json.loads(json.dumps(forwarded))
            del rest["output_config"]
            self.assertEqual(rest, original)

    def test_sse_passthrough_is_incremental(self):
        release = threading.Event()
        finished = threading.Event()
        late = {"value": False}

        def responder(handler, _record):
            try:
                handler.connection.setsockopt(__import__("socket").IPPROTO_TCP, __import__("socket").TCP_NODELAY, 1)
            except OSError:
                pass
            first = sse([
                ("message_start", {"type": "message_start", "message": {"usage": {
                    "input_tokens": 3, "output_tokens": 1,
                    "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
                }}}),
            ])
            rest = sse([
                ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}}),
                ("message_stop", {"type": "message_stop"}),
            ])
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Transfer-Encoding", "chunked")
            handler.end_headers()
            handler.wfile.write(f"{len(first):X}\r\n".encode("ascii") + first + b"\r\n")
            handler.wfile.flush()
            if not release.wait(3):
                late["value"] = True
            handler.wfile.write(f"{len(rest):X}\r\n".encode("ascii") + rest + b"\r\n")
            handler.wfile.write(b"0\r\n\r\n")
            handler.wfile.flush()
            finished.set()

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, _ledger = self._start_proxy(up_port)
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        body = json.dumps({"model": "claude-sonnet-5-5", "messages": [{"role": "user", "content": "x"}]}).encode()
        got = threading.Event()
        received = {"buf": b""}

        def reader():
            conn.request("POST", "/t/slow/v1/messages", body, {"content-type": "application/json"})
            response = conn.getresponse()
            buf = b""
            while b"message_start" not in buf:
                chunk = response.read(32)
                if not chunk:
                    break
                buf += chunk
            received["buf"] = buf
            got.set()
            received["rest"] = response.read()

        thread = threading.Thread(target=reader, daemon=True)
        thread.start()
        self.assertTrue(got.wait(4), "first SSE event was not delivered before the upstream finished")
        self.assertFalse(finished.is_set())
        self.assertIn(b"message_start", received["buf"])
        release.set()
        thread.join(4)
        self.assertFalse(late["value"])
        # The client can have the whole reply before the upstream thread gets to set the event.
        self.assertTrue(finished.wait(4))
        self.assertIn(b"message_stop", received.get("rest", b""))

    def test_sse_usage_and_cost(self):
        usage_start = {
            "input_tokens": 100,
            "cache_creation_input_tokens": 40,
            "cache_read_input_tokens": 10,
            "output_tokens": 1,
        }
        payload = sse([
            ("message_start", {"type": "message_start", "message": {"usage": usage_start}}),
            ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 5}}),
            ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {
                "output_tokens": 20, "cache_read_input_tokens": 25,
            }}),
            ("message_stop", {"type": "message_stop"}),
        ])

        def responder(handler, _record):
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Content-Length", str(len(payload)))
            handler.end_headers()
            handler.wfile.write(payload)

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port)
        status, raw = self._post(port, "/t/usage/v1/messages", {"model": "claude-sonnet-5-5", "stream": True})
        self.assertEqual(status, 200)
        self.assertIn(b"message_start", raw)
        self.assertTrue(raw.endswith(payload) or payload in raw)
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertEqual(len(ends), 1)
        usage = ends[0]["usage"]
        self.assertEqual(usage["input_tokens"], 100)
        self.assertEqual(usage["cache_creation_input_tokens"], 40)
        self.assertEqual(usage["cache_read_input_tokens"], 25)
        self.assertEqual(usage["output_tokens"], 20)
        self.assertAlmostEqual(ends[0]["cost_usd"], expected_cost(usage), places=9)
        self.assertEqual(ends[0]["status"], 200)
        self.assertEqual(ends[0]["trial"], "usage")
        self.assertEqual(ends[0]["stop_reason"], "tool_use")
        self.assertNotIn("incomplete", ends[0])
        spend = self._spend(port)
        self.assertAlmostEqual(spend["trials"]["usage"], ends[0]["cost_usd"], places=9)
        self.assertAlmostEqual(spend["global_usd"], ends[0]["cost_usd"], places=9)

    def test_json_usage(self):
        usage = {
            "input_tokens": 8,
            "output_tokens": 3,
            "cache_creation_input_tokens": 4,
            "cache_read_input_tokens": 5,
        }
        upstream = Upstream(json_response(200, usage_message(usage)))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port)
        status, raw = self._post(port, "/t/json-trial/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["usage"]["input_tokens"], 8)
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertEqual(len(ends), 1)
        self.assertEqual(ends[0]["usage"]["cache_creation_input_tokens"], 4)
        self.assertEqual(ends[0]["usage"]["cache_read_input_tokens"], 5)
        self.assertAlmostEqual(ends[0]["cost_usd"], expected_cost(usage), places=9)
        self.assertNotIn("incomplete", ends[0])
        spend = self._spend(port)
        self.assertAlmostEqual(spend["trials"]["json-trial"], ends[0]["cost_usd"], places=9)
        self.assertAlmostEqual(spend["global_usd"], ends[0]["cost_usd"], places=9)
        self.assertNotIn("stop_reason", ends[0])

    def test_json_refusal_stop_reason_is_recorded(self):
        usage = {"input_tokens": 4, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
        message = usage_message(usage, {"stop_reason": "refusal", "content": []})
        upstream = Upstream(json_response(200, message))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port)
        status, raw = self._post(port, "/t/refused/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw)["stop_reason"], "refusal")
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertEqual([row["stop_reason"] for row in ends], ["refusal"])

    def _replies(self, *replies):
        """An upstream that gives one (status, stop_reason) per request, and repeats the last one."""
        left = list(replies)

        def responder(handler, record):
            status, stop = left.pop(0) if len(left) > 1 else left[0]
            usage = {"input_tokens": 1, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
            payload = usage_message(usage, {"stop_reason": stop}) if status < 400 else {
                "type": "error", "error": {"type": "permission_error", "message": stop}}
            json_response(status, payload)(handler, record)

        return Upstream(responder)

    def _send(self, port, trial):
        status, raw = self._post(port, f"/t/{trial}/v1/messages", {"model": "claude-sonnet-5-5"})
        return status, json.loads(raw)

    def test_three_refusals_in_a_row_end_only_that_trial(self):
        upstream = self._replies((200, "refusal"), (200, "refusal"), (200, "end_turn"), (200, "refusal"))
        port, ledger = self._start_proxy(self._serve(upstream))
        for _ in range(6):
            self.assertEqual(self._send(port, "a")[0], 200)
        status, body = self._send(port, "a")
        self.assertEqual((status, body["error"]["message"]), (403, "REFUSAL_LIMIT"))
        self.assertEqual(len(upstream.requests), 6)
        self.assertEqual(self._send(port, "b")[0], 200)
        self.assertIsNone(self._spend(port)["halt"])
        self.assertFalse([row for row in self._ledger(ledger) if row["event"] == "halt"])
        again, _ = self._start_proxy(self._serve(self._replies((200, "end_turn"))), ledger=ledger)
        self.assertEqual(self._send(again, "a")[1]["error"]["message"], "REFUSAL_LIMIT")

    def test_an_account_block_stops_every_trial(self):
        for status, text in ((401, "key"), (403, "suspended"), (400, "Your credit balance is too low to access the API")):
            with self.subTest(status=status):
                upstream = self._replies((status, text))
                port, ledger = self._start_proxy(self._serve(upstream), ledger=self.tmp / f"ledger-{status}.jsonl")
                self.assertEqual(self._send(port, "a")[0], status)
                self.assertEqual(self._send(port, "b")[1]["error"]["message"], "HALTED")
                self.assertEqual(len(upstream.requests), 1)
                self.assertEqual(self._spend(port)["halt"], "ACCOUNT")
                halts = [row for row in self._ledger(ledger) if row["event"] == "halt"]
                self.assertEqual([(row["trial"], row["reason"], row["status"]) for row in halts], [("a", "ACCOUNT", status)])

    def test_other_api_errors_do_not_halt(self):
        upstream = self._replies((400, "bad request"), (429, "slow down"), (529, "overloaded"), (200, "end_turn"))
        port, _ledger = self._start_proxy(self._serve(upstream))
        self.assertEqual([self._send(port, "a")[0] for _ in range(4)], [400, 429, 529, 200])
        self.assertIsNone(self._spend(port)["halt"])

    def test_fifteen_refusals_stop_the_run(self):
        upstream = self._replies((200, "refusal"))
        port, _ledger = self._start_proxy(self._serve(upstream))
        for number in range(15):
            self.assertEqual(self._send(port, f"t{number // 3}")[0], 200)
        self.assertEqual(self._send(port, "fresh")[1]["error"]["message"], "HALTED")
        self.assertEqual(len(upstream.requests), 15)
        self.assertEqual(self._spend(port)["halt"], "REFUSALS")

    def test_trial_cap_refusal(self):
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 1, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, trial_cap_usd=0)
        status, raw = self._post(port, "/t/capped/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 403)
        body = json.loads(raw)
        self.assertEqual(body["error"]["type"], "permission_error")
        self.assertEqual(body["error"]["message"], "TRIAL_CAP")
        self.assertEqual(upstream.requests, [])
        refused = [row for row in self._ledger(ledger) if row["event"] == "refused"]
        self.assertEqual(len(refused), 1)
        self.assertEqual(refused[0]["trial"], "capped")
        self.assertNotIn("start", {row["event"] for row in self._ledger(ledger)})
        self.assertNotIn(KEY, ledger.read_text(encoding="utf-8"))

    def test_global_budget_refusal(self):
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 1, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, budget_usd=0.5, trial_cap_usd=100, reserve_usd=1.0)
        status, raw = self._post(port, "/t/global/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 403)
        body = json.loads(raw)
        self.assertEqual(body["error"]["type"], "permission_error")
        self.assertEqual(body["error"]["message"], "GLOBAL_BUDGET")
        self.assertEqual(upstream.requests, [])
        refused = [row for row in self._ledger(ledger) if row["event"] == "refused"]
        self.assertEqual(len(refused), 1)
        self.assertEqual(refused[0]["reason"] if "reason" in refused[0] else refused[0].get("message"), "GLOBAL_BUDGET")

    def test_ledger_replay(self):
        ledger = self.tmp / "replay.jsonl"
        rows = [
            {"event": "end", "id": "a", "trial": "t1", "status": 200, "usage": {
                "input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 0,
            }, "cost_usd": 0.5, "ts": "2026-12-09T00:00:00Z"},
            {"event": "start", "id": "b", "trial": "t2", "ts": "2026-12-09T00:00:01Z", "model": "claude-sonnet-5-5", "reserve_usd": 1.0},
            {"event": "start", "id": "c", "trial": "t1", "ts": "2026-12-09T00:00:02Z", "model": "claude-sonnet-5-5", "reserve_usd": 1.0},
            {"event": "end", "id": "c", "trial": "t1", "status": 200, "usage": {
                "input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 0,
            }, "cost_usd": 0.25, "ts": "2026-12-09T00:00:03Z"},
            {"event": "refused", "id": "d", "trial": "t3", "ts": "2026-12-09T00:00:04Z", "model": "claude-sonnet-5-5", "reason": "TRIAL_CAP"},
        ]
        ledger.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 0, "output_tokens": 0,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        port, _path = self._start_proxy(up_port, ledger=ledger)
        spend = self._spend(port)
        self.assertAlmostEqual(spend["global_usd"], 1.75, places=9)
        self.assertAlmostEqual(spend["trials"]["t1"], 0.75, places=9)
        self.assertAlmostEqual(spend["trials"]["t2"], 1.0, places=9)
        self.assertNotIn("t3", spend["trials"])

    def test_unpriced_model(self):
        upstream = Upstream(json_response(200, usage_message({
            "input_tokens": 1, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        })))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port)
        status, raw = self._post(port, "/t/price/v1/messages", {"model": "claude-unknown"})
        self.assertEqual(status, 400)
        body = json.loads(raw)
        self.assertEqual(body["type"], "error")
        self.assertEqual(body["error"]["type"], "proxy_error")
        self.assertEqual(body["error"]["message"], "UNPRICED_MODEL")
        self.assertEqual(upstream.requests, [])
        self.assertEqual(self._ledger(ledger), [])

    def test_unknown_path_404(self):
        upstream = Upstream(json_response(200, {"ok": True}))
        up_port = self._serve(upstream)
        port, _ledger = self._start_proxy(up_port)
        for path in ("/v1/messages", "/messages", "/t/bad!trial/v1/messages", "/nope"):
            status, raw = self._post(port, path, {"model": "claude-sonnet-5-5"})
            self.assertEqual(status, 404, path)
            self.assertEqual(json.loads(raw)["type"], "error")
        request = urllib.request.Request(f"http://127.0.0.1:{port}/spend")
        with urllib.request.urlopen(request, timeout=5) as response:
            self.assertEqual(response.status, 200)
        self.assertEqual(upstream.requests, [])

    def test_error_response_usage_is_zero(self):
        upstream = Upstream(json_response(500, usage_message({
            "input_tokens": 99, "output_tokens": 99,
            "cache_creation_input_tokens": 99, "cache_read_input_tokens": 99,
        })))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port)
        status, _raw = self._post(port, "/t/err/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 500)
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertEqual(len(ends), 1)
        self.assertEqual(ends[0]["usage"]["input_tokens"], 0)
        self.assertEqual(ends[0]["usage"]["output_tokens"], 0)
        self.assertEqual(ends[0]["cost_usd"], 0)
        self.assertEqual(ends[0]["status"], 500)
        self.assertNotIn("incomplete", ends[0])
        spend = self._spend(port)
        self.assertEqual(spend["global_usd"], 0)
        self.assertEqual(spend["trials"].get("err", 0), 0)

    def test_prices_file_override(self):
        prices = {"custom-model": {"input": 4, "output": 8, "cache_write": 1, "cache_read": 0.2}}
        path = self.tmp / "prices.json"
        path.write_text(json.dumps(prices), encoding="utf-8")
        usage = {
            "input_tokens": 1000, "output_tokens": 0,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        }
        upstream = Upstream(json_response(200, usage_message(usage)))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, prices=str(path))
        status, _raw = self._post(port, "/t/custom/v1/messages", {"model": "custom-model"})
        self.assertEqual(status, 200)
        # Built-in model remains priced when the file only adds a model.
        status, _raw = self._post(port, "/t/custom/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 200)
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertAlmostEqual(ends[0]["cost_usd"], expected_cost(usage, prices["custom-model"]), places=9)

    def test_finish_is_idempotent(self):
        ledger_path = self.tmp / "once.jsonl"
        ledger = anthropic_proxy.Ledger(str(ledger_path), 60, 10, 1)
        ticket = ledger.begin("idem", "claude-sonnet-5-5")
        usage = {
            "input_tokens": 10,
            "output_tokens": 10,
            "cache_creation_input_tokens": 0,
            "cache_read_input_tokens": 0,
        }
        cost = anthropic_proxy.compute_cost(usage, anthropic_proxy.DEFAULT_PRICES["claude-sonnet-5-5"])
        ticket["cost"] = cost
        ledger.finish(ticket, 200, usage)
        ticket["cost"] = Decimal("50")
        ledger.finish(ticket, 500, anthropic_proxy.zero_usage())
        ends = [row for row in self._ledger(ledger_path) if row["event"] == "end"]
        self.assertEqual(len(ends), 1)
        self.assertEqual(ends[0]["status"], 200)
        self.assertAlmostEqual(ends[0]["cost_usd"], float(cost), places=9)
        self.assertAlmostEqual(ledger.spend()["global_usd"], float(cost), places=9)
        self.assertAlmostEqual(ledger.spend()["trials"]["idem"], float(cost), places=9)

    def test_end_row_is_visible_when_the_response_completes(self):
        # A slow finish makes the old write-then-record order observable: the client
        # already has the body while the end row is still missing.
        original = anthropic_proxy.Ledger.finish

        def slow_finish(this, *args, **kwargs):
            time.sleep(0.25)
            return original(this, *args, **kwargs)

        anthropic_proxy.Ledger.finish = slow_finish
        try:
            usage = {
                "input_tokens": 8,
                "output_tokens": 3,
                "cache_creation_input_tokens": 0,
                "cache_read_input_tokens": 0,
            }
            upstream = Upstream(json_response(200, usage_message(usage)))
            up_port = self._serve(upstream)
            port, ledger = self._start_proxy(up_port)
            status, _raw = self._post(port, "/t/visible-json/v1/messages", {"model": "claude-sonnet-5-5"})
            self.assertEqual(status, 200)
            ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
            self.assertEqual(len(ends), 1)
            self.assertAlmostEqual(ends[0]["cost_usd"], expected_cost(usage), places=9)
            self.assertNotIn("incomplete", ends[0])
            spend = self._spend(port)
            self.assertAlmostEqual(spend["trials"]["visible-json"], ends[0]["cost_usd"], places=9)

            payload = sse([
                ("message_start", {"type": "message_start", "message": {"usage": usage}}),
                ("message_stop", {"type": "message_stop"}),
            ])

            def responder(handler, _record):
                handler.send_response(200)
                handler.send_header("Content-Type", "text/event-stream")
                handler.send_header("Content-Length", str(len(payload)))
                handler.end_headers()
                handler.wfile.write(payload)

            upstream2 = Upstream(responder)
            up_port2 = self._serve(upstream2)
            port2, ledger2 = self._start_proxy(up_port2, ledger=self.tmp / "ledger-sse.jsonl")
            status, raw = self._post(port2, "/t/visible-sse/v1/messages", {"model": "claude-sonnet-5-5", "stream": True})
            self.assertEqual(status, 200)
            self.assertIn(b"message_start", raw)
            ends = [row for row in self._ledger(ledger2) if row["event"] == "end"]
            self.assertEqual(len(ends), 1)
            self.assertAlmostEqual(ends[0]["cost_usd"], expected_cost(usage), places=9)
            self.assertNotIn("incomplete", ends[0])
        finally:
            anthropic_proxy.Ledger.finish = original

    def _wait_settled(self, port, ledger, timeout=5):
        deadline = time.monotonic() + timeout
        rows = []
        spend = None
        while True:
            rows = self._ledger(ledger)
            ends = [row for row in rows if row.get("event") == "end"]
            if ends:
                try:
                    spend = self._spend(port)
                except (urllib.error.URLError, TimeoutError, OSError):
                    spend = None
                if spend is not None and abs(spend["global_usd"] - ends[-1]["cost_usd"]) < 1e-9:
                    return rows, spend
            if time.monotonic() >= deadline:
                return rows, spend
            time.sleep(0.05)

    def _assert_partial_end(self, port, ledger, trial, usage, reserve):
        rows, spend = self._wait_settled(port, ledger, timeout=5)
        starts = [row for row in rows if row.get("event") == "start" and row.get("trial") == trial]
        ends = [row for row in rows if row.get("event") == "end" and row.get("trial") == trial]
        self.assertEqual(len(starts), 1, rows)
        self.assertEqual(len(ends), 1, rows)
        self.assertEqual(ends[0]["id"], starts[0]["id"])
        self.assertEqual(ends[0].get("incomplete"), True)
        self.assertEqual(ends[0]["status"], 200)
        for field in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"):
            self.assertEqual(ends[0]["usage"][field], usage[field])
        # The charge floor is the per-request worst-case reserve, which is above the configured floor
        # when max_tokens is missing (128000 output tokens).
        self.assertGreater(starts[0]["reserve_usd"], reserve)
        cost = max(expected_cost(usage), starts[0]["reserve_usd"])
        self.assertAlmostEqual(ends[0]["cost_usd"], cost, places=9)
        self.assertIsNotNone(spend)
        self.assertAlmostEqual(spend["global_usd"], cost, places=9)
        self.assertAlmostEqual(spend["trials"][trial], cost, places=9)

    def test_sse_client_close_keeps_partial_usage(self):
        for close in (False, True):
            with self.subTest(close=close):
                self._client_close(f"cut-client-{close}", close)

    def _client_close(self, trial, close):
        release = threading.Event()
        usage = {
            "input_tokens": 1000,
            "cache_creation_input_tokens": 200,
            "cache_read_input_tokens": 50,
            "output_tokens": 2,
        }
        reserve = 1.0

        def responder(handler, _record):
            try:
                handler.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            first = sse([("message_start", {"type": "message_start", "message": {"usage": usage}})])
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Transfer-Encoding", "chunked")
            if close:
                handler.send_header("Connection", "close")
            handler.end_headers()
            handler.wfile.write(f"{len(first):X}\r\n".encode("ascii") + first + b"\r\n")
            handler.wfile.flush()
            release.wait(10)

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, ledger=self.tmp / f"{trial}.jsonl", reserve_usd=reserve)
        body = json.dumps({"model": "claude-sonnet-5-5", "messages": [{"role": "user", "content": "x"}]}).encode()
        request = (
            f"POST /t/{trial}/v1/messages HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{port}\r\n"
            f"Content-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"Connection: close\r\n"
            f"\r\n"
        ).encode("ascii") + body
        sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            sock.sendall(request)
            buf = b""
            while b"message_start" not in buf:
                chunk = sock.recv(64)
                if not chunk:
                    break
                buf += chunk
            self.assertIn(b"message_start", buf)
            sock.shutdown(socket.SHUT_RDWR)
            sock.close()
            self._assert_partial_end(port, ledger, trial, usage, reserve)
        finally:
            release.set()
            try:
                sock.close()
            except OSError:
                pass

    def test_sse_upstream_drop_keeps_partial_usage(self):
        usage = {
            "input_tokens": 600_000,
            "cache_creation_input_tokens": 100,
            "cache_read_input_tokens": 50,
            "output_tokens": 3,
        }
        reserve = 1.0

        def responder(handler, _record):
            try:
                handler.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
            first = sse([("message_start", {"type": "message_start", "message": {"usage": usage}})])
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Transfer-Encoding", "chunked")
            handler.end_headers()
            handler.wfile.write(f"{len(first):X}\r\n".encode("ascii") + first + b"\r\n")
            handler.wfile.flush()
            handler.close_connection = True
            try:
                handler.connection.shutdown(socket.SHUT_WR)
            except OSError:
                pass

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, reserve_usd=reserve)
        try:
            self._post(port, "/t/cut-upstream/v1/messages", {"model": "claude-sonnet-5-5", "stream": True})
        except Exception:
            pass
        self._assert_partial_end(port, ledger, "cut-upstream", usage, reserve)

    def _prices(self):
        return anthropic_proxy.DEFAULT_PRICES["claude-sonnet-5-5"]

    def test_module_says_the_last_request_can_pass_the_trial_cap(self):
        text = Path(anthropic_proxy.__file__).read_text(encoding="utf-8")
        self.assertIn("last request", text)

    def test_missing_max_tokens_reserves_128000_output_tokens(self):
        usage = {
            "input_tokens": 1, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        }
        upstream = Upstream(json_response(200, usage_message(usage)))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, reserve_usd=0.01, budget_usd=60, trial_cap_usd=100)
        body = {"model": "claude-sonnet-5-5", "messages": [{"role": "user", "content": "pad"}]}
        status, _raw = self._post(port, "/t/reserve-missing/v1/messages", body)
        self.assertEqual(status, 200)
        explicit = dict(body)
        explicit["max_tokens"] = 128000
        status, _raw = self._post(port, "/t/reserve-explicit/v1/messages", explicit)
        self.assertEqual(status, 200)
        weird = dict(body)
        weird["max_tokens"] = True
        status, _raw = self._post(port, "/t/reserve-bool/v1/messages", weird)
        self.assertEqual(status, 200)
        starts = [row for row in self._ledger(ledger) if row["event"] == "start"]
        self.assertEqual(len(starts), 3)
        same = anthropic_proxy.request_reserve(Decimal("0.01"), None, 100, self._prices())
        self.assertGreater(same, Decimal("1.28"))
        for tokens in (128000, True, False, 0, -5):
            self.assertEqual(same, anthropic_proxy.request_reserve(Decimal("0.01"), tokens, 100, self._prices()))
        for index, tokens in enumerate((None, 128000, True)):
            outgoing = len(upstream.requests[index]["body"])
            expected = anthropic_proxy.request_reserve(Decimal("0.01"), tokens, outgoing, self._prices())
            self.assertAlmostEqual(starts[index]["reserve_usd"], float(expected), places=9)
            self.assertGreater(starts[index]["reserve_usd"], 1.28)

    def test_trial_cap_admits_the_request_that_crosses_the_cap(self):
        usage = {
            "input_tokens": 0, "output_tokens": 3000,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        }
        upstream = Upstream(json_response(200, usage_message(usage)))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, trial_cap_usd=0.01, budget_usd=60, reserve_usd=0.001)
        body = {"model": "claude-sonnet-5-5", "max_tokens": 3000}
        status, _raw = self._post(port, "/t/overshoot/v1/messages", body)
        self.assertEqual(status, 200)
        self.assertGreater(self._spend(port)["trials"]["overshoot"], 0.01)
        status, raw = self._post(port, "/t/overshoot/v1/messages", body)
        self.assertEqual(status, 403)
        self.assertEqual(json.loads(raw)["error"]["message"], "TRIAL_CAP")
        self.assertEqual(len(upstream.requests), 1)
        end = [row for row in self._ledger(ledger) if row["event"] == "end"][0]
        self.assertNotIn("incomplete", end)

    def test_four_inflight_bills_never_exceed_the_budget(self):
        ledger = self.tmp / "ledger.jsonl"
        prior = {
            "event": "end", "id": "prior", "trial": "prior", "status": 200,
            "usage": {"input_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0, "output_tokens": 0},
            "cost_usd": 56, "ts": "2026-12-09T00:00:00Z",
        }
        ledger.write_text(json.dumps(prior) + "\n", encoding="utf-8")
        release = threading.Event()
        usage = {
            "input_tokens": 2,
            "cache_creation_input_tokens": 100000,
            "cache_read_input_tokens": 0,
            "output_tokens": 128000,
        }

        def responder(handler, _record):
            release.wait(10)
            data = json.dumps(usage_message(usage)).encode()
            handler.send_response(200)
            handler.send_header("Content-Type", "application/json")
            handler.send_header("Content-Length", str(len(data)))
            handler.end_headers()
            handler.wfile.write(data)

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, _path = self._start_proxy(
            up_port, ledger=ledger, budget_usd=60, trial_cap_usd=100, reserve_usd=0.01,
        )
        body = {
            "model": "claude-sonnet-5-5",
            "max_tokens": 128000,
            "messages": [{"role": "user", "content": "x" * 120000}],
        }
        results = []
        lock = threading.Lock()

        def one(trial):
            try:
                status, _raw = self._post(port, f"/t/{trial}/v1/messages", body)
            except Exception as exc:
                status = type(exc).__name__
            with lock:
                results.append(status)

        threads = [threading.Thread(target=one, args=(f"fly-{index}",)) for index in range(4)]
        for thread in threads:
            thread.start()
        try:
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline and not (len(upstream.requests) >= 2 and len(results) >= 2):
                time.sleep(0.01)
            self.assertEqual(len(upstream.requests), 2, results)
            self.assertEqual(sorted(results), [403, 403])
        finally:
            release.set()
            for thread in threads:
                thread.join(timeout=8)
        self.assertEqual(sorted(results), [200, 200, 403, 403])
        spend = self._spend(port)
        self.assertLessEqual(spend["global_usd"], 60)
        self.assertGreater(spend["global_usd"], 56)
        self.assertEqual(len(upstream.requests), 2)
        refused = [row for row in self._ledger(ledger) if row["event"] == "refused"]
        self.assertEqual({row["reason"] for row in refused}, {"GLOBAL_BUDGET"})

    def test_drop_before_headers_charges_the_reserve(self):
        def responder(handler, _record):
            try:
                handler.connection.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            handler.close_connection = True

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, reserve_usd=0.01, budget_usd=60, trial_cap_usd=100)
        status, _raw = self._post(port, "/t/drop/v1/messages", {"model": "claude-sonnet-5-5", "max_tokens": 128000})
        self.assertEqual(status, 502)
        rows, spend = self._wait_settled(port, ledger)
        ends = [row for row in rows if row["event"] == "end"]
        starts = [row for row in rows if row["event"] == "start"]
        self.assertEqual(len(ends), 1)
        self.assertEqual(ends[0]["status"], 502)
        self.assertEqual(ends[0].get("incomplete"), True)
        self.assertAlmostEqual(ends[0]["cost_usd"], starts[0]["reserve_usd"], places=9)
        self.assertGreater(ends[0]["cost_usd"], 1.28)
        self.assertAlmostEqual(spend["global_usd"], ends[0]["cost_usd"], places=9)

    def test_connect_failure_is_free(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        closed = sock.getsockname()[1]
        sock.close()
        port, ledger = self._start_proxy(closed, reserve_usd=1.0, budget_usd=60, trial_cap_usd=100)
        status, _raw = self._post(port, "/t/noconnect/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 502)
        rows, spend = self._wait_settled(port, ledger)
        ends = [row for row in rows if row["event"] == "end"]
        starts = [row for row in rows if row["event"] == "start"]
        self.assertEqual(len(starts), 1)
        self.assertEqual(len(ends), 1)
        self.assertEqual(ends[0]["id"], starts[0]["id"])
        self.assertEqual(ends[0]["cost_usd"], 0)
        self.assertNotEqual(ends[0].get("incomplete"), True)
        self.assertEqual(spend["global_usd"], 0)

    def _response(self, port, path, body):
        data = json.dumps(body).encode()
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=data,
            headers={"content-type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, response.read(), response.headers
        except urllib.error.HTTPError as error:
            return error.code, error.read(), error.headers

    def test_explicit_529_is_free_and_forwards_retry_after(self):
        data = b'{"type":"error","error":{"type":"overloaded_error","message":"busy"}}'

        def responder(handler, _record):
            handler.send_response(529)
            handler.send_header("Content-Type", "application/json")
            handler.send_header("Content-Length", str(len(data)))
            handler.send_header("Retry-After", "7")
            handler.end_headers()
            handler.wfile.write(data)

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port)
        status, _raw, headers = self._response(port, "/t/over/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 529)
        self.assertEqual(headers.get("Retry-After"), "7")
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertEqual(ends[0]["status"], 529)
        self.assertEqual(ends[0]["cost_usd"], 0)
        self.assertNotEqual(ends[0].get("incomplete"), True)
        self.assertEqual(self._spend(port)["global_usd"], 0)

    def test_sse_forwards_retry_after(self):
        payload = sse([
            ("message_start", {"type": "message_start", "message": {"usage": {
                "input_tokens": 1, "output_tokens": 1,
                "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
            }}}),
            ("message_stop", {"type": "message_stop"}),
        ])

        def responder(handler, _record):
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Retry-After", "9")
            handler.send_header("Content-Length", str(len(payload)))
            handler.end_headers()
            handler.wfile.write(payload)

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port)
        status, _raw, headers = self._response(
            port, "/t/sse-retry/v1/messages", {"model": "claude-sonnet-5-5", "stream": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("Retry-After"), "9")
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertNotEqual(ends[0].get("incomplete"), True)

    def test_sse_without_message_stop_is_incomplete(self):
        usage = {
            "input_tokens": 4, "output_tokens": 2,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        }
        payload = sse([
            ("message_start", {"type": "message_start", "message": {"usage": usage}}),
            ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}}),
        ])

        def responder(handler, _record):
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Content-Length", str(len(payload)))
            handler.end_headers()
            handler.wfile.write(payload)

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, reserve_usd=0.01)
        status, _raw = self._post(port, "/t/no-stop/v1/messages", {"model": "claude-sonnet-5-5", "stream": True})
        self.assertEqual(status, 200)
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        starts = [row for row in self._ledger(ledger) if row["event"] == "start"]
        self.assertEqual(ends[0].get("incomplete"), True)
        self.assertAlmostEqual(ends[0]["cost_usd"], max(expected_cost(usage), starts[0]["reserve_usd"]), places=9)

    def test_sse_error_event_is_incomplete(self):
        usage = {
            "input_tokens": 4, "output_tokens": 1,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        }
        payload = sse([
            ("message_start", {"type": "message_start", "message": {"usage": usage}}),
            ("error", {"type": "error", "error": {"type": "api_error", "message": "boom"}}),
            ("message_stop", {"type": "message_stop"}),
        ])

        def responder(handler, _record):
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Content-Length", str(len(payload)))
            handler.end_headers()
            handler.wfile.write(payload)

        upstream = Upstream(responder)
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, reserve_usd=0.01)
        status, _raw = self._post(port, "/t/sse-error/v1/messages", {"model": "claude-sonnet-5-5", "stream": True})
        self.assertEqual(status, 200)
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        self.assertEqual(ends[0].get("incomplete"), True)
        self.assertGreaterEqual(ends[0]["cost_usd"], [row for row in self._ledger(ledger) if row["event"] == "start"][0]["reserve_usd"])

    def _finished_stream(self, trial, after):
        """One whole SSE reply, then `after(handler)` instead of a prompt end of body. The client hangs up on message_stop."""
        usage = {
            "input_tokens": 10, "output_tokens": 20,
            "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
        }
        payload = sse([
            ("message_start", {"type": "message_start", "message": {"usage": {**usage, "output_tokens": 1}}}),
            ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 20}}),
            ("message_stop", {"type": "message_stop"}),
        ])

        def responder(handler, _record):
            handler.send_response(200)
            handler.send_header("Content-Type", "text/event-stream")
            handler.send_header("Transfer-Encoding", "chunked")
            handler.end_headers()
            handler.wfile.write(f"{len(payload):X}\r\n".encode("ascii") + payload + b"\r\n")
            handler.wfile.flush()
            handler.close_connection = True
            after(handler)

        port, ledger = self._start_proxy(self._serve(Upstream(responder)), reserve_usd=0)
        body = json.dumps({"model": "claude-sonnet-5-5", "max_tokens": 4096, "stream": True}).encode()
        with socket.create_connection(("127.0.0.1", port), timeout=5) as sock:
            sock.sendall(
                f"POST /t/{trial}/v1/messages HTTP/1.1\r\nHost: x\r\nContent-Length: {len(body)}\r\n\r\n".encode("ascii") + body
            )
            got = b""
            while b'"message_stop"}' not in got:
                chunk = sock.recv(4096)
                self.assertTrue(chunk, got)
                got += chunk
        rows, _spend = self._wait_settled(port, ledger)
        end = [row for row in rows if row["event"] == "end"][0]
        self.assertNotIn("incomplete", end)
        self.assertEqual(end["stop_reason"], "end_turn")
        self.assertAlmostEqual(end["cost_usd"], expected_cost(usage), places=9)

    def test_a_pause_in_the_stream_does_not_cut_the_reply(self):
        # http.client drops its socket reference when the reply says Connection: close, as the real API does.
        usage = {"input_tokens": 10, "output_tokens": 20, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
        first = sse([("message_start", {"type": "message_start", "message": {"usage": {**usage, "output_tokens": 1}}})])
        rest = sse([
            ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 20}}),
            ("message_stop", {"type": "message_stop"}),
        ])

        for close in (False, True):
            def responder(handler, _record, close=close):
                handler.send_response(200)
                handler.send_header("Content-Type", "text/event-stream")
                handler.send_header("Transfer-Encoding", "chunked")
                if close:
                    handler.send_header("Connection", "close")
                handler.end_headers()
                for part in (first, rest):
                    handler.wfile.write(f"{len(part):X}\r\n".encode("ascii") + part + b"\r\n")
                    handler.wfile.flush()
                    time.sleep(0.6)
                handler.wfile.write(b"0\r\n\r\n")
                handler.close_connection = True

            with self.subTest(close=close):
                ledger = self.tmp / f"pause-{close}.jsonl"
                port, ledger = self._start_proxy(self._serve(Upstream(responder)), ledger=ledger, reserve_usd=0)
                status, raw = self._post(port, "/t/pause/v1/messages", {"model": "claude-sonnet-5-5", "max_tokens": 4096, "stream": True})
                self.assertEqual((status, raw), (200, first + rest))
                rows, _spend = self._wait_settled(port, ledger)
                end = [row for row in rows if row["event"] == "end"][0]
                self.assertNotIn("incomplete", end)
                self.assertAlmostEqual(end["cost_usd"], expected_cost(usage), places=9)

    def test_sse_client_close_after_message_stop_is_a_complete_reply(self):
        def late_end(handler):
            time.sleep(0.6)
            try:
                handler.wfile.write(b"0\r\n\r\n")
            except OSError:
                pass

        self._finished_stream("late-eof", late_end)

    def test_sse_cut_after_message_stop_is_a_complete_reply(self):
        self._finished_stream("cut-eof", lambda handler: handler.connection.shutdown(socket.SHUT_RDWR))

    def test_request_reserve_is_output_plus_body_plus_provider_tokens(self):
        # (4096 x 10 + (1000 + 2000) x 2.5) / 1e6
        self.assertEqual(anthropic_proxy.request_reserve(0, 4096, 1000, self._prices()), Decimal("0.04846"))

    def test_broken_replies_fill_the_budget_but_not_the_trial_cap(self):
        path = self.tmp / "ledger.jsonl"
        ledger = anthropic_proxy.Ledger(str(path), 60, 2.5, 0)
        usage = {**anthropic_proxy.zero_usage(), "output_tokens": 1000}
        for _ in range(5):
            ticket = ledger.begin("t", "m", Decimal("1.3"))
            self.assertNotIn("refused", ticket)
            ticket["cost"] = Decimal("1.3")
            ticket["known_cost"] = Decimal("0.01")
            ledger.finish(ticket, 502, usage, incomplete=True)
        self.assertEqual(ledger.global_usd, Decimal("6.5"))
        again = anthropic_proxy.Ledger(str(path), 60, 2.5, 0)
        for held in (ledger, again):
            self.assertEqual(held.global_usd, Decimal("6.5"))
            self.assertEqual(held.known["t"], Decimal("0.05"))
            self.assertNotIn("refused", held.begin("t", "m", Decimal("1.3")))
        # Real cost still reaches the cap.
        ticket = ledger.begin("t", "m", Decimal("1.3"))
        ticket["cost"] = Decimal("2.5")
        ledger.finish(ticket, 200, usage)
        self.assertEqual(ledger.begin("t", "m", Decimal("1.3")), {"refused": "TRIAL_CAP"})

    def test_a_dropped_call_records_its_known_cost(self):
        def responder(handler, _record):
            handler.connection.shutdown(socket.SHUT_RDWR)
            handler.close_connection = True

        port, ledger = self._start_proxy(self._serve(Upstream(responder)), reserve_usd=0, trial_cap_usd=2.5)
        for _ in range(3):
            status, _raw = self._post(port, "/t/drops/v1/messages", {"model": "claude-sonnet-5-5", "max_tokens": 128000})
            self.assertEqual(status, 502)
        rows, spend = self._wait_settled(port, ledger)
        ends = [row for row in rows if row["event"] == "end"]
        self.assertEqual([row["known_usd"] for row in ends], [0, 0, 0])
        self.assertGreater(spend["global_usd"], 3.8)

    def test_json_without_usage_is_incomplete(self):
        upstream = Upstream(json_response(200, {"type": "message", "content": []}))
        up_port = self._serve(upstream)
        port, ledger = self._start_proxy(up_port, reserve_usd=0.01)
        status, _raw = self._post(port, "/t/no-usage/v1/messages", {"model": "claude-sonnet-5-5"})
        self.assertEqual(status, 200)
        ends = [row for row in self._ledger(ledger) if row["event"] == "end"]
        starts = [row for row in self._ledger(ledger) if row["event"] == "start"]
        self.assertEqual(ends[0].get("incomplete"), True)
        self.assertAlmostEqual(ends[0]["cost_usd"], starts[0]["reserve_usd"], places=9)


if __name__ == "__main__":
    unittest.main()
