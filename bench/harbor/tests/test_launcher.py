"""End-to-end offline launcher test. Fake Anthropic upstream, local proxy, Holdfast C0."""
import json
import os
import signal
import subprocess
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "bench" / "harbor"))
sys.path.insert(0, str(ROOT / "services" / "bench-adapters"))

from holdfast_client import HoldfastClient  # noqa: E402
from holdfast_loop import BASH_TOOL  # noqa: E402


def sse(events):
    parts = []
    for name, payload in events:
        parts.append(f"event: {name}\ndata: {json.dumps(payload, separators=(',', ':'))}\n\n")
    return "".join(parts).encode()


TOOL_SSE = sse([
    ("message_start", {"type": "message_start", "message": {"id": "msg_1", "type": "message", "role": "assistant", "content": [], "usage": {
        "input_tokens": 15, "output_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
    }}}),
    ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {
        "type": "tool_use", "id": "toolu_1", "name": "bash", "input": {},
    }}),
    ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {
        "type": "input_json_delta", "partial_json": "{\"command\":\"echo hi\"}",
    }}),
    ("content_block_stop", {"type": "content_block_stop", "index": 0}),
    ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": None}, "usage": {"output_tokens": 8}}),
    ("message_stop", {"type": "message_stop"}),
])

TEXT_SSE = sse([
    ("message_start", {"type": "message_start", "message": {"usage": {
        "input_tokens": 20, "output_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0,
    }}}),
    ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": "all done"}}),
    ("content_block_stop", {"type": "content_block_stop", "index": 0}),
    ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 4}}),
    ("message_stop", {"type": "message_stop"}),
])


class FakeAnthropic(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        self.server.requests.append({
            "path": self.path,
            "body": raw,
            "headers": {key.lower(): value for key, value in self.headers.items()},
        })
        payload = TOOL_SSE if len(self.server.requests) == 1 else TEXT_SSE
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, fmt, *args):
        return


class FakeServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self):
        self.requests = []
        super().__init__(("127.0.0.1", 0), FakeAnthropic)


def read_ready(proc, prefix, timeout=90):
    box = {}

    def target():
        box["line"] = proc.stdout.readline()

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(timeout)
    if "line" not in box or not box["line"]:
        err = b""
        if proc.stderr:
            try:
                err = proc.stderr.read1(4000) if hasattr(proc.stderr, "read1") else b""
            except Exception:
                err = b""
        raise AssertionError(f"no {prefix} line (poll={proc.poll()} stderr={err!r})")
    line = box["line"].decode() if isinstance(box["line"], bytes) else box["line"]
    if not line.startswith(prefix):
        raise AssertionError(line)
    return int(line.split()[1])


class LauncherTests(unittest.TestCase):
    def setUp(self):
        import tempfile
        self.tmp = tempfile.TemporaryDirectory()
        self.procs = []
        self.servers = []
        self.addCleanup(self._stop)
        self.addCleanup(self.tmp.cleanup)

    def _stop(self):
        for proc in self.procs:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except ProcessLookupError:
                    continue
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    proc.wait(timeout=5)
            for stream in (proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
        for server in self.servers:
            server.shutdown()
            server.server_close()

    def _popen(self, args, env, cwd):
        proc = subprocess.Popen(
            args,
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )
        self.procs.append(proc)
        return proc

    def test_offline_two_steps(self):
        upstream = FakeServer()
        self.servers.append(upstream)
        threading.Thread(target=upstream.serve_forever, daemon=True).start()
        up_port = upstream.server_address[1]
        root = self.tmp.name
        key = "hf-launcher-key-00112233445566778899"
        key_path = Path(root) / "anthropic.key"
        key_path.write_text(key + "\n", encoding="utf-8")
        ledger = Path(root) / "ledger.jsonl"
        token = "t" * 40
        token_path = Path(root) / "token"
        token_path.write_text(token + "\n", encoding="utf-8")
        span_path = Path(root) / "spans.jsonl"
        env = os.environ.copy()
        for name in (
            "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy",
            "HOLDFAST_PII_ENDPOINT", "HOLDFAST_DATABASE_URL", "HOLDFAST_VLLM_TOKEN_FILE",
            "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        ):
            env.pop(name, None)
        env["NO_PROXY"] = "127.0.0.1,localhost"
        env["no_proxy"] = "127.0.0.1,localhost"
        proxy = self._popen(
            [
                sys.executable, str(ROOT / "bench" / "harbor" / "anthropic_proxy.py"),
                "--port", "0",
                "--key-file", str(key_path),
                "--ledger", str(ledger),
                "--budget-usd", "60",
                "--trial-cap-usd", "10",
                "--upstream", f"http://127.0.0.1:{up_port}",
                "--effort", "medium",
            ],
            env,
            ROOT,
        )
        proxy_port = read_ready(proxy, "PROXY_READY", timeout=20)
        server_env = dict(env)
        server_env["HOLDFAST_ANTHROPIC_ENDPOINT"] = f"http://127.0.0.1:{proxy_port}/t/test-trial/v1"
        server_env["HOLDFAST_API_PORT"] = "0"
        server_env["HOLDFAST_TOKEN_FILE"] = str(token_path)
        server_env["HOLDFAST_SPAN_FILE"] = str(span_path)
        server = self._popen(
            [str(ROOT / "node_modules" / ".bin" / "tsx"), "bench/harbor/holdfast_server.ts"],
            server_env,
            ROOT,
        )
        api_port = read_ready(server, "HOLDFAST_READY", timeout=90)
        client = HoldfastClient(
            f"http://127.0.0.1:{api_port}",
            token,
            temperature=1.0,
            max_tokens=4096,
            profile="C0",
        )
        messages = [
            {"role": "system", "content": "You are working in a Linux container."},
            {"role": "user", "content": "Print hi."},
        ]
        first = client.step(messages, [BASH_TOOL])
        self.assertIn("toolCalls", first["action"])
        self.assertGreaterEqual(len(first["action"]["toolCalls"]), 1)
        call = first["action"]["toolCalls"][0]
        self.assertEqual(call["name"], "bash")
        self.assertEqual(call["args"]["command"], "echo hi")
        messages = messages + [
            {"role": "assistant", "content": first["action"]["content"], "toolCalls": first["action"]["toolCalls"]},
            {"role": "tool", "toolCallId": call["id"], "content": "exit_code: 0\nhi\n"},
        ]
        second = client.step(messages, [BASH_TOOL])
        self.assertEqual(second["action"]["content"], "all done")
        self.assertEqual(second["action"].get("toolCalls") or [], [])
        self.assertGreaterEqual(len(upstream.requests), 2)
        for record in upstream.requests:
            self.assertEqual(record["headers"].get("x-api-key"), key)
            body = json.loads(record["body"].decode())
            self.assertEqual(body["model"], "claude-sonnet-5-5")
            self.assertEqual(body["temperature"], 1)
            self.assertEqual(body["cache_control"], {"type": "ephemeral"})
            self.assertNotIn(key, json.dumps(body))
        self.assertNotIn("proxy-holds-the-key", upstream.requests[0]["headers"].get("x-api-key", ""))
        rows = [json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines() if line.strip()]
        ends = [row for row in rows if row["event"] == "end" and row["trial"] == "test-trial"]
        self.assertEqual(len(ends), 2)
        self.assertTrue(all(row["status"] == 200 for row in ends))
        self.assertNotIn(key, ledger.read_text(encoding="utf-8"))
        self.assertGreater(api_port, 0)


if __name__ == "__main__":
    unittest.main()
