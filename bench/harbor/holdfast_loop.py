"""Holdfast step loop for a Harbor trial. Stdlib only; the environment executes commands."""
import asyncio
import json

# Step API: at most 512 messages, and each message content at most 131072 characters.
# 900_000 leaves room under the step API's 1_000_000 byte body limit for the client's own fields.
MESSAGE_LIMIT = 512
CONTENT_LIMIT = 131072
REQUEST_BUDGET_BYTES = 900_000

BASH_TOOL = {
    "name": "bash",
    "description": "Run a non-interactive bash command in the task working directory.",
    "parameters": {
        "type": "object",
        "properties": {
            "command": {"type": "string"},
            "timeout_sec": {"type": "integer", "minimum": 1, "maximum": 900},
        },
        "required": ["command"],
        "additionalProperties": False,
    },
}

SYSTEM_PROMPT = (
    "You are working in a Linux container on the task below. "
    "Use the bash tool to run commands. Each call is non-interactive and starts a fresh shell "
    "in the task's working directory; use files for state. "
    "Each of your replies, including any reasoning, is limited to 4096 output tokens: "
    "keep reasoning brief, and write long files in several smaller commands "
    "(for example, append parts with cat >>) so that no single tool call is too long. "
    "When the task is complete, reply with a short summary and no tool call."
)


def _number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value


def truncate_text(text, limit):
    hard = CONTENT_LIMIT if limit > CONTENT_LIMIT else limit
    if len(text) <= hard:
        return text, False
    head = hard // 2
    tail = hard // 2
    omitted = len(text) - head - tail
    marker = f"[... {omitted} characters omitted ...]"
    if tail:
        return text[:head] + marker + text[-tail:], True
    return text[:head] + marker, True


def render_exec(return_code, stdout, stderr):
    if not isinstance(stdout, str):
        stdout = "" if stdout is None else str(stdout)
    if not isinstance(stderr, str):
        stderr = "" if stderr is None else str(stderr)
    return f"exit_code: {return_code}\n{stdout}\n{stderr}"


def bench_step(client, messages, tools):
    """Drop the bench client's accumulated exchanges before the next step.

    The client refuses a request once its own exchange log passes 32 MB. A trial
    must not stop for that reason: only the current request is kept.
    """
    client.exchanges = []
    client.exchange_bytes = 0
    return client.step(messages, tools)


def step_error_code(client):
    """The step API error string from the last exchange, or None."""
    exchanges = getattr(client, "exchanges", None) or []
    response = exchanges[-1].get("response") if exchanges and isinstance(exchanges[-1], dict) else None
    code = response.get("error") if isinstance(response, dict) else None
    return code if isinstance(code, str) and len(code) <= 64 else None


def bash_invocation(args, default_timeout):
    if not isinstance(args, dict):
        return None
    if set(args) - {"command", "timeout_sec"}:
        return None
    command = args.get("command")
    if not isinstance(command, str):
        return None
    if "timeout_sec" in args:
        timeout = args["timeout_sec"]
        if isinstance(timeout, bool) or not isinstance(timeout, int) or timeout < 1 or timeout > 900:
            return None
    else:
        timeout = default_timeout
    return command, timeout


