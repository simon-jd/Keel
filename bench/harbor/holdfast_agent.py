"""Harbor agent that drives Holdfast through POST /v1/agent/step."""
import json
import sys
import uuid
from pathlib import Path

from harbor.agents.base import BaseAgent

from .holdfast_loop import bench_step, run_loop, step_error_code


def _as_int(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


class HoldfastAgent(BaseAgent):
    @staticmethod
    def name() -> str:
        return "holdfast"

    def version(self) -> str:
        return "b3.4"

    def __init__(self, logs_dir, model_name=None, endpoint=None, token_file=None, profile="C4-compact", max_steps=400, **kwargs):
        super().__init__(logs_dir=logs_dir, model_name=model_name, **kwargs)
        self.endpoint = endpoint
        self.token_file = token_file
        self.profile = profile or "C4-compact"
        if isinstance(max_steps, str):
            max_steps = int(max_steps)
        self.max_steps = max_steps

    async def setup(self, environment) -> None:
        return None

    async def run(self, instruction, environment, context) -> None:
        session_id = str(uuid.uuid4())
        adapters = Path(__file__).resolve().parents[2] / "services" / "bench-adapters"
        adapter_path = str(adapters)
        if adapter_path not in sys.path:
            sys.path.insert(0, adapter_path)
        from holdfast_client import HoldfastClient

        token = Path(self.token_file).read_text(encoding="utf-8").strip()
        client = HoldfastClient(
            self.endpoint,
            token,
            temperature=1.0,
            max_tokens=4096,
            session_id=session_id,
            profile=self.profile,
        )

        async def exec_fn(command, timeout_sec):
            result = await environment.exec(command, timeout_sec=None if timeout_sec is None else int(timeout_sec))
            return result.return_code, result.stdout or "", result.stderr or ""

        def step_fn(messages, tools):
            return bench_step(client, messages, tools)

        def on_step(partial):
            self._publish(context, partial, session_id)

        def error_code():
            # Only the step API's error code, never a provider body.
            return step_error_code(client)

        result = await run_loop(
            instruction, exec_fn, step_fn, max_steps=self.max_steps, on_step=on_step, error_code=error_code
        )
        self._publish(context, result, session_id)

    def _publish(self, context, result, session_id):
        usage = result.get("usage") if isinstance(result.get("usage"), dict) else {}
        context.n_input_tokens = _as_int(usage.get("input"))
        context.n_output_tokens = _as_int(usage.get("output"))
        cost = result.get("cost_usd")
        context.cost_usd = float(cost) if isinstance(cost, (int, float)) and not isinstance(cost, bool) else None
        context.metadata = {
            "stop_reason": result.get("stop_reason"),
            "steps": result.get("steps"),
            "tool_calls": result.get("tool_calls"),
            "error": result.get("error"),
            "step_error_code": result.get("step_error_code"),
            "session_id": session_id,
            "profile": self.profile,
        }
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        payload = dict(result)
        payload["session_id"] = session_id
        payload["profile"] = self.profile
        (self.logs_dir / "holdfast-result.json").write_text(json.dumps(payload, ensure_ascii=False) + "\n", encoding="utf-8")
