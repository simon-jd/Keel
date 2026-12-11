"""Offline tests for the Holdfast agent loop. No harbor import."""
import asyncio
import copy
import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import holdfast_loop  # noqa: E402
from holdfast_loop import BASH_TOOL, SYSTEM_PROMPT, render_exec, run_loop, truncate_text  # noqa: E402


def action(content, calls=None, *, input_tokens=1, output_tokens=1, cost=0.0, call_id="c", latency_ms=1):
    body = {"role": "assistant", "content": content}
    if calls is not None:
        body["toolCalls"] = calls
    return {
        "action": body,
        "usage": {"input": input_tokens, "output": output_tokens},
        "accounting": {"costUsd": cost},
        "call_id": call_id,
        "latency_ms": latency_ms,
    }


class LoopTests(unittest.IsolatedAsyncioTestCase):
    def test_bash_tool_schema(self):
        self.assertEqual(BASH_TOOL["name"], "bash")
        self.assertEqual(BASH_TOOL["parameters"]["type"], "object")
        self.assertEqual(BASH_TOOL["parameters"]["required"], ["command"])
        self.assertIs(BASH_TOOL["parameters"]["additionalProperties"], False)
        self.assertEqual(BASH_TOOL["parameters"]["properties"]["command"]["type"], "string")
        timeout = BASH_TOOL["parameters"]["properties"]["timeout_sec"]
        self.assertEqual(timeout["type"], "integer")
        self.assertEqual(timeout["minimum"], 1)
        self.assertEqual(timeout["maximum"], 900)
        self.assertIn("Linux container", SYSTEM_PROMPT)
        self.assertIn("bash", SYSTEM_PROMPT.lower())
        # The step API caps each reply at 4096 output tokens, reasoning included.
        self.assertIn("4096 output tokens", SYSTEM_PROMPT)
        self.assertIn("smaller commands", SYSTEM_PROMPT)

    async def test_history_shape_across_three_steps(self):
        seen = []
        timeouts = []

        def step_fn(messages, tools):
            seen.append(copy.deepcopy(messages))
            self.assertEqual(tools, [BASH_TOOL])
            n = len(seen)
            if n < 3:
                call = {"id": f"call-{n}", "name": "bash", "args": {"command": f"echo {n}"}}
                if n == 2:
                    call["args"]["timeout_sec"] = 12
                return action(f"step {n}", [call], input_tokens=10 * n, output_tokens=n, cost=0.01 * n, call_id=f"id-{n}", latency_ms=n * 5)
            return action("done", input_tokens=3, output_tokens=4, cost=0.002, call_id="id-3", latency_ms=9)

        async def exec_fn(command, timeout_sec):
            timeouts.append((command, timeout_sec))
            return 0, f"out-{command}", f"err-{command}"

        partials = []
        result = await run_loop("do the task", exec_fn, step_fn, on_step=partials.append)
        self.assertEqual(result["stop_reason"], "completed")
        self.assertEqual(result["steps"], 3)
        self.assertEqual(result["tool_calls"], 2)
        self.assertIsNone(result["error"])
        self.assertEqual(len(seen), 3)
        self.assertEqual([m["role"] for m in seen[0]], ["system", "user"])
        self.assertEqual(seen[0][0]["content"], SYSTEM_PROMPT)
        self.assertEqual(seen[0][1]["content"], "do the task")
        self.assertEqual([m["role"] for m in seen[1]], ["system", "user", "assistant", "tool"])
        self.assertEqual(seen[1][2]["toolCalls"][0]["id"], "call-1")
        self.assertEqual(seen[1][3]["toolCallId"], "call-1")
        self.assertTrue(seen[1][3]["content"].startswith("exit_code: 0\n"))
        self.assertIn("out-echo 1", seen[1][3]["content"])
        self.assertIn("err-echo 1", seen[1][3]["content"])
        self.assertEqual([m["role"] for m in seen[2]], ["system", "user", "assistant", "tool", "assistant", "tool"])
        self.assertEqual(seen[2][4]["toolCalls"][0]["id"], "call-2")
        self.assertEqual(seen[2][5]["toolCallId"], "call-2")
        self.assertIn("toolCalls", seen[1][2])
        self.assertIn("toolCalls", seen[2][4])
        self.assertEqual(timeouts, [("echo 1", 180), ("echo 2", 12)])
        self.assertEqual(result["usage"], {"input": 10 + 20 + 3, "output": 1 + 2 + 4})
        self.assertAlmostEqual(result["cost_usd"], 0.01 + 0.02 + 0.002, places=9)
        self.assertEqual(result["trajectory"][0]["call_id"], "id-1")
        self.assertEqual(result["trajectory"][0]["latency_ms"], 5)
        self.assertEqual(result["trajectory"][0]["tool_names"], ["bash"])
        self.assertEqual(result["trajectory"][0]["exit_codes"], [0])
        self.assertFalse(result["trajectory"][0]["truncated"])
        self.assertEqual(result["trajectory"][2]["tool_names"], [])
        self.assertGreaterEqual(len(partials), 3)
        self.assertEqual(partials[-1]["stop_reason"], "completed")

    async def test_completion_on_no_tool_calls(self):
        def step_fn(messages, tools):
            return action("finished", [])

        async def exec_fn(command, timeout_sec):
            raise AssertionError("exec should not run")

        result = await run_loop("task", exec_fn, step_fn, max_steps=5)
        self.assertEqual(result["stop_reason"], "completed")
        self.assertEqual(result["steps"], 1)
        self.assertEqual(result["tool_calls"], 0)

        def step_missing(messages, tools):
            return action("finished")

        result = await run_loop("task", exec_fn, step_missing)
        self.assertEqual(result["stop_reason"], "completed")

    async def test_truncation_head_tail(self):
        limit = 100
        stdout = "H" * 7000 + "T" * 7000
        stderr = "E" * 80
        seen = []

        def step_fn(messages, tools):
            seen.append(copy.deepcopy(messages))
            if len(seen) == 1:
                return action("run", [{"id": "t1", "name": "bash", "args": {"command": "big"}}])
            return action("done")

        async def exec_fn(command, timeout_sec):
            return 7, stdout, stderr

        result = await run_loop("task", exec_fn, step_fn, output_limit=limit)
        raw = f"exit_code: 7\n{stdout}\n{stderr}"
        head = limit // 2
        tail = limit // 2
        omitted = len(raw) - head - tail
        expected = raw[:head] + f"[... {omitted} characters omitted ...]" + raw[-tail:]
        self.assertEqual(seen[1][3]["content"], expected)
        self.assertTrue(result["trajectory"][0]["truncated"])
        self.assertEqual(result["trajectory"][0]["exit_codes"], [7])
        self.assertLess(len(seen[1][3]["content"]), 131072)

    async def test_exec_exception_and_timeout(self):
        seen = []

        def step_fn(messages, tools):
            seen.append(copy.deepcopy(messages))
            if len(seen) == 1:
                return action("run", [
                    {"id": "boom", "name": "bash", "args": {"command": "boom"}},
                    {"id": "slow", "name": "bash", "args": {"command": "slow"}},
                ])
            return action("done")

        async def exec_fn(command, timeout_sec):
            if command == "boom":
                raise RuntimeError("disk failed")
            if command == "slow":
                raise TimeoutError("too slow")
            return 0, "", ""

        result = await run_loop("task", exec_fn, step_fn)
        self.assertEqual(result["stop_reason"], "completed")
        self.assertIsNone(result["error"])
        boom = seen[1][3]["content"]
        slow = seen[1][4]["content"]
        self.assertIn("disk failed", boom)
        self.assertNotIn("Traceback", boom)
        self.assertIn("timed out", slow.lower())
        self.assertEqual(result["trajectory"][0]["exit_codes"], [None, None])
        self.assertEqual(result["trajectory"][0]["tool_names"], ["bash", "bash"])

    async def test_unknown_tool_and_bad_args(self):
        seen = []

        def step_fn(messages, tools):
            seen.append(copy.deepcopy(messages))
            if len(seen) == 1:
                return action("run", [
                    {"id": "u1", "name": "python", "args": {}},
                    {"id": "b1", "name": "bash", "args": {"timeout_sec": 5}},
                    {"id": "b2", "name": "bash", "args": {"command": "ok", "extra": 1}},
                    {"id": "b3", "name": "bash", "args": {"command": "ok", "timeout_sec": 0}},
                    {"id": "b4", "name": "bash", "args": {"command": 3}},
                ])
            return action("done")

        async def exec_fn(command, timeout_sec):
            raise AssertionError("invalid calls must not exec")

        result = await run_loop("task", exec_fn, step_fn)
        self.assertEqual(result["stop_reason"], "completed")
        texts = [message["content"] for message in seen[1] if message["role"] == "tool"]
        self.assertEqual(len(texts), 5)
        self.assertIn("python", texts[0])
        self.assertTrue(all("error" in text.lower() for text in texts))
        self.assertEqual(result["tool_calls"], 5)

    async def test_max_steps(self):
        calls = {"n": 0}

        def step_fn(messages, tools):
            calls["n"] += 1
            return action("again", [{"id": f"c{calls['n']}", "name": "bash", "args": {"command": "true"}}])

        async def exec_fn(command, timeout_sec):
            return 0, "ok", ""

        partials = []
        result = await run_loop("task", exec_fn, step_fn, max_steps=3, on_step=partials.append)
        self.assertEqual(result["stop_reason"], "max_steps")
        self.assertEqual(result["steps"], 3)
        self.assertEqual(calls["n"], 3)
        self.assertEqual(result["tool_calls"], 3)
        self.assertEqual(partials[-1]["stop_reason"], "max_steps")
        self.assertEqual(len(partials), 3)

    async def test_step_error(self):
        def step_fn(messages, tools):
            raise RuntimeError("model exploded")

        async def exec_fn(command, timeout_sec):
            raise AssertionError("no exec")

        partials = []
        result = await run_loop("task", exec_fn, step_fn, on_step=partials.append)
        self.assertEqual(result["stop_reason"], "step_error")
        self.assertEqual(result["error"], "model exploded")
        self.assertNotIn("messages", result["error"])
        self.assertEqual(result["steps"], 0)
        self.assertTrue(partials)
        self.assertEqual(partials[-1]["error"], "model exploded")

    async def test_usage_and_cost_sums(self):
        prices = [(4, 5, 0.1), (2, 1, None), (6, 0, "nope")]
        index = {"n": 0}

        def step_fn(messages, tools):
            index["n"] += 1
            tokens_in, tokens_out, cost = prices[index["n"] - 1]
            response = action("x" if index["n"] < 3 else "done", [{"id": "a", "name": "bash", "args": {"command": "true"}}] if index["n"] < 3 else None, input_tokens=tokens_in, output_tokens=tokens_out, cost=0)
            if cost is None:
                response["accounting"] = {}
            elif cost == "nope":
                response["accounting"] = {"costUsd": "nope"}
            else:
                response["accounting"] = {"costUsd": cost}
            if index["n"] == 3:
                response["action"] = {"role": "assistant", "content": "done"}
            return response

        async def exec_fn(command, timeout_sec):
            return 0, "", ""

        result = await run_loop("task", exec_fn, step_fn)
        self.assertEqual(result["usage"], {"input": 12, "output": 6})
        self.assertAlmostEqual(result["cost_usd"], 0.1, places=9)

    async def test_history_limit(self):
        seen = []

        def step_fn(messages, tools):
            seen.append(len(messages))
            if len(seen) == 1:
                calls = [{"id": f"c{i}", "name": "bash", "args": {"command": "true"}} for i in range(509)]
                return action("many", calls)
            return action("one", [{"id": "last", "name": "bash", "args": {"command": "true"}}])

        async def exec_fn(command, timeout_sec):
            return 0, "ok", ""

        result = await run_loop("task", exec_fn, step_fn, max_steps=10)
        self.assertEqual(result["stop_reason"], "history_limit")
        self.assertEqual(seen, [2, 512])
        self.assertEqual(result["steps"], 2)
        self.assertTrue(all(count <= 512 for count in seen))

    async def test_history_byte_budget(self):
        budget = holdfast_loop.REQUEST_BUDGET_BYTES
        self.assertEqual(budget, 900_000)
        instruction = "task"
        output_limit = 16000
        command = "echo hi"
        chunk = "字" * 15000
        tools = [BASH_TOOL]
        sizes = []

        def body_bytes(messages):
            payload = json.dumps({"messages": messages, "tools": tools}, separators=(",", ":"), ensure_ascii=False)
            return len(payload.encode("utf-8"))

        def step_fn(messages, tools_arg):
            size = body_bytes(messages)
            sizes.append(size)
            self.assertLessEqual(size, budget)
            self.assertEqual(tools_arg, tools)
            call = {"id": f"c{len(sizes)}", "name": "bash", "args": {"command": command}}
            return action("run", [call])

        async def exec_fn(cmd, timeout_sec):
            self.assertEqual(cmd, command)
            return 0, chunk, ""

        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": instruction},
        ]
        predicted = 0
        stopped_size = None
        while predicted < 1000:
            size = body_bytes(messages)
            if len(messages) > 512 or size > budget:
                stopped_size = size
                break
            predicted += 1
            call = {"id": f"c{predicted}", "name": "bash", "args": {"command": command}}
            messages.append({"role": "assistant", "content": "run", "toolCalls": [call]})
            text, truncated = truncate_text(render_exec(0, chunk, ""), output_limit)
            self.assertFalse(truncated)
            messages.append({"role": "tool", "toolCallId": call["id"], "content": text})
        self.assertIsNotNone(stopped_size)
        self.assertGreater(stopped_size, budget)
        self.assertLessEqual(len(messages), 512)
        self.assertGreater(predicted, 0)

        result = await run_loop(
            instruction,
            exec_fn,
            step_fn,
            max_steps=1000,
            output_limit=output_limit,
        )
        self.assertEqual(result["stop_reason"], "history_limit")
        self.assertEqual(result["steps"], predicted)
        self.assertEqual(result["tool_calls"], predicted)
        self.assertIsNone(result["error"])
        self.assertEqual(len(sizes), predicted)
        self.assertTrue(all(size <= budget for size in sizes))

    async def test_step_error_code_is_recorded(self):
        def step_fn(messages, tools_arg):
            raise RuntimeError("HOLDFAST_REQUEST_FAILED")

        async def exec_fn(cmd, timeout_sec):
            raise AssertionError("no command runs")

        result = await run_loop("task", exec_fn, step_fn, error_code=lambda: "MODEL_FAILED")
        self.assertEqual(result["stop_reason"], "step_error")
        self.assertEqual(result["error"], "HOLDFAST_REQUEST_FAILED")
        self.assertEqual(result["step_error_code"], "MODEL_FAILED")
        plain = await run_loop("task", exec_fn, step_fn)
        self.assertIsNone(plain["step_error_code"])

    async def test_long_loop_clears_exchanges_before_each_step(self):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        adapters = Path(__file__).resolve().parents[3] / "services" / "bench-adapters"
        sys.path.insert(0, str(adapters))
        from holdfast_client import HoldfastClient

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length)
                self.server.total += len(body)
                self.server.calls += 1
                done = self.server.total > 33_000_000
                if done:
                    action = {"role": "assistant", "content": "done"}
                else:
                    action = {
                        "role": "assistant",
                        "content": "run",
                        "toolCalls": [{"id": f"c{self.server.calls}", "name": "bash", "args": {"command": "echo ok"}}],
                    }
                payload = json.dumps({
                    "action": action,
                    "usage": {"input": 1, "output": 1},
                    "accounting": {"costUsd": 0},
                    "call_id": f"c{self.server.calls}",
                    "latency_ms": 1,
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, fmt, *args):
                return

        class Server(ThreadingHTTPServer):
            allow_reuse_address = True
            daemon_threads = True

        server = Server(("127.0.0.1", 0), Handler)
        server.total = 0
        server.calls = 0
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = HoldfastClient(f"http://127.0.0.1:{server.server_address[1]}", "token", max_calls=1000)

            def step_fn(messages, tools):
                return holdfast_loop.bench_step(client, messages, tools)

            async def exec_fn(command, timeout_sec):
                return 0, "x" * 4000, ""

            result = await run_loop("task", exec_fn, step_fn, max_steps=400, output_limit=4000, error_code=lambda: holdfast_loop.step_error_code(client))
        finally:
            server.shutdown()
            server.server_close()
        self.assertGreater(server.total, 32_000_000)
        self.assertEqual(result["stop_reason"], "completed")
        self.assertNotIn("EXCHANGE_MEMORY_LIMIT", result.get("error") or "")
        self.assertEqual(len(client.exchanges), 1)
        self.assertLess(client.exchange_bytes, 32_000_000)

    async def test_error_code_reads_the_last_exchange_after_a_clear(self):
        import threading
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

        adapters = Path(__file__).resolve().parents[3] / "services" / "bench-adapters"
        if str(adapters) not in sys.path:
            sys.path.insert(0, str(adapters))
        from holdfast_client import HoldfastClient

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                payload = b'{"error":"INPUT_LIMIT"}'
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, fmt, *args):
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            client = HoldfastClient(f"http://127.0.0.1:{server.server_address[1]}", "token")
            client.exchanges = [{"response": {"error": "STALE"}}]
            client.exchange_bytes = 30_000_000
            with self.assertRaises(RuntimeError):
                holdfast_loop.bench_step(client, [{"role": "user", "content": "hi"}], [])
            self.assertEqual(holdfast_loop.step_error_code(client), "INPUT_LIMIT")
            self.assertEqual(len(client.exchanges), 1)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
