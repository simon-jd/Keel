"""Offline tests for the Terminal-Bench run orchestrator. No harbor and no docker."""
import contextlib
import hashlib
import io
import json
import os
import random
import signal
import stat
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import run_tb


FIXED_NOW = datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc)
TASKS = ("alpha", "bravo", "charlie", "delta", "echo", "foxtrot")


class FakeHandle:
    def __init__(self, line):
        self.line = line
        self._done = False
        self.stopped = False

    def readline(self):
        if self._done:
            return ""
        self._done = True
        return self.line


class FakeRunner:
    def __init__(self, now=FIXED_NOW):
        self.now_value = now
        self.calls = []
        self.harbor_rc = 0
        self.make_result = True
        self.reward = 1.0
        self.reward_valid = True
        self.exception_type = None
        self.metadata = {"stop_reason": "completed", "steps": 2}
        self.version_text = "harbor 0.28.0\n"

    def run(self, cmd, env, cwd, timeout):
        recorded = {
            "op": "run",
            "cmd": [str(part) for part in cmd],
            "env": dict(env),
            "cwd": str(cwd),
            "timeout": timeout,
        }
        self.calls.append(recorded)
        argv = recorded["cmd"]
        if len(argv) >= 2 and argv[1] == "--version":
            return 0, self.version_text
        if argv[:3] == ["docker", "image", "rm"]:
            return 0, ""
        if argv[:3] == ["docker", "image", "inspect"]:
            return 0, "[]"
        if argv[:2] == ["docker", "ps"]:
            return 0, getattr(self, "ps_text", "")
        if argv[:2] == ["docker", "rm"]:
            return 0, ""
        if argv[:2] in (["docker", "network"], ["docker", "volume"]):
            return 0, ""
        if len(argv) >= 2 and argv[1] == "run" and self.make_result:
            self._write_result(argv)
        return self.harbor_rc, "harbor-ok"

    def _write_result(self, argv):
        job = argv[argv.index("--job-name") + 1]
        out = argv[argv.index("-o") + 1]
        trial = Path(out) / job / "task__abc1234"
        trial.mkdir(parents=True, exist_ok=True)
        payload = {
            "verifier_result": {"rewards": {"reward": self.reward}},
            "reward_valid": self.reward_valid,
            "agent_execution": {
                "started_at": "2026-12-09T00:00:00Z",
                "finished_at": "2026-12-09T00:01:30Z",
            },
            "agent_result": {"metadata": self.metadata},
        }
        if self.exception_type:
            payload["exception_info"] = {"exception_type": self.exception_type}
        (trial / "result.json").write_text(json.dumps(payload), encoding="utf-8")

    def start(self, cmd, env, cwd):
        argv = [str(part) for part in cmd]
        recorded = {"op": "start", "cmd": argv, "env": dict(env), "cwd": str(cwd)}
        self.calls.append(recorded)
        text = " ".join(argv)
        if "anthropic_proxy.py" in text:
            line = "PROXY_READY 19001\n"
        else:
            line = "HOLDFAST_READY 19002\n"
        handle = FakeHandle(line)
        handle.cmd = argv
        return handle

    def stop(self, handle):
        self.calls.append({"op": "stop", "cmd": list(getattr(handle, "cmd", []))})
        handle.stopped = True

    def start_profile_database(self, repo_root, name=None):
        self.calls.append({"op": "db_start", "root": str(repo_root), "name": name})
        return "postgresql://postgres:postgres@127.0.0.1:59999/holdfast"

    def stop_profile_database(self, name=None):
        self.calls.append({"op": "db_stop", "name": name})

    def http_get_json(self, url):
        self.calls.append({"op": "http", "url": url})
        return {"global_usd": 0, "trials": {}}

    def now(self):
        return self.now_value


class BarrierRunner(FakeRunner):
    """Holds the first trials until `width` of them are inside run() at once."""

    def __init__(self, width):
        super().__init__()
        self.width = width
        self.barrier = threading.Barrier(width)
        self.lock = threading.Lock()
        self.active = 0
        self.peak = 0
        self.held = 0

    def run(self, cmd, env, cwd, timeout):
        argv = [str(part) for part in cmd]
        trial = len(argv) > 1 and argv[1] == "run"
        if not trial:
            return super().run(cmd, env, cwd, timeout)
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
            hold = self.held < self.width
            if hold:
                self.held += 1
        try:
            if hold:
                self.barrier.wait(timeout=10)
            return super().run(cmd, env, cwd, timeout)
        finally:
            with self.lock:
                self.active -= 1


def harbor_runs(runner):
    return [call for call in runner.calls if call["op"] == "run" and len(call["cmd"]) > 1 and call["cmd"][1] == "run"]


def agent_of(cmd):
    return cmd[cmd.index("-a") + 1]