async def run_loop(instruction, exec_fn, step_fn, *, max_steps=400, output_limit=16000, default_timeout=180, on_step=None, error_code=None):
    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": instruction},
    ]
    tools = [BASH_TOOL]
    steps = 0
    tool_calls = 0
    error = None
    total_in = 0
    total_out = 0
    total_cost = 0
    trajectory = []
    stop_reason = None
    step_error_code = None

    def partial():
        return {
            "stop_reason": stop_reason,
            "steps": steps,
            "tool_calls": tool_calls,
            "error": error,
            "step_error_code": step_error_code,
            "usage": {"input": total_in, "output": total_out},
            "cost_usd": total_cost,
            "trajectory": [
                {
                    "call_id": item["call_id"],
                    "latency_ms": item["latency_ms"],
                    "tool_names": list(item["tool_names"]),
                    "exit_codes": list(item["exit_codes"]),
                    "truncated": item["truncated"],
                }
                for item in trajectory
            ],
        }

    def publish():
        if on_step is not None:
            on_step(partial())

    for _ in range(max_steps):
        encoded = json.dumps({"messages": messages, "tools": tools}, separators=(",", ":"), ensure_ascii=False)
        if len(messages) > MESSAGE_LIMIT or len(encoded.encode("utf-8")) > REQUEST_BUDGET_BYTES:
            stop_reason = "history_limit"
            publish()
            break
        try:
            response = await asyncio.to_thread(step_fn, messages, tools)
        except AssertionError:
            raise
        except Exception as exc:
            stop_reason = "step_error"
            error = str(exc)
            if error_code is not None:
                try:
                    code = error_code()
                except Exception:
                    code = None
                step_error_code = code if isinstance(code, str) else None
            publish()
            break
        if not isinstance(response, dict) or not isinstance(response.get("action"), dict):
            stop_reason = "step_error"
            error = "invalid step response"
            publish()
            break
        steps += 1
        usage = response.get("usage")
        if isinstance(usage, dict):
            incoming = _number(usage.get("input"))
            outgoing = _number(usage.get("output"))
            if incoming is not None:
                total_in += incoming
            if outgoing is not None:
                total_out += outgoing
        accounting = response.get("accounting")
        if isinstance(accounting, dict):
            cost = _number(accounting.get("costUsd"))
            if cost is not None:
                total_cost += cost
        action = response["action"]
        content = action.get("content")
        if not isinstance(content, str):
            content = ""
        calls = action.get("toolCalls") or []
        if not isinstance(calls, list):
            calls = []
        assistant = {"role": "assistant", "content": content}
        if calls:
            assistant["toolCalls"] = calls
        messages.append(assistant)
        names = []
        codes = []
        truncated = False
        if not calls:
            stop_reason = "completed"
            trajectory.append({
                "call_id": response.get("call_id"),
                "latency_ms": response.get("latency_ms"),
                "tool_names": names,
                "exit_codes": codes,
                "truncated": truncated,
            })
            publish()
            break
        for call in calls:
            tool_calls += 1
            if not isinstance(call, dict):
                names.append(None)
                codes.append(None)
                messages.append({"role": "tool", "toolCallId": "invalid", "content": "error: invalid arguments"})
                continue
            name = call.get("name")
            tool_id = call.get("id")
            if not isinstance(tool_id, str) or not tool_id:
                tool_id = "invalid"
            names.append(name)
            if name != "bash":
                codes.append(None)
                messages.append({"role": "tool", "toolCallId": tool_id, "content": f"error: unknown tool {name}"})
                continue
            invocation = bash_invocation(call.get("args"), default_timeout)
            if invocation is None:
                codes.append(None)
                messages.append({"role": "tool", "toolCallId": tool_id, "content": "error: invalid arguments"})
                continue
            command, timeout = invocation
            try:
                result = await exec_fn(command, timeout)
                return_code, stdout, stderr = result
            except (TimeoutError, asyncio.TimeoutError):
                codes.append(None)
                messages.append({"role": "tool", "toolCallId": tool_id, "content": "error: command timed out"})
                continue
            except Exception as exc:
                codes.append(None)
                messages.append({"role": "tool", "toolCallId": tool_id, "content": f"error: command failed: {exc}"})
                continue
            text, was_truncated = truncate_text(render_exec(return_code, stdout, stderr), output_limit)
            truncated = truncated or was_truncated
            codes.append(return_code)
            messages.append({"role": "tool", "toolCallId": tool_id, "content": text})
        trajectory.append({
            "call_id": response.get("call_id"),
            "latency_ms": response.get("latency_ms"),
            "tool_names": names,
            "exit_codes": codes,
            "truncated": truncated,
        })
        if steps >= max_steps:
            stop_reason = "max_steps"
        publish()
        if stop_reason == "max_steps":
            break
    else:
        stop_reason = "max_steps"
    return partial()