class OrchestratorTests(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        self.tasks = self.root / "tasks"
        self.out = self.root / "out"
        self.repo = self.root / "repo"
        self.tasks.mkdir()
        self.repo.mkdir()
        self.images = {}
        for name in TASKS:
            directory = self.tasks / name
            directory.mkdir()
            image = f"tb2-test/{name}:20251031"
            self.images[name] = image
            (directory / "task.toml").write_text(
                "\n".join([
                    "[agent]",
                    "timeout_sec = 600.0",
                    "[verifier]",
                    "timeout_sec = 300.0",
                    "[environment]",
                    f'docker_image = "{image}"',
                    "build_timeout_sec = 600.0",
                    "",
                ]),
                encoding="utf-8",
            )
        (self.tasks / "not-a-task").mkdir()
        (self.tasks / "README").write_text("skip", encoding="utf-8")
        self.key = self.root / "key"
        self.key.write_text("not-read-by-tests\n", encoding="utf-8")
        self.marker = self.root / "marker"
        self.cfg = {
            "tasks_dir": str(self.tasks),
            "harbor_bin": "harbor",
            "out_dir": str(self.out),
            "key_file": str(self.key),
            "budget_usd": 60,
            "trial_cap_usd": 2,
            "reserve_usd": 1,
            "effort": "medium",
            "seed": 20261209,
            "n_tasks": 4,
            "model": "claude-sonnet-5-5",
            "holdfast_profile": "C4-compact",
            "markers": [str(self.marker)],
            "repo_root": str(self.repo),
        }
        profile_dir = self.repo / "harness" / "profiles"
        profile_dir.mkdir(parents=True)
        (profile_dir / "C4-compact.json").write_text("{}\n", encoding="utf-8")
        (profile_dir / "C0.json").write_text("{}\n", encoding="utf-8")
        self._git_init()
        self._write_sizes({})

    def _write_sizes(self, gigabytes):
        path = run_tb.evidence_dir(self.cfg) / "image-sizes.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps({"images": {
            name: {"image": self.images[name], "disk_bytes": int(gigabytes.get(name, 1) * 10**9)} for name in TASKS
        }}), encoding="utf-8")

    def _git_env(self):
        env = os.environ.copy()
        env.pop("GIT_DIR", None)
        env.pop("GIT_WORK_TREE", None)
        return env

    def _git_init(self):
        import subprocess
        env = self._git_env()
        subprocess.run(["git", "-C", str(self.repo), "init", "-q"], check=True, env=env, capture_output=True)
        subprocess.run(["git", "-C", str(self.repo), "config", "user.email", "dev@example.com"], check=True, env=env)
        subprocess.run(["git", "-C", str(self.repo), "config", "user.name", "dev"], check=True, env=env)
        subprocess.run(["git", "-C", str(self.repo), "add", "harness"], check=True, env=env, capture_output=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "init"], check=True, env=env, capture_output=True)

    def preregister(self, cfg):
        run_tb.select(cfg)
        run_tb.prereg(cfg, FakeRunner())

    def tearDown(self):
        self._td.cleanup()

    def test_unknown_config_key_is_rejected(self):
        bad = dict(self.cfg)
        bad["extra"] = True
        with self.assertRaises(run_tb.ConfigError):
            run_tb.validate_config(bad)

    def test_selection_is_deterministic_and_refuses_a_different_file(self):
        first = run_tb.select(self.cfg)
        other = self.root / "out-2"
        second_cfg = dict(self.cfg)
        second_cfg["out_dir"] = str(other)
        second = run_tb.select(second_cfg)
        self.assertEqual(first["order"], second["order"])
        expected = random.Random(self.cfg["seed"]).sample(sorted(TASKS), self.cfg["n_tasks"])
        self.assertEqual(first["order"], expected)
        self.assertEqual(first["n_available"], len(TASKS))
        self.assertEqual(first["n_tasks"], 4)
        self.assertEqual(set(first["sha256"]), set(TASKS))
        for name in TASKS:
            digest = hashlib.sha256((self.tasks / name / "task.toml").read_bytes()).hexdigest()
            self.assertEqual(first["sha256"][name], digest)
        written = (self.out / "selection.json").read_bytes()
        again = run_tb.select(self.cfg)
        self.assertEqual(again["order"], first["order"])
        self.assertEqual((self.out / "selection.json").read_bytes(), written)

        toml = self.tasks / TASKS[0] / "task.toml"
        toml.write_text(toml.read_text(encoding="utf-8") + "\n", encoding="utf-8")
        with self.assertRaises(run_tb.ConfigError):
            run_tb.select(self.cfg)
        self.assertEqual((self.out / "selection.json").read_bytes(), written)

    def test_prereg_refuses_after_a_trial_row(self):
        run_tb.select(self.cfg)
        runner = FakeRunner()
        digest = run_tb.prereg(self.cfg, runner)
        json_path = self.repo / "docs" / "evidence" / "terminal-bench" / "preregistration.json"
        md_path = json_path.with_suffix(".md")
        self.assertEqual(hashlib.sha256(json_path.read_bytes()).hexdigest(), digest)
        text = md_path.read_text(encoding="utf-8")
        for phrase in (
            "claude-sonnet-5-5",
            "medium",
            "C4-compact",
            "1.0",
            "4096",
            "cache_control",
            "primary",
            "secondary",
            "even",
            "odd",
            "interrupted twice",
            "denominator",
            "60",
            "2",
        ):
            self.assertIn(phrase, text)
        self.assertIn("Holdfast sends temperature 1.0", text)
        self.assertIn("refusal", text)
        self.assertIn("4096 output tokens", text)
        self.assertIn("Terminus 2 sends none", text)
        for phrase in (
            "8-hour",
            "worst-case",
            "build-cython-ext",
            "INPUT_LIMIT",
            "not finished",
            "oracle-sample",
            "last request",
            "512 messages",
            "900000",
            "131072",
            "16000",
            "400 steps",
            "150 s",
            "180 s",
            "summarizes its history",
            "every file of the sampled tasks",
            "agent_not_completed",
            "no_model_call",
        ):
            self.assertIn(phrase, text)
        self.assertNotIn("45 minutes", text)
        self.assertNotIn("stopping at the first index", text)
        payload = json.loads(json_path.read_text(encoding="utf-8"))
        self.assertIn("0.28.0", payload["harbor_version"])
        self.assertEqual(len(payload["git_sha"]), 40)
        self.assertIn("profile_sha256", payload)
        self.assertIn("task_tree_sha256", payload)
        self.assertIn("start_order", payload)
        self.assertIn("need_seconds", payload)
        self.assertIn("command", payload)
        root = Path(run_tb.__file__).resolve().parents[2]
        self.assertEqual(sorted(payload["harness_sha256"]), sorted(run_tb.HARNESS_FILES))
        for name in (
            "bench/harbor/child_guard.py",
            "services/bench-adapters/holdfast_client.py",
            "services/bench-adapters/profile_database.py",
        ):
            self.assertIn(name, payload["harness_sha256"])
        for name, digest_value in payload["harness_sha256"].items():
            self.assertEqual(digest_value, hashlib.sha256((root / name).read_bytes()).hexdigest())
        self.assertIn("refusal", payload["denominator"])
        self.assertEqual(payload["order"], json.loads((self.out / "selection.json").read_text())["order"])
        before = (json_path.read_bytes(), md_path.read_bytes())
        results = self.out / "results.jsonl"
        results.parent.mkdir(parents=True, exist_ok=True)
        results.write_text(
            json.dumps({"event": "trial_start", "index": 0, "agent": "oracle"}) + "\n",
            encoding="utf-8",
        )
        with self.assertRaises(run_tb.ConfigError):
            run_tb.prereg(self.cfg, runner)
        self.assertEqual((json_path.read_bytes(), md_path.read_bytes()), before)

    def test_pair_rows_order_env_and_image(self):
        selection = run_tb.select(self.cfg)
        self.preregister(self.cfg)
        task = selection["order"][0]
        runner = FakeRunner()
        saved = {key: os.environ.get(key) for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_BASE", "ANTHROPIC_AUTH_TOKEN")}
        os.environ["ANTHROPIC_API_KEY"] = "should-not-leak"
        os.environ["ANTHROPIC_BASE_URL"] = "https://example.invalid"
        os.environ["ANTHROPIC_API_BASE"] = "https://example.invalid/v1"
        os.environ["ANTHROPIC_AUTH_TOKEN"] = "should-not-leak"
        try:
            code = run_tb.pair(self.cfg, runner, 0)
        finally:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
        self.assertEqual(code, 0)
        rows = [json.loads(line) for line in (self.out / "results.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["event"] for row in rows[:2]], ["run_start", "image"])
        rows = rows[1:]
        self.assertEqual(rows[1]["event"], "trial_start")
        self.assertEqual(rows[1]["agent"], "holdfast")
        self.assertEqual(rows[1]["trial_id"], f"00-{task}-holdfast-a1")
        agents = [row["agent"] for row in rows if row["event"] == "trial_start"]
        self.assertEqual(agents, ["holdfast", "terminus2"])
        self.assertEqual(run_tb.oracle_sample(dict(self.cfg, n_tasks=1), FakeRunner(), "2026-12-09T12:30:00Z"), 0)
        rows = self.rows()[1:]
        ends = {row["agent"]: row for row in rows if row["event"] == "trial_end"}
        self.assertEqual(ends["oracle"]["passed"], True)
        for key in ("proxy_usd", "usage", "refused_count"):
            self.assertNotIn(key, ends["oracle"])
        self.assertIsNone(ends["oracle"]["holdfast_metadata"])
        self.assertEqual(ends["holdfast"]["trial_id"], f"00-{task}-holdfast-a1")
        self.assertEqual(ends["terminus2"]["trial_id"], f"00-{task}-terminus2-a1")
        self.assertEqual(ends["holdfast"]["holdfast_metadata"]["stop_reason"], "completed")
        self.assertEqual(ends["holdfast"]["agent_seconds"], 90.0)
        runs = harbor_runs(runner)
        self.assertEqual([agent_of(call["cmd"]) for call in runs], [
            "bench.harbor.holdfast_agent:HoldfastAgent",
            "terminus-2",
        ])
        self.assertEqual(runs[0]["timeout"], 600 + 300 + 600 + 1200)
        terminus = runs[1]
        self.assertEqual(terminus["env"]["HOLDFAST_PLACEHOLDER_KEY"], "placeholder-not-a-key")
        self.assertEqual(terminus["env"]["HARBOR_TELEMETRY"], "0")
        self.assertEqual(terminus["env"]["LITELLM_LOCAL_MODEL_COST_MAP"], "True")
        for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_API_BASE", "ANTHROPIC_AUTH_TOKEN"):
            self.assertNotIn(key, terminus["env"])
        self.assertFalse(any(key.startswith("ANTHROPIC_") for key in terminus["env"]))
        self.assertNotIn("--effort", terminus["cmd"])
        self.assertNotIn("temperature", " ".join(terminus["cmd"]))
        cwd = Path(terminus["cwd"])
        self.assertTrue(cwd.is_dir())
        self.assertEqual(list(cwd.iterdir()), [])
        self.assertTrue(str(cwd).startswith(str(self.out)))
        base = terminus["cmd"][terminus["cmd"].index("--base-url") + 1]
        self.assertIn(f"/t/{ends['terminus2']['trial_id']}", base)
        self.assertNotIn("/v1", base)
        server = next(call for call in runner.calls if call["op"] == "start" and "holdfast_server.ts" in " ".join(call["cmd"]))
        endpoint = server["env"]["HOLDFAST_ANTHROPIC_ENDPOINT"]
        self.assertIn(ends["holdfast"]["trial_id"], endpoint)
        self.assertEqual(server["env"]["HOLDFAST_API_PORT"], "0")
        self.assertEqual(server["env"]["HOLDFAST_DATABASE_URL"], "postgresql://postgres:postgres@127.0.0.1:59999/holdfast")
        token_path = Path(server["env"]["HOLDFAST_TOKEN_FILE"])
        self.assertEqual(len(token_path.read_text(encoding="utf-8")), 48)
        self.assertEqual(stat.S_IMODE(token_path.stat().st_mode), 0o600)
        holdfast = runs[0]
        self.assertEqual(holdfast["env"]["HARBOR_TELEMETRY"], "0")
        self.assertEqual(holdfast["env"]["PYTHONPATH"], str(self.repo))
        self.assertIn(f"token_file={token_path}", holdfast["cmd"])
        self.assertIn("endpoint=http://127.0.0.1:19002", holdfast["cmd"])
        removed = [call["cmd"] for call in runner.calls if call["op"] == "run" and call["cmd"][:3] == ["docker", "image", "rm"]]
        self.assertEqual(removed, [["docker", "image", "rm", self.images[task]]])
        odd = FakeRunner()
        self.assertEqual(run_tb.pair(self.cfg, odd, 1), 0)
        odd_task = selection["order"][1]
        odd_agents = [agent_of(call["cmd"]) for call in harbor_runs(odd)]
        self.assertEqual(odd_agents, [
            "terminus-2",
            "bench.harbor.holdfast_agent:HoldfastAgent",
        ])
        odd_rows = [json.loads(line) for line in (self.out / "results.jsonl").read_text(encoding="utf-8").splitlines() if '"index":1' in line or '"index": 1' in line]
        odd_starts = [row["agent"] for row in odd_rows if row.get("event") == "trial_start" and row.get("index") == 1]
        self.assertEqual(odd_starts, ["terminus2", "holdfast"])
        self.assertTrue(any(row.get("trial_id") == f"01-{odd_task}-terminus2-a1" for row in odd_rows))

    def test_stop_rule_uses_ledger_replay(self):
        self.preregister(self.cfg)
        self.out.mkdir(exist_ok=True)
        (self.out / "ledger.jsonl").write_text(
            json.dumps({
                "event": "start",
                "id": "dangling",
                "trial": "earlier",
                "ts": "2026-12-09T00:00:00Z",
                "model": "claude-sonnet-5-5",
                "reserve_usd": 57,
            }) + "\n",
            encoding="utf-8",
        )
        runner = FakeRunner()
        self.assertEqual(run_tb.pair(self.cfg, runner, 0), 4)
        rows = [json.loads(line) for line in (self.out / "results.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["event"], "stop")
        self.assertEqual(rows[0]["reason"], "budget")
        self.assertEqual(rows[0]["index"], 0)
        self.assertEqual(harbor_runs(runner), [])
        self.assertFalse(any(call["op"] == "start" for call in runner.calls))

    def test_marker_refuses_without_state_change(self):
        run_tb.select(self.cfg)
        self.marker.write_text("pause\n", encoding="utf-8")
        before = (self.out / "selection.json").read_bytes()
        runner = FakeRunner()
        self.assertEqual(run_tb.pair(self.cfg, runner, 0), 3)
        self.assertFalse((self.out / "results.jsonl").exists())
        self.assertEqual(runner.calls, [])
        self.assertEqual((self.out / "selection.json").read_bytes(), before)

    def test_resume_reruns_once_and_second_interruption_fails(self):
        selection = run_tb.select(self.cfg)
        self.preregister(self.cfg)
        task = selection["order"][0]
        self.out.mkdir(exist_ok=True)
        results = self.out / "results.jsonl"
        start = {
            "event": "trial_start",
            "index": 0,
            "task": task,
            "agent": "holdfast",
            "attempt": 1,
            "trial_id": f"00-{task}-holdfast-a1",
            "ts": "2026-12-09T00:00:00Z",
        }
        results.write_text(json.dumps(start) + "\n", encoding="utf-8")
        runner = FakeRunner()
        self.assertEqual(run_tb.pair(self.cfg, runner, 0), 0)
        rows = [json.loads(line) for line in results.read_text(encoding="utf-8").splitlines()]
        interrupted = [row for row in rows if row["event"] == "trial_interrupted"]
        self.assertEqual(len(interrupted), 1)
        self.assertEqual(interrupted[0]["attempt"], 1)
        rerun = [row for row in rows if row["event"] == "trial_start" and row["agent"] == "holdfast" and row["attempt"] == 2]
        self.assertEqual(len(rerun), 1)
        self.assertEqual(rerun[0]["trial_id"], f"00-{task}-holdfast-a2")
        self.assertTrue(any(
            call["cmd"][call["cmd"].index("--job-name") + 1] == f"00-{task}-holdfast-a2"
            for call in harbor_runs(runner)
        ))
        self.assertFalse(any(
            "--job-name" in call["cmd"] and call["cmd"][call["cmd"].index("--job-name") + 1] == f"00-{task}-holdfast-a1"
            for call in harbor_runs(runner)
        ))

        second_out = self.root / "out-second"
        second_cfg = dict(self.cfg)
        second_cfg["out_dir"] = str(second_out)
        self.preregister(second_cfg)
        second_out.mkdir(exist_ok=True)
        seeded = [
            start,
            {
                "event": "trial_interrupted",
                "index": 0,
                "task": task,
                "agent": "holdfast",
                "attempt": 1,
                "trial_id": start["trial_id"],
                "ts": "2026-12-09T00:01:00Z",
            },
            {
                "event": "trial_start",
                "index": 0,
                "task": task,
                "agent": "holdfast",
                "attempt": 2,
                "trial_id": f"00-{task}-holdfast-a2",
                "ts": "2026-12-09T00:02:00Z",
            },
        ]
        (second_out / "results.jsonl").write_text("".join(json.dumps(row) + "\n" for row in seeded), encoding="utf-8")
        again = FakeRunner()
        self.assertEqual(run_tb.pair(second_cfg, again, 0), 0)
        resumed = [json.loads(line) for line in (second_out / "results.jsonl").read_text(encoding="utf-8").splitlines()]
        failed = [row for row in resumed if row["event"] == "trial_end" and row["agent"] == "holdfast"]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0]["attempt"], 2)
        self.assertFalse(failed[0]["passed"])
        self.assertEqual(failed[0]["error"], "interrupted twice")
        self.assertFalse(any(
            call["op"] == "run" and "bench.harbor.holdfast_agent:HoldfastAgent" in call["cmd"]
            for call in again.calls
        ))
        self.assertFalse(any(call["op"] == "start" and "holdfast_server.ts" in " ".join(call["cmd"]) for call in again.calls))

    def test_summarize_primary_secondary_and_first_n(self):
        order = ["t0", "t1", "t2", "t3"]
        for name in order:
            (self.tasks / name).mkdir()
            (self.tasks / name / "task.toml").write_text("[agent]\ntimeout_sec = 900.0\n", encoding="utf-8")
        self.out.mkdir()
        selection = {
            "seed": 7,
            "n_tasks": 4,
            "n_available": 4,
            "order": order,
            "sha256": {name: "abc" for name in order},
        }
        selection_path = self.out / "selection.json"
        selection_path.write_text(json.dumps(selection, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        prereg = self.repo / "docs" / "evidence" / "terminal-bench" / "preregistration.json"
        prereg.parent.mkdir(parents=True, exist_ok=True)
        prereg.write_text("{}\n", encoding="utf-8")

        def trial(index, task, agent, passed, seconds, exception_type=None):
            return {
                "event": "trial_end",
                "index": index,
                "task": task,
                "agent": agent,
                "attempt": 1,
                "trial_id": f"{index:02d}-{task}-{agent}-a1",
                "passed": passed,
                "reward": 1.0 if passed else 0.0,
                "reward_valid": True,
                "exception_type": exception_type,
                "agent_seconds": seconds,
                "proxy_usd": 999,
                "ts": "2026-12-09T00:00:00Z",
            }

        rows = [
            trial(0, "t0", "oracle", True, 3),
            trial(0, "t0", "holdfast", True, 10),
            trial(0, "t0", "terminus2", False, 4),
            {"event": "pair_end", "index": 0, "task": "t0", "ts": "2026-12-09T00:10:00Z"},
            trial(1, "t1", "oracle", False, 3),
            trial(1, "t1", "holdfast", True, 30),
            trial(1, "t1", "terminus2", False, 8, "AgentTimeoutError"),
            {"event": "pair_end", "index": 1, "task": "t1", "ts": "2026-12-09T00:20:00Z"},
            trial(2, "t2", "oracle", True, 3),
            trial(2, "t2", "holdfast", False, 1),
            trial(3, "t3", "oracle", True, 3),
            trial(3, "t3", "holdfast", True, 1000),
            trial(3, "t3", "terminus2", True, 1000, "ExcludedError"),
            {"event": "pair_end", "index": 3, "task": "t3", "ts": "2026-12-09T00:40:00Z"},
            {"event": "stop", "reason": "budget", "index": 2, "pending": [2], "ts": "2026-12-09T00:30:00Z"},
        ]
        (self.out / "results.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

        def end(trial_id, cost, usage):
            return {
                "event": "end",
                "id": trial_id,
                "trial": trial_id,
                "status": 200,
                "usage": usage,
                "cost_usd": cost,
                "ts": "2026-12-09T00:00:00Z",
            }

        usage = lambda i, c, r, o: {
            "input_tokens": i,
            "cache_creation_input_tokens": c,
            "cache_read_input_tokens": r,
            "output_tokens": o,
        }
        ledger = [
            end("00-t0-holdfast-a1", 1.5, usage(10, 3, 4, 5)),
            end("00-t0-terminus2-a1", 0.5, usage(1, 1, 1, 1)),
            end("01-t1-holdfast-a1", 2.5, usage(1, 0, 2, 7)),
            end("01-t1-terminus2-a1", 0.25, usage(8, 0, 0, 1)),
            end("03-t3-holdfast-a1", 100, usage(1000, 1000, 1000, 1000)),
            {"event": "refused", "id": "r1", "trial": "00-t0-holdfast-a1", "reason": "TRIAL_CAP"},
            {"event": "refused", "id": "r2", "trial": "03-t3-holdfast-a1", "reason": "TRIAL_CAP"},
        ]
        ledger[3]["stop_reason"] = "refusal"
        ledger[0]["stop_reason"] = "end_turn"
        (self.out / "ledger.jsonl").write_text("".join(json.dumps(row) + "\n" for row in ledger), encoding="utf-8")
        summary = run_tb.summarize(self.cfg)
        self.assertEqual(summary["label"], "primary")
        self.assertEqual(summary["n"], 3)
        self.assertEqual([row["task"] for row in summary["tasks"]], ["t0", "t1", "t3"])
        self.assertEqual(summary["agents"]["holdfast"]["passed"], 3)
        self.assertEqual(summary["agents"]["terminus2"]["passed"], 1)
        self.assertEqual(summary["mcnemar"]["b"], 2)
        self.assertEqual(summary["mcnemar"]["c"], 0)
        self.assertEqual(summary["mcnemar"]["p"], 0.5)
        self.assertEqual(summary["agents"]["holdfast"]["usd_total"], 104)
        self.assertEqual(summary["agents"]["holdfast"]["usd_median"], 2.5)
        self.assertEqual(summary["agents"]["terminus2"]["usd_total"], 0.75)
        self.assertEqual(summary["agents"]["terminus2"]["model_refusals"], 1)
        self.assertEqual(summary["agents"]["holdfast"]["model_refusals"], 0)
        self.assertEqual(summary["tasks"][1]["terminus2"]["model_refusals"], 1)
        self.assertEqual(summary["tasks"][0]["terminus2"]["model_refusals"], 0)
        self.assertEqual(summary["agents"]["terminus2"]["stop_reasons"], {"refusal": 1})
        self.assertEqual(summary["agents"]["holdfast"]["stop_reasons"], {"end_turn": 1})
        self.assertEqual(summary["tasks"][1]["terminus2"]["stop_reasons"], {"refusal": 1})
        self.assertEqual(summary["agents"]["terminus2"]["usd_median"], 0.25)
        self.assertEqual(summary["agents"]["holdfast"]["tokens"], {"input": 1011, "cache_write": 1003, "cache_read": 1006, "output": 1012})
        self.assertEqual(summary["agents"]["holdfast"]["agent_seconds_median"], 30)
        self.assertEqual(summary["agents"]["terminus2"]["agent_seconds_median"], 8)
        self.assertEqual(summary["agents"]["terminus2"]["exception_types"], {"AgentTimeoutError": 1, "ExcludedError": 1})
        self.assertEqual(summary["agents"]["holdfast"]["cap_refusals"], 2)
        self.assertEqual(summary["agents"]["holdfast"]["cap_hit_trials"], 2)
        self.assertEqual(summary["agents"]["holdfast"]["wilson95"], run_tb.wilson(3, 3))
        self.assertEqual(summary["not_run"], [{"index": 2, "reason": "budget", "task": "t2"}])
        secondary = summary["secondary"]
        self.assertEqual(secondary["label"], "secondary")
        self.assertEqual(secondary["n"], 2)
        self.assertEqual([row["task"] for row in secondary["tasks"]], ["t0", "t3"])
        self.assertEqual(secondary["agents"]["holdfast"]["passed"], 2)
        self.assertEqual(secondary["agents"]["terminus2"]["passed"], 1)
        self.assertEqual(secondary["agents"]["holdfast"]["usd_total"], 101.5)
        self.assertEqual(secondary["agents"]["terminus2"]["usd_total"], 0.5)
        self.assertEqual(secondary["mcnemar"]["b"], 1)
        self.assertEqual(secondary["mcnemar"]["c"], 0)
        self.assertEqual(secondary["mcnemar"]["p"], 1.0)
        self.assertEqual(summary["stop"]["reason"], "budget")
        self.assertEqual(summary["stop"]["index"], 2)
        self.assertEqual(summary["raw_output"], run_tb.public_path(self.out))
        self.assertNotIn(str(Path.home()) + "/", summary["raw_output"])
        self.assertEqual(summary["selection_sha256"], hashlib.sha256(selection_path.read_bytes()).hexdigest())
        self.assertEqual(summary["prereg_sha256"], hashlib.sha256(prereg.read_bytes()).hexdigest())
        self.assertFalse(summary["tasks"][1]["oracle_passed"])
        self.assertTrue(summary["tasks"][0]["oracle_passed"])

    def test_public_path_hides_the_home_directory(self):
        self.assertEqual(run_tb.public_path("/h/u/data/eval/x", home="/h/u"), "~/data/eval/x")
        self.assertEqual(run_tb.public_path("/h/user2/x", home="/h/u"), "/h/user2/x")
        self.assertEqual(run_tb.public_path("/srv/x", home="/h/u"), "/srv/x")

    def test_profile_container_name_override_does_not_call_docker(self):
        repo = Path(__file__).resolve().parents[3]
        module = run_tb.load_profile_database(repo)
        self.assertEqual(module.CONTAINER_NAME, "hfdev-a1-4-pg")
        run_tb.use_b34_container(module)
        self.assertEqual(module.CONTAINER_NAME, "hfdev-b3-4-pg")

    def test_run_honors_deadline_and_max_pairs(self):
        self.preregister(self.cfg)
        early = FakeRunner()
        code = run_tb.run_pairs(self.cfg, early, max_pairs=2, deadline="2026-12-09T12:30:00Z")
        self.assertEqual(code, 0)
        self.assertEqual(harbor_runs(early), [])
        self.assertEqual([(row["event"], row["index"], row["reason"]) for row in self.rows()],
                         [("defer", index, "time") for index in range(4)])
        one = FakeRunner()
        code = run_tb.run_pairs(self.cfg, one, max_pairs=1, deadline="2026-12-09T13:00:00Z")
        self.assertEqual(code, 0)
        self.assertEqual(len(harbor_runs(one)), 2)
        rows = [json.loads(line) for line in (self.out / "results.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual({row["index"] for row in rows if row["event"] == "pair_end"}, {0})

    def rows(self):
        return [json.loads(line) for line in (self.out / "results.jsonl").read_text(encoding="utf-8").splitlines()]

    def test_parallel_pairs_share_one_proxy_and_keep_the_order(self):
        cfg = dict(self.cfg, parallel_pairs=2)
        self.preregister(cfg)
        runner = BarrierRunner(2)
        self.assertEqual(run_tb.run_pairs(cfg, runner, max_pairs=4, deadline="2026-12-09T13:00:00Z"), 0)
        self.assertEqual(runner.peak, 2)
        rows = self.rows()
        self.assertEqual({row["index"] for row in rows if row["event"] == "pair_end"}, {0, 1, 2, 3})
        self.assertEqual(len(harbor_runs(runner)), 8)
        # Every pair keeps its own order: the agents by parity.
        for index in range(4):
            agents = [row["agent"] for row in rows if row["event"] == "trial_start" and row["index"] == index]
            expected = ["holdfast", "terminus2"] if index % 2 == 0 else ["terminus2", "holdfast"]
            self.assertEqual(agents, expected)
        # Pairs start in preregistered order.
        firsts = list(dict.fromkeys(row["index"] for row in rows if row["event"] == "trial_start"))
        self.assertEqual(sorted(firsts[:2]), [0, 1])
        self.assertEqual(sorted(firsts[2:]), [2, 3])
        # One proxy means one in-memory ledger, so the global budget sees every pair.
        proxies = [call for call in runner.calls if call["op"] == "start" and "anthropic_proxy.py" in " ".join(call["cmd"])]
        self.assertEqual(len(proxies), 1)
        stops = [call for call in runner.calls if call["op"] == "stop" and "anthropic_proxy.py" in " ".join(call["cmd"])]
        self.assertEqual(len(stops), 1)
        names = [call["name"] for call in runner.calls if call["op"] == "db_start"]
        self.assertEqual(sorted(names), [f"hfdev-b3-4-pg-{index:02d}" for index in range(4)])
        self.assertEqual(sorted(names), sorted(call["name"] for call in runner.calls if call["op"] == "db_stop"))

    def test_parallel_budget_waits_for_running_pairs_then_stops(self):
        # One pair fits (2 x (2 + 1.5) USD); a second one never fits beside it, but does once the first has ended.
        cfg = dict(self.cfg, parallel_pairs=2, budget_usd=7)
        self.preregister(cfg)
        runner = BarrierRunner(1)
        self.assertEqual(run_tb.run_pairs(cfg, runner, max_pairs=4, deadline="2026-12-09T13:00:00Z"), 0)
        self.assertEqual(runner.peak, 1)
        self.assertEqual(len([row for row in self.rows() if row["event"] == "pair_end"]), 4)
        self.assertFalse([row for row in self.rows() if row["event"] == "stop"])

    def test_parallel_budget_stop_records_spend_and_finishes_running_pairs(self):
        cfg = dict(self.cfg, parallel_pairs=2, budget_usd=7)
        self.preregister(cfg)
        runner = FakeRunner()
        original = runner.run

        def spend(cmd, env, cwd, timeout):
            if len(cmd) > 1 and cmd[1] == "run" and agent_of(cmd) == "terminus-2":
                row = {"event": "end", "id": "x", "trial": cmd[cmd.index("--job-name") + 1], "status": 200,
                       "usage": {}, "cost_usd": 3.5}
                with open(self.out / "ledger.jsonl", "a", encoding="utf-8") as handle:
                    handle.write(json.dumps(row) + "\n")
            return original(cmd, env, cwd, timeout)

        runner.run = spend
        self.assertEqual(run_tb.run_pairs(cfg, runner, max_pairs=4, deadline="2026-12-09T13:00:00Z"), 4)
        rows = self.rows()
        self.assertEqual([row["index"] for row in rows if row["event"] == "pair_end"], [0])
        stop = [row for row in rows if row["event"] == "stop"]
        self.assertEqual([(row["index"], row["reason"], row["spent_usd"]) for row in stop], [(1, "budget", 3.5)])
        self.assertEqual(stop[0]["pending"], [1, 2, 3])

    def test_run_starts_no_pair_when_the_proxy_does_not_answer(self):
        self.preregister(self.cfg)
        runner = FakeRunner()

        def dead(url):
            raise OSError("refused")

        runner.http_get_json = dead
        self.assertEqual(run_tb.run_pairs(self.cfg, runner, max_pairs=1, deadline="2026-12-09T13:00:00Z"), 1)
        self.assertEqual(harbor_runs(runner), [])
        self.assertFalse((self.out / "results.jsonl").exists())

    def test_parallel_pairs_is_bounded_and_preregistered(self):
        for bad in (0, 5, True, "2"):
            with self.assertRaises(run_tb.ConfigError):
                run_tb.validate_config(dict(self.cfg, parallel_pairs=bad))
        run_tb.select(self.cfg)
        run_tb.prereg(dict(self.cfg, parallel_pairs=3), FakeRunner())
        base = self.repo / "docs" / "evidence" / "terminal-bench"
        self.assertEqual(json.loads((base / "preregistration.json").read_text(encoding="utf-8"))["parallel_pairs"], 3)
        self.assertIn("At most 3 pairs run at the same time", (base / "preregistration.md").read_text(encoding="utf-8"))

    def test_c0_skips_profile_database(self):
        cfg = dict(self.cfg)
        cfg["holdfast_profile"] = "C0"
        self.preregister(cfg)
        runner = FakeRunner()
        self.assertEqual(run_tb.pair(cfg, runner, 0), 0)
        self.assertFalse(any(call["op"] == "db_start" for call in runner.calls))
        server = next(call for call in runner.calls if call["op"] == "start" and "holdfast_server.ts" in " ".join(call["cmd"]))
        self.assertNotIn("HOLDFAST_DATABASE_URL", server["env"])

    def test_smoke_rounds_are_separate_and_share_the_ledger(self):
        runner = FakeRunner()
        self.assertEqual(run_tb.smoke(self.cfg, runner, limit=2), 0)
        runs = harbor_runs(runner)
        self.assertEqual([agent_of(call["cmd"]) for call in runs], ["bench.harbor.holdfast_agent:HoldfastAgent"] * 2)
        self.assertEqual(
            [call["cmd"][call["cmd"].index("--job-name") + 1] for call in runs],
            ["smoke-alpha-a1", "smoke-bravo-a1"],
        )
        first = (self.out / "smoke.jsonl").read_text(encoding="utf-8")
        again = FakeRunner()
        self.assertEqual(run_tb.smoke(self.cfg, again, limit=2), 0)
        self.assertEqual(harbor_runs(again), [])
        tagged = FakeRunner()
        self.assertEqual(run_tb.smoke(self.cfg, tagged, limit=2, tag="r2"), 0)
        self.assertEqual(
            [call["cmd"][call["cmd"].index("--job-name") + 1] for call in harbor_runs(tagged)],
            ["smoke-r2-alpha-a1", "smoke-r2-bravo-a1"],
        )
        self.assertEqual((self.out / "smoke.jsonl").read_text(encoding="utf-8"), first)
        rows = [json.loads(line) for line in (self.out / "smoke-r2.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["trial_id"] for row in rows if row["event"] == "trial_end"], ["smoke-r2-alpha-a1", "smoke-r2-bravo-a1"])
        proxy = next(call for call in tagged.calls if call["op"] == "start" and "anthropic_proxy.py" in " ".join(call["cmd"]))
        self.assertEqual(proxy["cmd"][proxy["cmd"].index("--ledger") + 1], str(self.out / "ledger.jsonl"))
        with self.assertRaises(run_tb.ConfigError):
            run_tb.smoke(self.cfg, FakeRunner(), limit=1, tag="../x")

    def test_pair_pulls_the_image_before_any_trial(self):
        self.preregister(self.cfg)
        order = run_tb.load_selection(self.cfg)["order"]
        runner = FakeRunner()
        self.assertEqual(run_tb.pair(self.cfg, runner, 0), 0)
        commands = [call["cmd"] for call in runner.calls if call["op"] == "run"]
        pulls = [cmd for cmd in commands if cmd[:2] == ["docker", "pull"]]
        trials = [cmd for cmd in commands if len(cmd) > 1 and cmd[1] == "run"]
        self.assertEqual(pulls, [["docker", "pull", "-q", self.images[order[0]]]])
        self.assertLess(commands.index(pulls[0]), commands.index(trials[0]))
        # A failed pull does not decide the pair: Harbor tries again and the trial records what happens.
        failing = FakeRunner()
        original = failing.run

        def run(cmd, env, cwd, timeout):
            if list(cmd[:2]) == ["docker", "pull"]:
                return 1, "toomanyrequests"
            return original(cmd, env, cwd, timeout)

        failing.run = run
        self.assertEqual(run_tb.pair(self.cfg, failing, 1), 0)
        self.assertEqual(len(harbor_runs(failing)), 2)

    def test_prereg_keeps_only_the_version_number(self):
        run_tb.select(self.cfg)
        runner = FakeRunner()
        runner.version_text = "0.28.0\n/h/u/venv/python3.13/tasks.py:112: SyntaxWarning: invalid escape sequence\n"
        run_tb.prereg(self.cfg, runner)
        base = self.repo / "docs" / "evidence" / "terminal-bench"
        self.assertEqual(json.loads((base / "preregistration.json").read_text(encoding="utf-8"))["harbor_version"], "0.28.0")
        self.assertNotIn("/h/u", (base / "preregistration.md").read_text(encoding="utf-8"))
        runner.version_text = "no version here\n"
        with self.assertRaises(run_tb.ConfigError):
            run_tb.prereg(self.cfg, runner)

    def test_smoke_can_run_terminus_on_named_tasks(self):
        runner = FakeRunner()
        self.assertEqual(run_tb.smoke(self.cfg, runner, tag="t2", agent="terminus2", tasks=["bravo"]), 0)
        runs = harbor_runs(runner)
        self.assertEqual([agent_of(call["cmd"]) for call in runs], ["terminus-2"])
        self.assertEqual(runs[0]["cmd"][runs[0]["cmd"].index("--job-name") + 1], "smoke-t2-bravo-a1")
        self.assertFalse([call for call in runner.calls if call["op"] == "db_start"])
        rows = [json.loads(line) for line in (self.out / "smoke-t2.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([(row["agent"], row["event"]) for row in rows], [("terminus2", "trial_start"), ("terminus2", "trial_end")])
        with self.assertRaises(run_tb.ConfigError):
            run_tb.smoke(self.cfg, FakeRunner(), tag="t3", tasks=["nope"])
        # Untagged rounds are Holdfast only, so a Terminus trial id can never collide with one.
        with self.assertRaises(run_tb.ConfigError):
            run_tb.smoke(self.cfg, FakeRunner(), agent="terminus2", tasks=["bravo"])

    def _result_payload(self, reward=1, valid=True, exception_type=None, stop="completed"):
        body = {
            "verifier_result": {"rewards": {"reward": reward}},
            "reward_valid": valid,
            "agent_result": {"metadata": {"stop_reason": stop}} if stop is not None else {},
        }
        if exception_type:
            body["exception_info"] = {"exception_type": exception_type}
        return body

    def _finish(self, agent, trial, payload, error, ledger_rows):
        self.out.mkdir(exist_ok=True)
        (self.out / "ledger.jsonl").write_text(
            "".join(json.dumps(row) + "\n" for row in ledger_rows),
            encoding="utf-8",
        )
        return run_tb.finish_row(self.cfg, FakeRunner(), 0, "alpha", agent, 1, trial, payload, error)

    def _good_end(self, trial):
        return {
            "event": "end", "id": "e1", "trial": trial, "status": 200,
            "usage": {"input_tokens": 1, "output_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0},
            "cost_usd": 0.01, "stop_reason": "end_turn", "ts": "2026-12-09T00:00:00Z",
        }

    def test_each_fail_reason_rejects_a_valid_reward_for_both_agents(self):
        trial = "case"
        good = [self._good_end(trial)]
        cases = {
            "harbor_error": (self._result_payload(), "harbor exit 1", good),
            "no_valid_reward": (self._result_payload(valid=False), None, good),
            "exception": (self._result_payload(exception_type="AgentTimeoutError"), None, good),
            "cap": (self._result_payload(), None, good + [{"event": "refused", "id": "r", "trial": trial, "reason": "TRIAL_CAP"}]),
            "refusal_limit": (self._result_payload(), None, good + [{"event": "refused", "id": "r", "trial": trial, "reason": "REFUSAL_LIMIT"}]),
            "last_call_error": (self._result_payload(), None, [{**self._good_end(trial), "status": 500, "stop_reason": None}]),
            "last_call_incomplete": (self._result_payload(), None, [{**self._good_end(trial), "incomplete": True}]),
            "last_call_refusal": (self._result_payload(), None, [{**self._good_end(trial), "stop_reason": "refusal"}]),
            "no_model_call": (self._result_payload(), None, []),
        }
        for agent in ("holdfast", "terminus2"):
            for reason, (payload, error, ledger_rows) in cases.items():
                row = self._finish(agent, trial, payload, error, ledger_rows)
                self.assertEqual(row["reward"], 1, reason)
                self.assertIn(reason, row["fail_reasons"], row)
                self.assertFalse(row["passed"], row)
                self.assertEqual(row["fail_reasons"], sorted(row["fail_reasons"]))
            missing = self._finish(agent, trial, {"verifier_result": {"rewards": {"reward": 1}}, "reward_valid": True}, None, good)
            if agent == "holdfast":
                self.assertIn("agent_not_completed", missing["fail_reasons"])
                self.assertFalse(missing["passed"])
            else:
                self.assertEqual(missing["fail_reasons"], [])
                self.assertTrue(missing["passed"])
            held = self._finish(agent, trial, self._result_payload(stop="max_steps"), None, good)
            if agent == "holdfast":
                self.assertEqual(held["fail_reasons"], ["agent_not_completed"])
                self.assertTrue(held["verifier_passed"])
                self.assertFalse(held["passed"])
            else:
                self.assertTrue(held["passed"])
                self.assertTrue(held["verifier_passed"])

    def test_the_refusal_limit_is_not_counted_as_a_cap(self):
        rows = [self._good_end("x"), {"event": "refused", "id": "r", "trial": "x", "reason": "REFUSAL_LIMIT"}]
        row = self._finish("terminus2", "x", self._result_payload(), None, rows)
        self.assertEqual((row["fail_reasons"], row["refused_count"]), (["refusal_limit"], 0))
        self.assertEqual(run_tb._settlement(rows, ["x"])["cap_trials"], set())
        self.assertEqual(run_tb._ledger_totals(rows, ["x"])[2], 0)

    def test_excluded_tasks_leave_the_sample_and_are_preregistered(self):
        full = random.Random(self.cfg["seed"]).sample(sorted(TASKS), 4)
        cfg = {**self.cfg, "exclude_tasks": [full[1]]}
        self.preregister(cfg)
        doc = json.loads((run_tb.evidence_dir(cfg) / "preregistration.json").read_text(encoding="utf-8"))
        self.assertEqual(doc["order"], [full[0], full[2], full[3]])
        self.assertEqual((doc["n_sampled"], doc["n_tasks"], doc["excluded_tasks"]), (4, 3, [full[1]]))
        self.assertNotIn(full[1], doc["need_seconds"])
        for bad in (["nope"], [full[1], full[1]], "alpha"):
            with self.assertRaises(run_tb.ConfigError):
                run_tb.select({**self.cfg, "out_dir": str(self.root / "bad"), "exclude_tasks": bad})

    def test_an_account_block_ends_the_run_without_results(self):
        for during in (True, False):
            with self.subTest(during=during):
                cfg = {**self.cfg, "out_dir": str(self.root / f"halt-{during}")}
                run_tb.select(cfg)
                run_tb.prereg(cfg, FakeRunner())
                runner = FakeRunner()
                inner = runner.run

                def run(cmd, env, cwd, timeout):
                    result = inner(cmd, env, cwd, timeout)
                    if "--job-name" in cmd:
                        trial = cmd[cmd.index("--job-name") + 1]
                        row = {"event": "halt", "trial": trial if during else "another", "reason": "ACCOUNT", "status": 403}
                        run_tb.append_jsonl(run_tb.ledger_path(cfg), row)
                        limit = time.monotonic() + 10
                        while not during and not getattr(runner, "halted", False) and time.monotonic() < limit:
                            time.sleep(0.05)
                    return result

                runner.run = run
                self.assertEqual(run_tb.run_pairs(cfg, runner, 4, "2026-12-09T20:00:00Z"), 7)
                events = [row["event"] for row in run_tb.read_jsonl(run_tb.results_path(cfg))]
                self.assertEqual(events.count("trial_start"), 1)
                self.assertNotIn("trial_end", events)
                self.assertNotIn("pair_end", events)

    def test_middle_error_or_refusal_does_not_fail_the_trial(self):
        trial = "mid"
        first = {**self._good_end(trial), "id": "e0", "status": 500, "stop_reason": "refusal"}
        second = {**self._good_end(trial), "id": "e1"}
        for agent in ("holdfast", "terminus2"):
            row = self._finish(agent, trial, self._result_payload(), None, [first, second])
            self.assertEqual(row["fail_reasons"], [])
            self.assertTrue(row["passed"])
            self.assertTrue(row["verifier_passed"])

    def test_reward_valid_false_is_not_a_pass(self):
        trial = "invalid"
        row = self._finish("holdfast", trial, self._result_payload(valid=False), None, [self._good_end(trial)])
        self.assertFalse(row["verifier_passed"])
        self.assertIn("no_valid_reward", row["fail_reasons"])
        self.assertFalse(row["passed"])
        oracle = self._finish("oracle", trial, self._result_payload(valid=False), None, [])
        self.assertFalse(oracle["passed"])
        self.assertEqual(oracle["fail_reasons"], ["no_valid_reward"])

    def _write_limits(self, limits):
        for name, timeout in limits.items():
            (self.tasks / name / "task.toml").write_text(
                "\n".join([
                    "[agent]", f"timeout_sec = {timeout}",
                    "[environment]", f'docker_image = "{self.images[name]}"', "",
                ]),
                encoding="utf-8",
            )

    def _write_selection(self, order):
        self.out.mkdir(exist_ok=True)
        (self.out / "selection.json").write_text(json.dumps({
            "n_available": len(order), "n_tasks": len(order), "order": order, "seed": self.cfg["seed"],
            "sha256": {name: hashlib.sha256((self.tasks / name / "task.toml").read_bytes()).hexdigest() for name in order},
        }, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def test_task_timeouts_accept_floats_and_refuse_a_missing_agent_timeout(self):
        self._write_limits({"alpha": "750.5"})
        self.assertEqual(run_tb.task_timeouts(self.cfg, "alpha"), {"agent": 751, "verifier": 0, "build": 600})
        for bad in ("0", "-1.0", "true", '"900"', "inf", "nan"):
            self._write_limits({"alpha": bad})
            with self.subTest(bad), self.assertRaises(run_tb.ConfigError):
                run_tb.task_timeouts(self.cfg, "alpha")
        path = self.tasks / "alpha" / "task.toml"
        path.write_text(path.read_text(encoding="utf-8").replace("timeout_sec", "other"), encoding="utf-8")
        with self.assertRaises(run_tb.ConfigError):
            run_tb.task_timeouts(self.cfg, "alpha")

    def test_not_run_budget_reason_covers_the_pairs_waiting_at_the_stop(self):
        self._write_limits({"alpha": "60.0", "bravo": "3000.0", "charlie": "900.0"})
        self._write_selection(["alpha", "bravo", "charlie"])
        (self.out / "results.jsonl").write_text(json.dumps(
            {"event": "stop", "reason": "budget", "index": 2, "pending": [2, 0], "ts": "2026-12-09T00:30:00Z"}) + "\n", encoding="utf-8")
        summary = run_tb.summarize(self.cfg)
        self.assertEqual({row["task"]: row["reason"] for row in summary["not_run"]},
                         {"alpha": "budget", "bravo": "not finished", "charlie": "budget"})

    def test_need_is_checked_again_after_waiting_for_the_budget(self):
        self._write_limits({"alpha": "600.0", "bravo": "600.0"})
        self._write_selection(["alpha", "bravo"])
        cfg = dict(self.cfg, n_tasks=2, parallel_pairs=2, budget_usd=7)
        run_tb.prereg(cfg, FakeRunner())
        runner = FakeRunner()
        # need is 2400 s. The second pair waits for the budget; by then the clock is past its last start time.
        original = run_tb.run_one_pair

        def slow(*args, **kwargs):
            threading.Event().wait(0.2)
            runner.now_value = FIXED_NOW + timedelta(seconds=1200)
            return original(*args, **kwargs)

        buf = io.StringIO()
        run_tb.run_one_pair = slow
        try:
            with contextlib.redirect_stdout(buf):
                code = run_tb.run_pairs(cfg, runner, max_pairs=2, deadline="2026-12-09T12:50:00Z")
        finally:
            run_tb.run_one_pair = original
        self.assertEqual(code, 0)
        self.assertEqual({row["task"] for row in self.rows() if row["event"] == "trial_start"}, {"alpha"})
        self.assertIn("defer 1 bravo", buf.getvalue())

    def test_recorded_command_lines_are_the_real_ones(self):
        self.preregister(self.cfg)
        document = json.loads((self.repo / "docs" / "evidence" / "terminal-bench" / "preregistration.json").read_text(encoding="utf-8"))
        self.assertEqual(document["command"], "bench/harbor/run_tb.py --config <config> run --max-pairs <n> --deadline <UTC>")
        self.assertEqual(document["config"]["parallel_pairs"], 1)
        self.assertEqual(document["config"]["out_dir"], run_tb.public_path(self.out))
        self.assertNotIn("key_file", document["config"])
        self.assertNotIn("markers", document["config"])
        home = str(Path.home())
        argv = ["bench/harbor/run_tb.py", "--config", home + "/c.json", "run", "--max-pairs", "1", "--deadline", "2026-12-09T14:00:00Z"]
        self.assertEqual(run_tb.run_pairs(self.cfg, FakeRunner(), 1, "2026-12-09T14:00:00Z", argv=argv), 0)
        start = [row for row in self.rows() if row["event"] == "run_start"]
        self.assertEqual(len(start), 1)
        self.assertEqual(start[0]["argv"], argv[:2] + ["~/c.json"] + argv[3:])
        order = run_tb.load_selection(self.cfg)["order"]
        index = next(i for i in range(len(order)) if not run_tb.has_pair_end(self.cfg, i))
        self.assertEqual(run_tb.pair(self.cfg, FakeRunner(), index), 0)
        self.assertEqual(sum(row["event"] == "run_start" for row in self.rows()), 2)

    def test_a_second_interruption_names_its_reason(self):
        self.preregister(self.cfg)
        task = run_tb.load_selection(self.cfg)["order"][0]
        rows = []
        for attempt in (1, 2):
            rows.append({"event": "trial_start", "index": 0, "task": task, "agent": "holdfast", "attempt": attempt,
                         "trial_id": f"00-{task}-holdfast-a{attempt}", "ts": "2026-12-09T00:00:00Z"})
            if attempt == 1:
                rows.append(dict(rows[-1], event="trial_interrupted"))
        (self.out / "results.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        self.assertEqual(run_tb.pair(self.cfg, FakeRunner(), 0), 0)
        end = [row for row in self.rows() if row["event"] == "trial_end" and row["agent"] == "holdfast"]
        self.assertEqual(end[0]["fail_reasons"], ["interrupted_twice"])
        self.assertFalse(end[0]["verifier_passed"])
        entry = run_tb.summarize(self.cfg)["tasks"][0]
        self.assertEqual(entry["holdfast"]["fail_reasons"], ["interrupted_twice"])
        self.assertFalse(entry["holdfast"]["verifier_passed"])

    def test_image_pull_has_a_time_limit(self):
        runner = FakeRunner()
        run_tb.pull_image(self.cfg, runner, "alpha")
        self.assertEqual(runner.calls[0]["timeout"], run_tb.PULL_TIMEOUT)

    def test_denominator_text_matches_the_pass_rule(self):
        self.preregister(self.cfg)
        text = (self.repo / "docs" / "evidence" / "terminal-bench" / "preregistration.md").read_text(encoding="utf-8")
        self.assertNotIn("Every error, timeout, cap hit, or model refusal", text)
        self.assertIn("when it ends the trial's last model call", text)

    def test_an_aborted_oracle_check_writes_no_result(self):
        runner = FakeRunner()
        inner = runner.run

        def run(cmd, env, cwd, timeout):
            if "--job-name" in cmd:
                runner.abort = True
            return inner(cmd, env, cwd, timeout)

        runner.run = run
        self.assertEqual(run_tb.oracle(self.cfg, runner, 2), 143)
        rows = [json.loads(line) for line in (self.out / "oracle.jsonl").read_text(encoding="utf-8").splitlines()]
        self.assertEqual([row["event"] for row in rows], ["trial_start"])

    def test_oracle_passes_on_the_harbor_result_alone(self):
        trial = "orc"
        ledger = [self._good_end(trial), {"event": "refused", "id": "r", "trial": trial, "reason": "TRIAL_CAP"}]
        row = self._finish("oracle", trial, self._result_payload(stop=None), None, ledger)
        self.assertTrue(row["passed"])
        self.assertEqual(row["fail_reasons"], [])
        self.assertTrue(row["verifier_passed"])
        failed = self._finish("oracle", trial, self._result_payload(), "harbor exit 2", [])
        self.assertFalse(failed["passed"])
        self.assertEqual(failed["fail_reasons"], ["harbor_error"])

    def test_short_need_starts_before_the_old_45_minute_mark(self):
        for name in TASKS:
            image = self.images[name]
            (self.tasks / name / "task.toml").write_text(
                "\n".join([
                    "[agent]", "timeout_sec = 60",
                    "[verifier]", "timeout_sec = 10",
                    "[environment]", f'docker_image = "{image}"', "build_timeout_sec = 30",
                    "",
                ]),
                encoding="utf-8",
            )
        self.preregister(self.cfg)
        runner = FakeRunner()
        self.assertEqual(run_tb.run_pairs(self.cfg, runner, max_pairs=1, deadline="2026-12-09T12:30:00Z"), 0)
        self.assertEqual(len(harbor_runs(runner)), 2)

    def test_a_long_task_is_deferred_and_the_next_one_runs(self):
        for name, timeout in (("alpha", 3000), ("bravo", 60)):
            (self.tasks / name / "task.toml").write_text(
                "\n".join([
                    "[agent]", f"timeout_sec = {timeout}",
                    "[environment]", f'docker_image = "{self.images[name]}"',
                    "",
                ]),
                encoding="utf-8",
            )
        cfg = dict(self.cfg, n_tasks=2)
        selection = {
            "n_available": 2,
            "n_tasks": 2,
            "order": ["alpha", "bravo"],
            "seed": cfg["seed"],
            "sha256": {
                "alpha": hashlib.sha256((self.tasks / "alpha" / "task.toml").read_bytes()).hexdigest(),
                "bravo": hashlib.sha256((self.tasks / "bravo" / "task.toml").read_bytes()).hexdigest(),
            },
        }
        self.out.mkdir(exist_ok=True)
        (self.out / "selection.json").write_text(json.dumps(selection, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        run_tb.prereg(cfg, FakeRunner())
        runner = FakeRunner()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = run_tb.run_pairs(cfg, runner, max_pairs=2, deadline="2026-12-09T13:00:00Z")
        self.assertEqual(code, 0)
        started = {row["task"] for row in self.rows() if row["event"] == "trial_start"}
        self.assertEqual(started, {"bravo"})
        self.assertIn("alpha", buf.getvalue())

    def test_pair_follows_the_time_rule_when_it_has_a_deadline(self):
        self.preregister(self.cfg)
        runner = FakeRunner()
        self.assertEqual(run_tb.pair(self.cfg, runner, 0, deadline="2026-12-09T12:10:00Z"), 0)
        self.assertEqual(harbor_runs(runner), [])
        self.assertEqual([(row["event"], row["reason"]) for row in self.rows()], [("defer", "time")])
        self.assertEqual(run_tb.pair(self.cfg, runner, 0, deadline="2026-12-09T12:40:00Z"), 0)
        self.assertEqual(len(harbor_runs(runner)), 2)

    def test_oracle_time_never_changes_which_pairs_run(self):
        # Each agent trial takes 600 s and the deadline leaves room for exactly the four pairs, one after the other.
        deadline = "2026-12-09T13:40:00Z"
        self.preregister(self.cfg)
        runner = FakeRunner()
        original = runner.run

        def timed(cmd, env, cwd, timeout):
            if len(cmd) > 1 and cmd[1] == "run":
                runner.now_value += timedelta(seconds=5000 if agent_of(cmd) == "oracle" else 600)
            return original(cmd, env, cwd, timeout)

        runner.run = timed
        self.assertEqual(run_tb.run_pairs(self.cfg, runner, max_pairs=30, deadline=deadline), 0)
        rows = self.rows()
        self.assertEqual([row["index"] for row in rows if row["event"] == "pair_end"], [0, 1, 2, 3])
        self.assertFalse([row for row in rows if row.get("agent") == "oracle"])

    def test_oracle_sample_waits_for_pairs_that_still_fit(self):
        self.preregister(self.cfg)
        self.assertEqual(run_tb.run_pairs(self.cfg, FakeRunner(), max_pairs=2, deadline="2026-12-09T14:00:00Z"), 0)
        runner = FakeRunner()
        # need of an open pair is 2400 s, of an oracle 1500 s.
        self.assertEqual(run_tb.oracle_sample(self.cfg, runner, "2026-12-09T14:00:00Z"), 6)
        self.assertEqual(harbor_runs(runner), [])
        self.assertEqual(run_tb.oracle_sample(self.cfg, runner, "2026-12-09T12:30:00Z"), 0)
        self.assertEqual([agent_of(call["cmd"]) for call in harbor_runs(runner)], ["oracle", "oracle"])
        # No pair starts any more once the budget is gone, so the oracles need not wait.
        (self.out / "results.jsonl").write_text("".join(
            json.dumps(row) + "\n" for row in self.rows() if row.get("agent") != "oracle"), encoding="utf-8")
        (self.out / "ledger.jsonl").write_text(json.dumps(
            {"event": "end", "id": "x", "trial": "other", "cost_usd": 55}) + "\n", encoding="utf-8")
        self.assertEqual(run_tb.oracle_sample(self.cfg, FakeRunner(), "2026-12-09T14:00:00Z"), 0)

    def test_images_on_disk_stay_under_the_limit(self):
        self._write_limits({"alpha": "900.0", "bravo": "800.0", "charlie": "100.0", "delta": "90.0"})
        self._write_selection(["alpha", "bravo", "charlie", "delta"])
        self._write_sizes({"alpha": 17, "bravo": 16, "charlie": 2, "delta": 2})
        cfg = dict(self.cfg, parallel_pairs=3)
        run_tb.prereg(cfg, FakeRunner())
        runner = FakeRunner()
        original = runner.run
        sizes = {self.images["alpha"]: 17, self.images["bravo"]: 16, self.images["charlie"]: 2, self.images["delta"]: 2}
        lock = threading.Lock()
        held = {}
        seen = []
        small = threading.Event()

        def run(cmd, env, cwd, timeout):
            if list(cmd[:2]) == ["docker", "pull"]:
                with lock:
                    held[cmd[-1]] = sizes[cmd[-1]]
                    seen.append((cmd[-1], sum(held.values())))
                    if len(held) == 3:
                        small.set()
            if len(cmd) > 1 and cmd[1] == "run" and "00-alpha" in " ".join(cmd):
                # alpha stays until both small tasks run beside it, so bravo was passed over for them.
                self.assertTrue(small.wait(10))
            if list(cmd[:3]) == ["docker", "image", "rm"]:
                with lock:
                    held.pop(cmd[-1])
            return original(cmd, env, cwd, timeout)

        runner.run = run
        self.assertEqual(run_tb.run_pairs(cfg, runner, max_pairs=4, deadline="2026-12-09T14:00:00Z"), 0)
        self.assertLessEqual(max(total for _image, total in seen) * 10**9, run_tb.IMAGE_DISK_LIMIT)
        self.assertEqual([image for image, _total in seen][-1], self.images["bravo"])
        self.assertEqual({row["index"] for row in self.rows() if row["event"] == "pair_end"}, {0, 1, 2, 3})

    def test_a_reader_never_sees_half_a_row(self):
        path = self.root / "rows.jsonl"
        real = os.write
        halfway = threading.Event()

        def slow(fd, data):
            if b"torn" not in data:
                return real(fd, data)
            half = len(data) // 2
            real(fd, data[:half])
            halfway.set()
            time.sleep(0.2)
            return half + real(fd, data[half:])

        run_tb.append_jsonl(path, {"event": "first"})
        with mock.patch.object(run_tb.os, "write", slow):
            writer = threading.Thread(target=run_tb.append_jsonl, args=(path, {"event": "torn", "pad": "x" * 500}))
            writer.start()
            self.assertTrue(halfway.wait(5))
            rows = run_tb.read_jsonl(path)
            writer.join()
        self.assertEqual([row["event"] for row in rows], ["first", "torn"])

    def test_a_failed_pair_ends_the_run_with_its_exit_code(self):
        self.preregister(self.cfg)
        runner = FakeRunner()
        with mock.patch.object(run_tb, "record_image", side_effect=OSError("disk")):
            code = run_tb.run_pairs(self.cfg, runner, max_pairs=4, deadline="2026-12-09T20:00:00Z")
        self.assertEqual(code, 1)
        pulls = [call["cmd"][-1] for call in runner.calls if call["op"] == "run" and call["cmd"][:2] == ["docker", "pull"]]
        self.assertEqual(len(pulls), 1)
        self.assertFalse([row for row in self.rows() if row["event"] == "pair_end"])

    def test_oracle_sample_starts_no_oracle_past_the_deadline(self):
        self.preregister(self.cfg)
        self.assertEqual(run_tb.run_pairs(self.cfg, FakeRunner(), max_pairs=4, deadline="2026-12-09T20:00:00Z"), 0)
        # oracle_need is 600 + 300 + 600 s.
        for deadline, count in (("2026-12-09T12:24:59Z", 0), ("2026-12-09T12:25:00Z", 4)):
            runner = FakeRunner()
            self.assertEqual(run_tb.oracle_sample(self.cfg, runner, deadline), 0)
            self.assertEqual(len(harbor_runs(runner)), count)
        removed = [call["cmd"][-1] for call in runner.calls if call["op"] == "run" and call["cmd"][:3] == ["docker", "image", "rm"]]
        self.assertEqual(sorted(removed), sorted(self.images[task] for task in run_tb.load_selection(self.cfg)["order"]))

    def test_a_started_pair_is_finished_whatever_the_budget_says(self):
        self.preregister(self.cfg)
        task = run_tb.load_selection(self.cfg)["order"][0]
        self.out.mkdir(exist_ok=True)
        start = {"event": "trial_start", "index": 0, "task": task, "agent": "holdfast", "attempt": 1,
                 "trial_id": f"00-{task}-holdfast-a1", "ts": "2026-12-09T00:00:00Z"}
        (self.out / "results.jsonl").write_text(json.dumps(start) + "\n", encoding="utf-8")
        (self.out / "ledger.jsonl").write_text(json.dumps(
            {"event": "end", "id": "x", "trial": "other", "cost_usd": 59}) + "\n", encoding="utf-8")
        self.assertEqual(run_tb.run_pairs(self.cfg, FakeRunner(), max_pairs=4, deadline="2026-12-09T20:00:00Z"), 4)
        rows = self.rows()
        self.assertEqual([row["index"] for row in rows if row["event"] == "pair_end"], [0])
        self.assertEqual([row["pending"] for row in rows if row["event"] == "stop"], [[1, 2, 3]])

    def test_images_left_by_a_killed_run_are_removed_first(self):
        # alpha's run is killed, then alpha no longer fits the time. Its image must not stay beside bravo's.
        self._write_limits({"alpha": "3600.0", "bravo": "1800.0", "charlie": "90.0", "delta": "60.0"})
        self._write_selection(["alpha", "bravo", "charlie", "delta"])
        self._write_sizes({"alpha": 21.6, "bravo": 21.6})
        run_tb.prereg(self.cfg, FakeRunner())
        disk = {"other/project:1"}

        def track(runner, kill=False):
            original = runner.run

            def run(cmd, env, cwd, timeout):
                if list(cmd[:2]) == ["docker", "pull"]:
                    disk.add(cmd[-1])
                    self.assertFalse({self.images["alpha"], self.images["bravo"]} <= disk)
                if list(cmd[:3]) == ["docker", "image", "rm"]:
                    disk.discard(cmd[-1])
                if list(cmd[:3]) == ["docker", "image", "ls"]:
                    return 0, "\n".join(sorted(disk)) + "\n"
                if kill and len(cmd) > 1 and cmd[1] == "run":
                    runner.abort = True
                    runner.abort_signal = signal.SIGTERM
                return original(cmd, env, cwd, timeout)

            runner.run = run
            return runner

        def killed():
            self.assertEqual(run_tb.run_pairs(self.cfg, track(FakeRunner(), kill=True), 4, "2026-12-09T15:00:00Z"), 143)
            self.assertIn(self.images["alpha"], disk)

        killed()
        # 5000 s left: bravo (2 x 2100 + 600) fits, alpha (2 x 3900 + 600) does not.
        self.assertEqual(run_tb.run_pairs(self.cfg, track(FakeRunner()), 4, "2026-12-09T13:23:20Z"), 0)
        self.assertEqual(disk, {"other/project:1"})
        self.assertEqual({row["index"] for row in self.rows() if row["event"] == "pair_end"}, {1, 2, 3})
        # `oracle-sample` and `pair` start from a clean disk too.
        disk.add(self.images["alpha"])
        self.assertEqual(run_tb.oracle_sample(self.cfg, track(FakeRunner()), "2026-12-09T13:23:20Z"), 0)
        self.assertEqual(disk, {"other/project:1"})
        disk.add(self.images["bravo"])
        self.assertEqual(run_tb.pair(self.cfg, track(FakeRunner()), 0), 0)
        self.assertEqual(disk, {"other/project:1"})

    def test_pairs_start_longest_need_first(self):
        self._write_limits({"alpha": "60.0", "bravo": "3000.0", "charlie": "900.0", "delta": "900.0"})
        self._write_selection(["alpha", "charlie", "bravo", "delta"])
        run_tb.prereg(self.cfg, FakeRunner())
        self.assertEqual(run_tb.run_pairs(self.cfg, FakeRunner(), max_pairs=4, deadline="2026-12-09T20:00:00Z"), 0)
        self.assertEqual([row["task"] for row in self.rows() if row["event"] == "pair_end"], ["bravo", "charlie", "delta", "alpha"])

    def test_a_marker_during_the_run_starts_no_new_pair(self):
        self.preregister(self.cfg)
        runner = FakeRunner()
        original = runner.run

        def run(cmd, env, cwd, timeout):
            if len(cmd) > 1 and cmd[1] == "run":
                self.marker.write_text("", encoding="utf-8")
            return original(cmd, env, cwd, timeout)

        runner.run = run
        self.assertEqual(run_tb.run_pairs(self.cfg, runner, max_pairs=4, deadline="2026-12-09T20:00:00Z"), 3)
        self.assertEqual([row["index"] for row in self.rows() if row["event"] == "pair_end"], [0])

    def test_image_sizes_are_required_and_preregistered(self):
        self.preregister(self.cfg)
        base = self.repo / "docs" / "evidence" / "terminal-bench"
        document = json.loads((base / "preregistration.json").read_text(encoding="utf-8"))
        self.assertEqual(document["image_bytes"], {name: 10**9 for name in document["order"]})
        self.assertEqual(document["image_disk_limit_bytes"], run_tb.IMAGE_DISK_LIMIT)
        self.assertLess(run_tb.IMAGE_DISK_LIMIT, 30 * 10**9)
        first = document["order"][0]
        self._write_sizes({first: 2})
        with self.assertRaises(run_tb.ConfigError) as caught:
            run_tb.run_pairs(self.cfg, FakeRunner(), max_pairs=1, deadline="2026-12-09T14:00:00Z")
        self.assertIn("image_bytes", str(caught.exception))
        self._write_sizes({first: 31})
        with self.assertRaises(run_tb.ConfigError):
            run_tb.prereg(self.cfg, FakeRunner())
        self._write_sizes({})
        path = self.tasks / first / "task.toml"
        path.write_text(path.read_text(encoding="utf-8").replace(self.images[first], "tb2-test/other:1"), encoding="utf-8")
        with self.assertRaises(run_tb.ConfigError) as caught:
            run_tb.prereg(self.cfg, FakeRunner())
        self.assertIn("names another image", str(caught.exception))
        (base / "image-sizes.json").unlink()
        with self.assertRaises(run_tb.ConfigError):
            run_tb.prereg(self.cfg, FakeRunner())

    def test_stop_rule_keeps_a_margin_for_the_requests_in_flight(self):
        # cap 2: two trials need 2 x (2 + 1.5) = 7 USD of room.
        self.preregister(self.cfg)
        for spent, code in ((53.5, 4), (53, 0)):
            (self.out / "ledger.jsonl").write_text(json.dumps(
                {"event": "end", "id": "x", "trial": "other", "cost_usd": spent}) + "\n", encoding="utf-8")
            self.assertEqual(run_tb.pair(self.cfg, FakeRunner(), 0), code)

    def _ended(self, index, task, agents=("holdfast", "terminus2")):
        return [{"event": "trial_end", "index": index, "task": task, "agent": agent, "attempt": 1, "passed": True,
                 "reward": 1.0, "reward_valid": True, "trial_id": f"{index:02d}-{task}-{agent}-a1",
                 "ts": "2026-12-09T00:00:00Z"} for agent in agents]

    def test_summary_names_why_a_pair_is_left_out(self):
        order = ["alpha", "bravo", "charlie", "delta", "echo"]
        self._write_selection(order)
        rows = [
            *self._ended(0, "alpha"),
            *self._ended(1, "bravo"), {"event": "pair_end", "index": 1, "task": "bravo", "ts": "2026-12-09T00:00:00Z"},
            {"event": "defer", "index": 2, "task": "charlie", "reason": "time", "ts": "2026-12-09T00:00:00Z"},
            *self._ended(3, "delta", ("holdfast",)),
            {"event": "stop", "reason": "budget", "index": 4, "pending": [4], "ts": "2026-12-09T00:00:00Z"},
        ]
        (self.out / "results.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        # bravo: Terminus 2 was cut off because the whole budget was used, not because of its own cap.
        (self.out / "ledger.jsonl").write_text(json.dumps(
            {"event": "refused", "id": "r", "trial": "01-bravo-terminus2-a1", "reason": "GLOBAL_BUDGET"}) + "\n", encoding="utf-8")
        summary = run_tb.summarize(self.cfg)
        self.assertEqual([row["task"] for row in summary["tasks"]], ["alpha"])
        self.assertEqual({row["task"]: row["reason"] for row in summary["not_run"]},
                         {"bravo": "budget", "charlie": "time", "delta": "not finished", "echo": "budget"})

    def test_failed_cleanup_keeps_the_holdfast_result(self):
        self.preregister(self.cfg)
        runner = FakeRunner()

        def broken(*_args, **_kwargs):
            raise RuntimeError("cleanup failed")

        stop = runner.stop
        runner.stop_profile_database = broken
        runner.stop = lambda handle: broken() if "holdfast_server.ts" in " ".join(handle.cmd) else stop(handle)
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            self.assertEqual(run_tb.pair(self.cfg, runner, 0), 0)
        end = next(row for row in self.rows() if row["event"] == "trial_end" and row["agent"] == "holdfast")
        self.assertEqual(end["reward"], 1.0)
        self.assertTrue(end["verifier_passed"])
        self.assertNotIn("harbor_error", end["fail_reasons"])
        self.assertEqual(err.getvalue().count("cleanup failed"), 2)

    def test_need_counts_only_the_trials_still_to_run(self):
        self.preregister(self.cfg)
        task = run_tb.load_selection(self.cfg)["order"][0]
        (self.out / "results.jsonl").write_text("".join(
            json.dumps(row) + "\n" for row in self._ended(0, task, ("holdfast",))), encoding="utf-8")
        runner = FakeRunner()
        # 1500 s are left: enough for one trial (900 + 600), not for two.
        self.assertEqual(run_tb.run_pairs(self.cfg, runner, max_pairs=4, deadline="2026-12-09T12:25:00Z"), 0)
        self.assertEqual([agent_of(call["cmd"]) for call in harbor_runs(runner)], ["terminus-2"])

    def test_task_digest_covers_every_file(self):
        before = run_tb.task_tree_sha256(self.tasks, "alpha")
        (self.tasks / "alpha" / "tests").mkdir()
        extra = self.tasks / "alpha" / "tests" / "test_outputs.py"
        extra.write_text("assert True\n", encoding="utf-8")
        added = run_tb.task_tree_sha256(self.tasks, "alpha")
        extra.write_text("assert 1\n", encoding="utf-8")
        self.assertEqual(len({before, added, run_tb.task_tree_sha256(self.tasks, "alpha")}), 3)

    def test_oracle_sample_runs_the_longest_closed_pair_first(self):
        for name, timeout in (("alpha", 3000), ("bravo", 60)):
            (self.tasks / name / "task.toml").write_text(
                "\n".join([
                    "[agent]", f"timeout_sec = {timeout}",
                    "[environment]", f'docker_image = "{self.images[name]}"',
                    "",
                ]),
                encoding="utf-8",
            )
        cfg = dict(self.cfg, n_tasks=2)
        selection = {
            "n_available": 2, "n_tasks": 2, "order": ["bravo", "alpha"], "seed": cfg["seed"],
            "sha256": {
                name: hashlib.sha256((self.tasks / name / "task.toml").read_bytes()).hexdigest()
                for name in ("alpha", "bravo")
            },
        }
        self.out.mkdir(exist_ok=True)
        (self.out / "selection.json").write_text(json.dumps(selection, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        rows = [*self._ended(0, "bravo"), *self._ended(1, "alpha")]
        rows += [{"event": "pair_end", "index": index, "task": task, "ts": "2026-12-09T00:00:00Z"}
                 for index, task in enumerate(("bravo", "alpha"))]
        (self.out / "results.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        runner = FakeRunner()
        self.assertEqual(run_tb.oracle_sample(cfg, runner, "2026-12-09T18:00:00Z"), 0)
        self.assertEqual([agent_of(call["cmd"]) for call in harbor_runs(runner)], ["oracle", "oracle"])
        jobs = [call["cmd"][call["cmd"].index("--job-name") + 1] for call in harbor_runs(runner)]
        self.assertTrue(jobs[0].startswith("01-alpha-oracle-"))
        self.assertTrue(jobs[1].startswith("00-bravo-oracle-"))

    def test_pair_names_the_preregistration_keys_that_differ(self):
        self.preregister(self.cfg)
        path = self.repo / "docs" / "evidence" / "terminal-bench" / "preregistration.json"
        document = json.loads(path.read_text(encoding="utf-8"))
        document["seed"] = document["seed"] + 1
        path.write_text(json.dumps(document, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        with self.assertRaises(run_tb.ConfigError) as caught:
            run_tb.pair(self.cfg, FakeRunner(), 0)
        self.assertIn("seed", str(caught.exception))

    def test_pair_refuses_when_the_preregistration_file_is_missing(self):
        run_tb.select(self.cfg)
        with self.assertRaises(run_tb.ConfigError) as caught:
            run_tb.run_pairs(self.cfg, FakeRunner(), max_pairs=1, deadline="2026-12-09T13:00:00Z")
        self.assertIn("preregistration.json", str(caught.exception))

    def test_prereg_refuses_a_dirty_tree_and_allows_the_makefile(self):
        import subprocess
        notes = self.repo / "notes.txt"
        notes.write_text("one\n", encoding="utf-8")
        env = self._git_env()
        subprocess.run(["git", "-C", str(self.repo), "add", "notes.txt"], check=True, env=env, capture_output=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "notes"], check=True, env=env, capture_output=True)
        notes.write_text("two\n", encoding="utf-8")
        run_tb.select(self.cfg)
        with self.assertRaises(run_tb.ConfigError) as caught:
            run_tb.prereg(self.cfg, FakeRunner())
        self.assertIn("notes.txt", str(caught.exception))
        subprocess.run(["git", "-C", str(self.repo), "checkout", "--", "notes.txt"], check=True, env=env, capture_output=True)
        makefile = self.repo / "Makefile"
        makefile.write_text("all:\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.repo), "add", "Makefile"], check=True, env=env, capture_output=True)
        subprocess.run(["git", "-C", str(self.repo), "commit", "-q", "-m", "make"], check=True, env=env, capture_output=True)
        makefile.write_text("all:\n\ttrue\n", encoding="utf-8")
        run_tb.prereg(self.cfg, FakeRunner())
        document = json.loads((self.repo / "docs" / "evidence" / "terminal-bench" / "preregistration.json").read_text(encoding="utf-8"))
        self.assertEqual(len(document["git_sha"]), 40)

    def test_compose_project_and_open_trial_cleanup(self):
        self.assertEqual(run_tb.compose_project("Task__Abc"), "task__abc__env")
        self.assertEqual(run_tb.compose_project(".Hidden"), "0-hidden__env")
        self.preregister(self.cfg)
        task = run_tb.load_selection(self.cfg)["order"][0]
        trial = f"00-{task}-holdfast-a1"
        self.out.mkdir(exist_ok=True)
        (self.out / "results.jsonl").write_text(json.dumps({
            "event": "trial_start", "index": 0, "task": task, "agent": "holdfast",
            "attempt": 1, "trial_id": trial, "ts": "2026-12-09T00:00:00Z",
        }) + "\n", encoding="utf-8")
        (self.out / "jobs" / trial / "Task__Abc").mkdir(parents=True)
        runner = FakeRunner()
        seen = {"ps": 0}

        def run(cmd, env, cwd, timeout):
            argv = [str(part) for part in cmd]
            if argv[:2] == ["docker", "ps"]:
                seen["ps"] += 1
                runner.calls.append({"op": "run", "cmd": argv, "env": dict(env), "cwd": str(cwd), "timeout": timeout})
                if seen["ps"] == 1:
                    return 0, "cid1\n"
                return 0, ""
            return FakeRunner.run(runner, cmd, env, cwd, timeout)

        runner.run = run
        self.assertEqual(run_tb.cleanup_open_trials(self.cfg, runner), 0)
        self.assertIn(["docker", "rm", "-f", "cid1"], [call["cmd"] for call in runner.calls])
        self.assertIn("label=com.docker.compose.project=task__abc__env", " ".join(
            " ".join(call["cmd"]) for call in runner.calls
        ))
        stuck = FakeRunner()
        stuck.ps_text = "cid1\n"
        self.assertEqual(run_tb.cleanup_open_trials(self.cfg, stuck), 1)

    def test_summary_unsettled_includes_dangling_reserve_and_incomplete(self):
        order = ["t0"]
        self.out.mkdir()
        (self.out / "selection.json").write_text(json.dumps({
            "seed": 1, "n_tasks": 1, "n_available": 1, "order": order, "sha256": {"t0": "abc"},
        }, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        (self.repo / "docs" / "evidence" / "terminal-bench").mkdir(parents=True, exist_ok=True)
        rows = [
            {"event": "run_start", "argv": ["bench/harbor/run_tb.py", "run"], "deadline": "2026-12-09T13:00:00Z",
             "git_sha": "a" * 40, "prereg_sha256": "b" * 64, "ts": "2026-12-09T00:00:00Z"},
            {"event": "image", "task": "t0", "image": "tb2-test/t0:1", "repo_digests": ["repo@sha256:abc"], "ts": "2026-12-09T00:00:01Z"},
            {"event": "trial_end", "index": 0, "task": "t0", "agent": "holdfast", "attempt": 1,
             "trial_id": "00-t0-holdfast-a1", "passed": True, "reward": 1.0, "reward_valid": True,
             "verifier_passed": True, "fail_reasons": [], "holdfast_metadata": {"stop_reason": "completed"},
             "ts": "2026-12-09T00:00:02Z"},
            {"event": "trial_end", "index": 0, "task": "t0", "agent": "terminus2", "attempt": 1,
             "trial_id": "00-t0-terminus2-a1", "passed": False, "reward": 1.0, "reward_valid": True,
             "verifier_passed": True, "fail_reasons": ["cap"], "ts": "2026-12-09T00:00:03Z"},
            {"event": "trial_end", "index": 0, "task": "t0", "agent": "oracle", "attempt": 1,
             "trial_id": "00-t0-oracle-a1", "passed": True, "reward": 1.0, "reward_valid": True,
             "ts": "2026-12-09T00:00:04Z"},
            {"event": "pair_end", "index": 0, "task": "t0", "ts": "2026-12-09T00:00:05Z"},
        ]
        (self.out / "results.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        ledger = [
            {"event": "end", "id": "done", "trial": "00-t0-holdfast-a1", "status": 200, "cost_usd": 1.25,
             "incomplete": True, "usage": {"input_tokens": 1, "output_tokens": 1, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0},
             "ts": "2026-12-09T00:00:02Z"},
            {"event": "start", "id": "open", "trial": "00-t0-holdfast-a1", "reserve_usd": 2.5, "ts": "2026-12-09T00:00:03Z"},
            {"event": "refused", "id": "r1", "trial": "00-t0-holdfast-a1", "reason": "TRIAL_CAP"},
            {"event": "refused", "id": "r2", "trial": "00-t0-holdfast-a1", "reason": "TRIAL_CAP"},
        ]
        (self.out / "ledger.jsonl").write_text("".join(json.dumps(row) + "\n" for row in ledger), encoding="utf-8")
        (self.repo / "docs" / "evidence" / "terminal-bench" / "preregistration.json").write_text(json.dumps({
            "git_sha": "c" * 40, "profile_sha256": "d" * 64,
        }) + "\n", encoding="utf-8")
        summary = run_tb.summarize(self.cfg)
        holdfast = summary["agents"]["holdfast"]
        self.assertEqual(holdfast["unsettled"], {"requests": 2, "usd": 3.75})
        self.assertEqual(holdfast["usd_total"], 3.75)
        self.assertEqual(holdfast["cap_hit_trials"], 1)
        self.assertEqual(holdfast["cap_refusals"], 2)
        self.assertEqual(holdfast["verifier_passed"], 1)
        self.assertEqual(holdfast["agent_stop_reasons"], {"completed": 1})
        self.assertEqual(holdfast["fail_reasons"], {})
        self.assertEqual(summary["agents"]["terminus2"]["fail_reasons"], {"cap": 1})
        self.assertEqual(summary["git_sha"], "c" * 40)
        self.assertEqual(summary["profile_sha256"], "d" * 64)
        self.assertEqual(summary["commands"], [["bench/harbor/run_tb.py", "run"]])
        self.assertEqual(summary["images"]["t0"], ["repo@sha256:abc"])
        self.assertEqual(summary["oracle_not_run"], [])

    def test_run_start_and_image_digest_are_recorded(self):
        self.preregister(self.cfg)
        runner = FakeRunner()
        original = runner.run

        def run(cmd, env, cwd, timeout):
            argv = [str(part) for part in cmd]
            if argv[:3] == ["docker", "image", "inspect"]:
                runner.calls.append({"op": "run", "cmd": argv, "env": dict(env), "cwd": str(cwd), "timeout": timeout})
                return 0, '["example@sha256:abc"]'
            return original(cmd, env, cwd, timeout)

        runner.run = run
        self.assertEqual(run_tb.run_pairs(self.cfg, runner, max_pairs=1, deadline="2026-12-09T13:00:00Z"), 0)
        rows = self.rows()
        started = [row for row in rows if row["event"] == "run_start"]
        self.assertEqual(len(started), 1)
        self.assertEqual(started[0]["deadline"], "2026-12-09T13:00:00Z")
        self.assertEqual(len(started[0]["git_sha"]), 40)
        self.assertNotIn(str(Path.home()) + "/", json.dumps(started[0]))
        images = [row for row in rows if row["event"] == "image"]
        self.assertEqual(images[0]["repo_digests"], ["example@sha256:abc"])


def write_dryrun(path):
    """Record the commands pair would run for selection index 0."""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        tasks = root / "tasks"
        tasks.mkdir()
        for name in TASKS:
            directory = tasks / name
            directory.mkdir()
            (directory / "task.toml").write_text(
                f'[environment]\ndocker_image = "tb2-test/{name}:20251031"\n',
                encoding="utf-8",
            )
        out = root / "out"
        repo = root / "repo"
        repo.mkdir()
        cfg = {
            "tasks_dir": str(tasks),
            "harbor_bin": "harbor",
            "out_dir": str(out),
            "key_file": str(root / "key"),
            "budget_usd": 60,
            "trial_cap_usd": 2.5,
            "reserve_usd": 1,
            "effort": "medium",
            "seed": 20261209,
            "n_tasks": 4,
            "model": "claude-sonnet-5-5",
            "holdfast_profile": "C4-compact",
            "markers": [],
            "repo_root": str(repo),
        }
        (root / "key").write_text("unused\n", encoding="utf-8")
        selection = run_tb.select(cfg)
        runner = FakeRunner()
        code = run_tb.pair(cfg, runner, 0)
        lines = [
            f"exit {code}",
            f"index 0",
            f"task {selection['order'][0]}",
            f"order {selection['order']}",
            "",
        ]
        for number, call in enumerate(runner.calls, 1):
            if call["op"] == "run":
                lines.append(f"{number}. run")
                lines.append("  " + " ".join(call["cmd"]))
                lines.append(f"  cwd {call['cwd']}")
                for key in (
                    "PYTHONPATH",
                    "HARBOR_TELEMETRY",
                    "HOLDFAST_PLACEHOLDER_KEY",
                    "LITELLM_LOCAL_MODEL_COST_MAP",
                    "ANTHROPIC_API_KEY",
                    "ANTHROPIC_BASE_URL",
                    "ANTHROPIC_API_BASE",
                ):
                    if key in call["env"]:
                        lines.append(f"  env {key}={call['env'][key]}")
            elif call["op"] == "start":
                lines.append(f"{number}. start")
                lines.append("  " + " ".join(call["cmd"]))
                lines.append(f"  cwd {call['cwd']}")
                for key, value in sorted(call["env"].items()):
                    if key.startswith("HOLDFAST_") or key in ("PYTHONPATH", "HARBOR_TELEMETRY"):
                        shown = value
                        if key == "HOLDFAST_TOKEN_FILE":
                            shown = "<0600-token-file>"
                        lines.append(f"  env {key}={shown}")
            elif call["op"] == "stop":
                lines.append(f"{number}. stop")
                lines.append("  " + " ".join(call["cmd"]))
            elif call["op"] == "db_start":
                lines.append(f"{number}. start_profile_database container hfdev-b3-4-pg")
            elif call["op"] == "db_stop":
                lines.append(f"{number}. stop_profile_database container hfdev-b3-4-pg")
            lines.append("")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")


if __name__ == "__main__":
    unittest.main()
