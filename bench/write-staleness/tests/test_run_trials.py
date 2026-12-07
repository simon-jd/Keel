"""Resume and admission tests for the write-staleness trial driver.

The driver runs as a child in its own process group when a test has to SIGKILL
it or call StudySession.begin. Admission stand-ins, the trial host, the marker,
the pool lock and the sqlite journal are all temporary. Nothing here starts the
shared runner, Docker, or vLLM.
"""
import contextlib
import fcntl
import hashlib
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

import check_runs
from test_study_runner import World, close_inherited_flocks

REPO = Path(__file__).resolve().parents[3]
DEV_TASKS = 20261128
REG_TASKS = 20261127
PY = sys.executable


def setUpModule():
    close_inherited_flocks()


HOST_SCRIPT = r"""
import json, os, sys, time
from pathlib import Path

spec_path = Path(sys.argv[sys.argv.index("--spec") + 1])
spec = json.loads(spec_path.read_text(encoding="utf-8"))
trial_dir = Path(spec["trial_dir"])
trial_id = spec["trial_id"]
marker = trial_dir / "host-invocations.txt"
with marker.open("a", encoding="utf-8") as handle:
    handle.write(trial_id + "\n")
kill = os.environ.get("KILL_TRIAL", "")
if kill and trial_id == kill:
    time.sleep(300)
    raise SystemExit(0)
fail = os.environ.get("FAIL_TRIAL", "")
if fail and trial_id == fail:
    raise SystemExit(7)
delay = os.environ.get("HOST_SLEEP", "")
if delay:
    time.sleep(float(delay))
timing = spec["timing"]
if spec.get("scenario") == "coding":
    coding = {
        "verification": "passed",
        "suffix": "suffix",
        "original_sha256": spec["coding"]["original_sha256"],
        "final_sha256": "ab",
        "final_has_suffix": True,
        "agent_patch_applied": True,
    }
    saas = None
else:
    coding = None
    saas = {
        "expect": {"clean": {"Status": "Closed"}, "raced": {"Status": "Open"}},
        "mutation": {"Description": "changed"},
        "final_record": {"Status": "Open", "Description": "changed"},
        "agent_write_applied": True,
    }
score = {
    "trial_id": trial_id,
    "scenario": spec["scenario"],
    "arm": spec["arm"],
    "timing": timing,
    "status": "completed",
    "cause": None,
    "terminal": "finish",
    "receipt": {"timing": timing, "before": "v0", "after": "v1", "actor": "competitor"},
    "saas": saas,
    "coding": coding,
    "events": [{
        "seq": 1, "kind": "read", "target": True, "version": "v1",
        "basis_version": None, "applied": None, "model_call": 1, "tokens": 3,
    }],
    "usage": {"model_calls": 1, "tool_calls": 1, "prompt_tokens": 8, "completion_tokens": 2},
    "wall_s": 0.5,
    "started_at": "2026-12-03T00:00:00Z",
    "ended_at": "2026-12-03T00:00:01Z",
}
(trial_dir / "score-input.json").write_text(json.dumps(score) + "\n", encoding="utf-8")
released = None
if spec.get("coding") and os.environ.get("HOST_NO_RELEASE") != "1":
    released = {"workspace_id": spec["coding"]["workspace_id"], "epoch": 1}
result = {
    "trial_id": trial_id,
    "session_id": "sess-" + trial_id.replace("/", "-"),
    "status": "completed",
    "cause": None,
    "terminal": "finish",
    "released": released,
    "score_input": "score-input.json",
}
sid = result["session_id"]
(trial_dir / "transcript.jsonl").write_text(json.dumps({"kind": "request", "run_id": sid, "call_id": "a"}) + "\n"
    + json.dumps({"kind": "response", "call_id": "a", "usage": {"input": 8, "output": 2}}) + "\n")
resource = ("file://" + spec["coding"]["workspace_id"] + "/" + spec["coding"]["path"]
            if spec.get("coding") else spec["saas"]["task"]["resource"])
(trial_dir / sid).mkdir(exist_ok=True)
(trial_dir / sid / "race-receipt.json").write_text(json.dumps({
    "runId": sid, "resource": resource, "timing": timing,
    "result": {"resource": resource, "actor": "competitor", "before": "v0", "after": "v1"}}))
tmp = trial_dir / "host-result.json.tmp"
tmp.write_text(json.dumps(result) + "\n", encoding="utf-8")
os.replace(tmp, trial_dir / "host-result.json")
"""


HARNESS = r"""
import json, os, sys, time
from pathlib import Path

root = Path(sys.argv[1])
cfg = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
sys.path.insert(0, str(root / "bench" / "write-staleness"))
import run_trials
import study_runner

class FakeDB:
    def __init__(self):
        self.url = None
    def start(self):
        self.url = "postgresql://postgres:postgres@127.0.0.1:9/holdfast"
        return self.url
    def stop(self):
        return None

opts = run_trials.Options()
host = [sys.executable, cfg["host"]]
opts.host_commands = {"saas": host, "coding": host}
if cfg.get("recover") == "real":
    opts.recover = None
else:
    opts.recover = lambda paths: 0
opts.out_roots = [cfg["out_root"]]
opts.frozen_script = Path(cfg["frozen_script"])
opts.model_info = cfg["model_info"]
opts.database_factory = FakeDB
opts.host_env = cfg.get("host_env") or {}
opts.host_measuring = Path(cfg["host_measuring"])
opts.a5_exclusive = Path(cfg["a5_exclusive"])
opts.uptime = lambda: cfg.get("uptime", "10.0 20.0")
opts.containers = lambda: int(cfg.get("containers", 0))
opts.readiness_s = cfg.get("readiness_s", 5)
opts.stop_term_s = cfg.get("stop_term_s", 5)
opts.trial_timeout_s = cfg.get("trial_timeout_s", 30)
if cfg.get("git_sha"):
    opts.git_sha = cfg["git_sha"]
if cfg.get("paths"):
    item = cfg["paths"]
    opts.paths = study_runner.StudyPaths(
        deploy=item["deploy"],
        runner_json=item["runner_json"],
        runner_db=item["runner_db"],
        deployed_binary=item["deployed_binary"],
        pool_lock=item["pool_lock"],
        marker=item["marker"],
        runner_sh=item["runner_sh"],
        socket=item["socket"],
        use_rootlesskit=False,
    )
if cfg.get("build_binary"):
    binary = Path(cfg["build_binary"])
    def build_runner(tree, out_dir, binary=binary):
        return binary, study_runner.sha256_file(binary)
    opts.build_runner = build_runner
release = cfg.get("release")
if release == "fail":
    flag = Path(cfg["release_flag"])
    def release_fn(workspace, flag=flag):
        flag.write_text("called\n", encoding="utf-8")
        raise RuntimeError("release failed")
    opts.release_fn = release_fn
elif release == "ok":
    def release_fn(workspace):
        return {"epoch": int(workspace.get("epoch") or 1)}
    opts.release_fn = release_fn
if cfg.get("database_stop_fail"):
    def database_stop(name):
        raise RuntimeError("stop failed for " + str(name))
    opts.database_stop = database_stop
elif cfg.get("database_stop_log"):
    log_path = Path(cfg["database_stop_log"])
    def database_stop(name, log_path=log_path):
        if name in cfg.get("code_containers", []):
            time.sleep(cfg.get("database_stop_delay", 0))
        with log_path.open("a", encoding="utf-8") as handle:
            handle.write(str(name) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
    opts.database_stop = database_stop
else:
    opts.database_stop = lambda name: None
if "code_containers" in cfg:
    listed = list(cfg["code_containers"])
    opts.list_code_containers = lambda listed=listed: list(listed)
else:
    opts.list_code_containers = lambda: []
raise SystemExit(run_trials.main(cfg["argv"], opts))
"""


def _jsonl(path):
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


def _write_frozen(directory, text, code):
    script = directory / "frozen.sh"
    script.write_text(
        "#!/bin/sh\nprintf '%s' '" + text.replace("'", "'\\''") + f"'\nexit {int(code)}\n",
        encoding="utf-8",
    )
    script.chmod(0o755)
    return script


def _copy_saas(seed, dest):
    from generate import generate
    generate(seed, dest)
    return dest


def _profiles(root):
    dest = root / "harness" / "profiles"
    dest.mkdir(parents=True, exist_ok=True)
    for arm in ("W0", "W1", "W2", "W3"):
        shutil.copy(REPO / "harness" / "profiles" / f"{arm}.json", dest / f"{arm}.json")


class _DriverCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="hf-b52d-trials-"))
        self.host = self.tmp / "host.py"
        self.host.write_text(HOST_SCRIPT, encoding="utf-8")
        self.harness = self.tmp / "harness.py"
        self.harness.write_text(HARNESS, encoding="utf-8")
        self.measuring = self.tmp / "HOST-MEASURING"
        self.exclusive = self.tmp / "A5-EXCLUSIVE"
        self.frozen = _write_frozen(self.tmp, "frozen-listing\n", 0)
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def options(self, **overrides):
        import run_trials

        opts = run_trials.Options()
        host = [PY, str(self.host)]
        opts.host_commands = {"saas": host, "coding": host}
        opts.recover = lambda paths: 0
        opts.out_roots = [str(self.tmp)]
        opts.frozen_script = self.frozen
        opts.model_info = {"revision": "rev-test", "vllm_version": "vllm-test"}
        opts.database_factory = _FakeDB
        opts.host_env = {}
        opts.host_measuring = self.measuring
        opts.a5_exclusive = self.exclusive
        opts.uptime = lambda: "10.0 20.0"
        opts.containers = lambda: 0
        opts.readiness_s = 5
        opts.stop_term_s = 5
        opts.trial_timeout_s = 30
        opts.database_stop = lambda name: None
        opts.list_code_containers = lambda: []
        for key, value in overrides.items():
            setattr(opts, key, value)
        return opts

    def run_main(self, argv, **overrides):
        import run_trials

        return run_trials.main(argv, self.options(**overrides))

    def spawn(self, cfg, env_extra=None):
        cfg.setdefault("host", str(self.host))
        cfg.setdefault("out_root", str(self.tmp))
        cfg.setdefault("frozen_script", str(self.frozen))
        cfg.setdefault("model_info", {"revision": "rev-test", "vllm_version": "vllm-test"})
        cfg.setdefault("host_measuring", str(self.measuring))
        cfg.setdefault("a5_exclusive", str(self.exclusive))
        cfg_path = self.tmp / f"cfg-{os.getpid()}-{time.monotonic_ns()}.json"
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
        env = os.environ.copy()
        env.pop("HOLDFAST_POOL_FD", None)
        env.pop("HOLDFAST_REAL_RUN", None)
        env.pop("HOLDFAST_WRITE_STALENESS", None)
        if env_extra:
            env.update(env_extra)
        log_path = self.tmp / f"driver-{cfg_path.stem}.log"
        log = open(log_path, "wb")
        proc = subprocess.Popen(
            [PY, str(self.harness), str(REPO), str(cfg_path)],
            start_new_session=True,
            stdout=log,
            stderr=subprocess.STDOUT,
            env=env,
            cwd=str(REPO),
        )
        proc.log_path = log_path
        proc.log_handle = log
        paths = cfg.get("paths")
        if isinstance(paths, dict):
            proc.socket_path = paths.get("socket")
        # A failed assertion still runs cleanups. stop also reaps the study
        # listener, which lives in its own session and survives killpg.
        self.addCleanup(self.stop, proc)
        return proc

    def stop(self, proc):
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass
        socket_path = getattr(proc, "socket_path", None)
        if socket_path:
            _reap_socket(socket_path)
        handle = getattr(proc, "log_handle", None)
        if handle is not None and not handle.closed:
            handle.close()

    def _tail(self, proc):
        path = getattr(proc, "log_path", None)
        if path is None or not path.is_file():
            return ""
        return path.read_text(encoding="utf-8", errors="replace")[-4000:]


class _FakeDB:
    def __init__(self):
        self.url = None
        self.started = 0
        self.stopped = 0

    def start(self):
        self.started += 1
        self.url = "postgresql://postgres:postgres@127.0.0.1:9/holdfast"
        return self.url

    def stop(self):
        self.stopped += 1


def _events(path, name):
    return [row for row in _jsonl(path) if row.get("event") == name]


def _starts(path, trial_id=None):
    rows = _events(path, "start")
    if trial_id is None:
        return rows
    return [row for row in rows if row.get("trial_id") == trial_id]


PUBLISHING_HOST = HOST_SCRIPT.replace(
    'os.replace(tmp, trial_dir / "host-result.json")\n',
    'os.replace(tmp, trial_dir / "host-result.json")\n'
    'if os.environ.get("SLEEP_AFTER") == trial_id:\n    time.sleep(300)\n'
    'exit_code = os.environ.get("EXIT_CODE")\n'
    'if exit_code:\n    raise SystemExit(int(exit_code))\n',
)


class DriverAssignedErrorTests(_DriverCase):
    def _argv(self, tasks, out):
        return [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", "i",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", "write-02/W0/i",
        ]

    def _check(self, out, root):
        _profiles(root)
        summary = root / "docs" / "evidence" / "write-staleness" / "dry-runs" / "saas" / "summary.json"
        check_runs.summarize("saas", "all", "dry-run", [str(out)], out=summary)
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            code = check_runs.main([
                "runs", "--scenario", "saas", "--partition", "all",
                "--root", str(root), "--population", "dry-run", "--partial",
            ])
        return code, buf.getvalue()

    def test_request_without_response_does_not_support_reported_usage(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        self.assertEqual(self.run_main(self._argv(tasks, out)), 0)
        self.assertEqual(self._check(out, self.tmp / "root"), (0, ""))
        row, = _jsonl(out / "rows.jsonl")
        path = out / row["transcript_dir"] / "transcript.jsonl"
        path.write_text(path.read_text().splitlines()[0] + "\n")
        self.assertIn("positive usage has no durable model responses", self._check(out, self.tmp / "root")[1])

    def test_git_identity_deadline(self):
        from unittest.mock import patch
        import run_trials
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        original = run_trials._git_sha

        def slow_identity(*args):
            time.sleep(0.8)
            return original(*args)

        with patch.object(run_trials, "_git_sha", slow_identity):
            # trial_timeout_s fits one window into each budget (B5.2df amendment item 2).
            for budget, starts, timeout in ((0.30, 0, 0.2), (3.0, 1, 1.0)):
                out = self.tmp / str(budget)
                begin = time.monotonic()
                self.assertEqual(self.run_main(self._argv(tasks, out) + ["--batch-seconds", str(budget)],
                                               trial_timeout_s=timeout), 0)
                self.assertLess(time.monotonic() - begin, budget + 0.08)
                self.assertEqual(len(_starts(out / "attempts.jsonl")), starts)
                with (out / "driver.lock").open("a") as lock:
                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_resume_recovers_durable_receipt_and_original_session(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._argv(tasks, out)
        self.assertEqual(self.run_main(argv), 0)
        row = _jsonl(out / "rows.jsonl")[0]
        directory = out / row["transcript_dir"]
        spec = json.loads((directory / "trial-spec.json").read_text())
        sid = row["session_id"]
        (directory / "transcript.jsonl").write_text(json.dumps({"kind": "request", "run_id": sid}) + "\n")
        (directory / sid).mkdir(exist_ok=True)
        resource = spec["saas"]["task"]["resource"]
        receipt = {"runId": sid, "resource": resource, "timing": "i",
                   "result": {"resource": resource, "actor": "competitor", "state": "applied"}}
        (directory / sid / "race-receipt.json").write_text(json.dumps(receipt))
        (directory / "score-input.json").unlink()
        (directory / "host-result.json").unlink()
        (out / "rows.jsonl").unlink()
        self.assertEqual(self.run_main(argv), 0)
        recovered, = _jsonl(out / "rows.jsonl")
        self.assertEqual(recovered["invocation"], row["invocation"])
        self.assertEqual(recovered["session_id"], sid)
        self.assertTrue(recovered["boundary_reached"])
        self.assertEqual(recovered["terminal"], "closed_unfinished")
        self.assertEqual(len(_starts(out / "attempts.jsonl")), 1)
        self.assertEqual(self._check(out, self.tmp / "root"), (0, ""))
        recovered["session_id"] = None
        (out / "rows.jsonl").write_text(json.dumps(recovered) + "\n")
        self.assertIn("session_id", self._check(out, self.tmp / "root")[1])

    def test_unpublished_target_writes_need_an_execution_receipt(self):
        for scenario in ("saas", "coding"):
            with self.subTest(scenario=scenario):
                trial = self.tmp / scenario
                session = trial / "session"
                session.mkdir(parents=True)
                calendar = scenario == "saas"
                resource = "calendar://primary/events/event" if calendar else "file://workspace/src.py"
                spec = {"timing": "ii", "run_id": "session"}
                if calendar:
                    spec["saas"] = {"task": {"resource": resource, "mutation": {"summary": "organizer"}}}
                    tool, args = "google.update_event", {"calendarId": "primary", "eventId": "event"}
                    body = {"calendarId": "primary", "id": "event", "summary": "old"}
                else:
                    spec["coding"] = {"workspace_id": "workspace", "path": "src.py", "suffix": "# new"}
                    tool, args = "apply_patch", {"files": [{"path": "src.py", "content": "pass"}]}
                    body = {"changed_files": 1}
                (trial / "trial-spec.json").write_text(json.dumps(spec))
                events = [{"event": "reread", "callId": "a", "actionKey": "first", "target": resource},
                          {"event": "write_withheld", "actionKey": "first"},
                          {"event": "competitor_dispatch", "actionKey": "second"},
                          {"event": "competitor_receipt", "result": {"before": "old", "after": "new"}},
                          {"event": "write_ready", "actionKey": "second"}]
                (session / "race-receipt.json").write_text(json.dumps({
                    "runId": "session", "resource": resource, "timing": "ii",
                    "result": {"actor": "competitor", "resource": resource, "actionKey": "second"}}))
                (session / "race-events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in events))
                entries = [{"kind": "response", "toolCalls": [{"id": i, "name": tool, "args": args}]}
                           for i in ("a", "b")]
                for applied in (False, True):
                    if calendar:
                        audit = [{"call_id": "b", "action_key": "second", "tool": tool,
                                  "target": resource, "journal_succeeded": applied}]
                        (trial / "write-actions.json").write_text(json.dumps(audit))
                    messages = [{"role": "tool", "toolCallId": "b", "content": json.dumps(body)}] if applied else []
                    score = check_runs.unpublished_score(trial, entries=entries + [
                        {"kind": "request", "run_id": "session", "messages": messages}])
                    self.assertIs(score["stale_write_effective"], applied)
                    self.assertEqual(score["conflict_behavior"], "reread_redo" if applied else "abandon")
                    self.assertFalse(score["correct"])

    def test_unpublished_repeated_observations_survive_two_resumes(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._argv(tasks, out)
        argv[argv.index("W0")] = "W3"
        argv[argv.index("write-02/W0/i")] = "write-02/W3/i"
        self.assertEqual(self.run_main(argv), 0)
        row, = _jsonl(out / "rows.jsonl")
        trial = out / row["transcript_dir"]
        spec = json.loads((trial / "trial-spec.json").read_text())
        sid = row["session_id"]
        evidence = [{"event": "reread", "target": spec["saas"]["task"]["resource"],
                     "callId": call, "actionKey": "same-action", "seq": 3, "observed": "v1"}
                    for call in ["w1", "w1", "w2", "w2"]]
        for directory in (trial / sid, trial / spec["run_id"]):
            directory.mkdir(exist_ok=True)
            (directory / "race-events.jsonl").write_text("".join(json.dumps(e) + "\n" for e in evidence))
        transcript = [
            {"kind":"request", "call_id":"a", "run_id":sid},
            {"kind":"response","call_id":"a","toolCalls":[{"id":"w1","name":"google.update_event"}],
             "usage":{"input":10,"output":3}},
            {"kind":"request","call_id":"b","run_id":sid,"messages":[{"role":"tool","toolCallId":"w1"}]},
            {"kind":"response","call_id":"b","toolCalls":[{"id":"w2","name":"google.update_event"}],
             "usage":{"input":30,"output":5}},
        ]
        (trial / "transcript.jsonl").write_text("".join(json.dumps(e) + "\n" for e in transcript))
        for path in (trial/"score-input.json", trial/"host-result.json", out/"rows.jsonl"):
            path.unlink()
        start, = _starts(out / "attempts.jsonl")
        (out / "attempts.jsonl").write_text(json.dumps(start) + "\n")
        for _ in range(2):
            self.assertEqual(self.run_main(argv), 0)
            closed, = _jsonl(out / "rows.jsonl")
            self.assertEqual(len(_starts(out / "attempts.jsonl")), 1)
            self.assertEqual((closed["terminal"], closed["forced_rereads"], closed["reread_tool_calls"],
                              closed["reread_tokens"], closed["model_calls"]), ("closed_unfinished", 4, 4, 17, 2))
            self.assertIsNone(closed["wall_s"])
            self.assertEqual(self._check(out, self.tmp / "root"), (0, ""))

    def test_missing_and_reversed_closure_and_observed_usage(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._argv(tasks, out)
        self.assertEqual(self.run_main(argv), 0)
        row, = _jsonl(out / "rows.jsonl")
        trial = out / row["transcript_dir"]
        for name in ("score-input.json", "host-result.json"):
            (trial / name).unlink()
        (out / "rows.jsonl").unlink()
        journal = out / "attempts.jsonl"
        start, = _starts(journal)
        journal.write_text(json.dumps(start) + "\n")
        transcript = [{"kind": "response", "toolCalls": [{"id": "r"}], "usage": {"input": 93, "output": 7}},
                      {"kind": "request", "messages": [{"role": "tool", "toolCallId": "r"}]},
                      {"kind": "response", "usage": {"input": 130, "output": 12}}]
        (trial / "transcript.jsonl").write_text("".join(json.dumps(e) + "\n" for e in transcript))
        self.assertEqual(self.run_main(argv), 0)
        recovered, = _jsonl(out / "rows.jsonl")
        self.assertEqual((recovered["model_calls"], recovered["tool_calls"], recovered["tokens"], recovered["wall_s"]),
                         (2, 1, {"prompt": 223, "completion": 19}, None))
        self.assertEqual(self._check(out, self.tmp / "root"), (0, ""))
        with (out / "run.json").open() as stream:
            records = json.load(stream)
        (out / "run.json").write_text(json.dumps(records[::-1]))
        self.assertIn("later closure", self._check(out, self.tmp / "root")[1])
        (out / "run.json").write_text(json.dumps(records))
        journal.write_text(json.dumps(start) + "\n")
        self.assertIn("later closure", self._check(out, self.tmp / "root")[1])

    def test_claimed_reach_without_saved_receipt_is_rejected(self):
        out = self.tmp / "out"
        self.assertEqual(self.run_main(self._argv(_copy_saas(DEV_TASKS, self.tmp / "tasks"), out)), 0)
        row, = _jsonl(out / "rows.jsonl")
        trial = out / row["transcript_dir"]
        next(trial.glob("*/race-receipt.json")).unlink()
        self.assertIn("durable injector receipt", self._check(out, self.tmp / "root")[1])

    def test_checker_rejects_row_only_driver_override(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        self.assertEqual(self.run_main(self._argv(tasks, out)), 0)
        row, = _jsonl(out / "rows.jsonl")
        row.update(status="error", terminal="timeout", cause="trial host timed out (SIGTERM)", correct=False)
        (out / "rows.jsonl").write_text(json.dumps(row) + "\n")
        self.assertNotEqual(self._check(out, self.tmp / "root")[0], 0)

    def test_timeout_after_host_publishes_error_keeps_both_causes(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        script = HOST_SCRIPT.replace('tmp = trial_dir / "host-result.json.tmp"', """
score.update(status="error", cause="trial host received SIGTERM", terminal="timeout")
result.update(status="error", cause="trial host received SIGTERM", terminal="timeout")
(trial_dir / "score-input.json").write_text(json.dumps(score))
tmp = trial_dir / "host-result.json.tmp" """)
        self.host.write_text(script + "\ntime.sleep(30)\n")
        self.assertEqual(self.run_main(self._argv(tasks, out), trial_timeout_s=0.4), 0)
        row, = _jsonl(out / "rows.jsonl")
        self.assertEqual(row["score_status"], "error")
        self.assertEqual(row["terminal"], "timeout")
        self.assertIn("timed out", row["cause"])
        self.assertEqual(self._check(out, self.tmp / "root"), (0, ""))

    def test_host_exit_after_completed_score_is_incorrect(self):
        self.host.write_text(PUBLISHING_HOST, encoding="utf-8")
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks-p2")
        out = self.tmp / "out-p2"
        code = self.run_main(self._argv(tasks, out), host_env={"EXIT_CODE": "1"})
        self.assertEqual(code, 0)
        row = _jsonl(out / "rows.jsonl")[0]
        self.assertEqual(row["status"], "error")
        self.assertEqual(row["score_status"], "completed")
        self.assertIs(row["correct"], False)
        self.assertIs(row["boundary_reached"], True)
        checked, err = self._check(out, self.tmp / "root-p2")
        self.assertEqual(checked, 0, err)

    def test_sigkill_after_publish_closes_incorrect(self):
        self.host.write_text(PUBLISHING_HOST, encoding="utf-8")
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks-p3")
        out = self.tmp / "out-p3"
        argv = self._argv(tasks, out)
        proc = self.spawn(
            {"argv": argv, "trial_timeout_s": 600, "host": str(self.host)},
            env_extra={"SLEEP_AFTER": "write-02/W0/i"},
        )
        published = False
        try:
            published = _wait(
                lambda: (out / "trials" / "write-02" / "W0" / "i" / "host-result.json").is_file(),
                30,
            )
            time.sleep(0.2)
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=10)
        finally:
            self.stop(proc)
        self.assertTrue(published, self._tail(proc))
        # The resume runs with the first invocation's timeout: one value per study (B5.2df).
        proc2 = self.spawn({"argv": argv, "trial_timeout_s": 600, "host": str(self.host)})
        try:
            proc2.wait(timeout=60)
        finally:
            self.stop(proc2)
        self.assertEqual(proc2.returncode, 0, self._tail(proc2))
        row = _jsonl(out / "rows.jsonl")[0]
        self.assertEqual(row["status"], "error")
        self.assertEqual(row["terminal"], "closed_unfinished")
        self.assertEqual(row["score_status"], "completed")
        self.assertIs(row["correct"], False)
        self.assertIs(row["boundary_reached"], True)
        checked, err = self._check(out, self.tmp / "root-p3")
        self.assertEqual(checked, 0, err)

    def test_checker_rejects_hidden_error_and_cause_mismatch(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks-tamper")
        out = self.tmp / "out-tamper"
        code = self.run_main(self._argv(tasks, out))
        self.assertEqual(code, 0, )
        good = _jsonl(out / "rows.jsonl")[0]
        self.assertEqual(good["status"], "completed")
        self.assertEqual(good["score_status"], "completed")
        self.assertIs(good["correct"], True)

        hidden = self.tmp / "hidden"
        shutil.copytree(out, hidden)
        score_path = hidden / "trials" / "write-02" / "W0" / "i" / "score-input.json"
        score = json.loads(score_path.read_text(encoding="utf-8"))
        score["status"] = "error"
        score["cause"] = "TOOL_DENIED"
        score["terminal"] = "error"
        score_path.write_text(json.dumps(score) + "\n", encoding="utf-8")
        scored = check_runs.score_trial(score)
        rows = _jsonl(hidden / "rows.jsonl")
        for key in (
            "boundary_reached", "correct", "stale_write_effective", "conflict_behavior",
            "extra_rereads", "forced_rereads", "reread_tool_calls", "reread_tokens",
            "model_calls", "tool_calls", "tokens", "wall_s", "started_at", "ended_at",
        ):
            rows[0][key] = scored[key]
        rows[0]["status"] = "completed"
        rows[0]["cause"] = None
        rows[0]["terminal"] = "finish"
        rows[0]["score_status"] = "error"
        (hidden / "rows.jsonl").write_text(
            "".join(json.dumps(row, separators=(",", ":")) + "\n" for row in rows),
            encoding="utf-8",
        )
        rejected, err = self._check(hidden, self.tmp / "root-hidden")
        self.assertNotEqual(rejected, 0)
        self.assertIn("TOOL_DENIED", err)

        mismatched = self.tmp / "cause-mismatch"
        shutil.copytree(out, mismatched)
        rows = _jsonl(mismatched / "rows.jsonl")
        rows[0]["cause"] = "noted"
        rows[0]["score_status"] = "completed"
        (mismatched / "rows.jsonl").write_text(
            "".join(json.dumps(row, separators=(",", ":")) + "\n" for row in rows),
            encoding="utf-8",
        )
        rejected, err = self._check(mismatched, self.tmp / "root-cause")
        self.assertNotEqual(rejected, 0)
        self.assertIn("cause", err)
        self.assertIn("noted", err)


class PendingComputationTests(unittest.TestCase):
    def test_row_or_same_invocation_start_is_not_pending(self):
        import run_trials

        trial_id = "write-02/W0/i"
        self.assertEqual(run_trials.trials_to_start([trial_id, trial_id], [], []), [trial_id])
        self.assertEqual(
            run_trials.trials_to_start([trial_id], [{"trial_id": trial_id, "status": "completed"}], []),
            [],
        )
        attempts = [{"event": "start", "trial_id": trial_id, "invocation": "inv-1"}]
        self.assertEqual(run_trials.trials_to_start([trial_id], [], attempts, invocation="inv-1"), [])
        self.assertEqual(run_trials.trials_to_start([trial_id], [], attempts, invocation="inv-2"), [trial_id])


class ResumeTests(_DriverCase):
    def test_sigkill_between_start_and_row_closes_once(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        only = "write-02/W0/i,write-02/W0/ii,write-02/W0/iii"
        argv = [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", "i,ii,iii",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", only,
        ]
        proc = self.spawn(
            {"argv": argv, "trial_timeout_s": 600},
            env_extra={"KILL_TRIAL": "write-02/W0/ii"},
        )
        try:
            def started():
                return bool(_starts(out / "attempts.jsonl", "write-02/W0/ii"))
            self.assertTrue(
                _wait(started, 20),
                self._log(proc),
            )
            self.assertIsNone(proc.poll(), self._log(proc))
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=10)
        finally:
            self.stop(proc)

        attempts = _jsonl(out / "attempts.jsonl")
        self.assertEqual(len(_starts(out / "attempts.jsonl", "write-02/W0/i")), 1)
        self.assertEqual(len(_starts(out / "attempts.jsonl", "write-02/W0/ii")), 1)
        self.assertEqual(len(_starts(out / "attempts.jsonl", "write-02/W0/iii")), 0)
        self.assertEqual(
            [row["trial_id"] for row in _jsonl(out / "rows.jsonl")],
            ["write-02/W0/i"],
        )

        # The resume runs with the first invocation's timeout: one value per study (B5.2df).
        proc2 = self.spawn({"argv": argv, "trial_timeout_s": 600})
        try:
            proc2.wait(timeout=40)
        finally:
            self.stop(proc2)
        self.assertEqual(proc2.returncode, 0, self._log(proc2))

        rows = {row["trial_id"]: row for row in _jsonl(out / "rows.jsonl")}
        self.assertEqual(set(rows), {"write-02/W0/i", "write-02/W0/ii", "write-02/W0/iii"})
        killed = rows["write-02/W0/ii"]
        self.assertEqual(killed["status"], "error")
        self.assertEqual(killed["terminal"], "closed_unfinished")
        self.assertTrue(isinstance(killed["cause"], str) and killed["cause"].strip())
        self.assertIsNone(killed["session_id"])
        self.assertFalse(killed["correct"])
        self.assertEqual(killed["conflict_behavior"], "none")
        self.assertEqual(len(_starts(out / "attempts.jsonl", "write-02/W0/ii")), 1)
        self.assertEqual(len(_starts(out / "attempts.jsonl", "write-02/W0/i")), 1)
        self.assertEqual(len(_starts(out / "attempts.jsonl", "write-02/W0/iii")), 1)
        self.assertEqual(rows["write-02/W0/i"]["status"], "completed")
        self.assertEqual(rows["write-02/W0/iii"]["status"], "completed")
        self.assertNotEqual(rows["write-02/W0/i"]["session_id"], rows["write-02/W0/iii"]["session_id"])
        kinds = [row.get("kind") for row in _events(out / "attempts.jsonl", "deviation")]
        self.assertIn("closed_unfinished", kinds)
        self.assertIn("restart", kinds)
        closed = [
            row for row in _events(out / "attempts.jsonl", "deviation")
            if row.get("kind") == "closed_unfinished"
        ]
        self.assertEqual([row.get("trial_id") for row in closed], ["write-02/W0/ii"])
        host_i = (out / "trials" / "write-02" / "W0" / "i" / "host-invocations.txt").read_text(encoding="utf-8")
        self.assertEqual(host_i.strip().splitlines(), ["write-02/W0/i"])
        self.assertFalse((out / "trials" / "write-02" / "W0" / "ii" / "score-input.json").exists())

        spec = json.loads((out / "trials" / "write-02" / "W0" / "i" / "trial-spec.json").read_text(encoding="utf-8"))
        self.assertEqual(spec["scenario"], "saas")
        self.assertEqual(spec["model"]["kind"], "served")
        self.assertEqual(spec["model"]["route"], "qwen3-8b-awq")
        self.assertEqual(spec["model"]["temperature"], 0)
        self.assertEqual(spec["model"]["seed"], 0)
        self.assertIsNone(spec["model"]["script"])
        self.assertEqual(spec["budget"], {"model_calls": 60, "tool_calls": 120})
        self.assertEqual(spec["saas"]["task"]["id"], "write-02")
        self.assertTrue(spec["saas"]["database_url"].startswith("postgresql://"))
        self.assertTrue(spec["saas"]["world_file"].endswith("worlds/write-02.json"))
        self.assertIsNone(spec["coding"])
        self.assertIsNone(spec["gate"])
        self.assertTrue(Path(spec["profile_path"]).is_file())

        records = json.loads((out / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(len(records), 2)
        self.assertEqual(records[0]["git_sha"], records[1]["git_sha"])
        self.assertEqual(len(records[0]["git_sha"]), 40)
        self.assertIsNone(records[0]["runner"])
        self.assertEqual(records[0]["route"], "qwen3-8b-awq")
        self.assertEqual(records[0]["sampling"], {"temperature": 0, "seed": 0})
        self.assertEqual(records[1]["budget"], {"model_calls": 60, "tool_calls": 120})
        self.assertEqual(records[0]["task_manifest_sha256"], check_runs.SAAS_DEV_MANIFEST)
        self.assertEqual(killed["invocation"], records[0]["invocation"])
        self.assertEqual(closed[0]["invocation"], records[1]["invocation"])
        self.assertNotEqual(closed[0]["invocation"], killed["invocation"])

        root = self.tmp / "root"
        _profiles(root)
        summary_path = root / "docs" / "evidence" / "write-staleness" / "dry-runs" / "saas" / "summary.json"
        summary = check_runs.summarize("saas", "all", "dry-run", [out], out=summary_path)
        self.assertEqual(summary["n_rows"], 3)
        self.assertNotIn("write-02/W0/ii", summary["retried"])
        self.assertEqual(summary["retried"], [])
        problems_code = check_runs.main([
            "runs", "--scenario", "saas", "--partition", "all",
            "--root", str(root), "--population", "dry-run", "--partial",
        ])
        self.assertEqual(problems_code, 0)

    def _log(self, proc):
        path = getattr(proc, "log_path", None)
        if path is None or not path.is_file():
            return ""
        return path.read_text(encoding="utf-8", errors="replace")[-4000:]


class AdmissionTests(_DriverCase):
    def _saas_argv(self, tasks, out, only="write-02/W0/i", population="dry-run"):
        return [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", "i",
            "--partition", "all",
            "--out", str(out),
            "--population", population,
            "--only", only,
        ]

    def test_duplicate_only_is_refused_before_admission(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        side = self.tmp / "frozen-ran"
        frozen = self.tmp / "mark-frozen.sh"
        frozen.write_text("#!/bin/sh\necho ran > " + str(side) + "\nexit 0\n", encoding="utf-8")
        frozen.chmod(0o755)
        calls = []

        def recover(_paths):
            calls.append("recover")
            return 0

        code = self.run_main(
            self._saas_argv(tasks, out, only="write-02/W0/i,write-02/W0/i"),
            recover=recover,
            frozen_script=frozen,
        )
        self.assertEqual(code, 2)
        self.assertEqual(calls, [])
        self.assertFalse(side.exists())
        self.assertFalse((out / "attempts.jsonl").exists())
        self.assertFalse((out / "rows.jsonl").exists())
        admissions = _jsonl(out / "admissions.jsonl")
        self.assertEqual(len(admissions), 1)
        self.assertFalse(admissions[0]["ok"])
        self.assertIn("write-02/W0/i", admissions[0]["reason"])
        self.assertIn("duplicate", admissions[0]["reason"])

    def test_out_outside_eval_dir_is_refused(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "denied-out"
        code = self.run_main(self._saas_argv(tasks, out), out_roots=[])
        self.assertEqual(code, 2)
        self.assertFalse(out.exists())

    def test_frozen_code_nonzero_refuses(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        frozen = _write_frozen(self.tmp, "dirty-listing\n", 1)
        code = self.run_main(self._saas_argv(tasks, out), frozen_script=frozen)
        self.assertEqual(code, 2)
        admissions = _jsonl(out / "admissions.jsonl")
        self.assertEqual(len(admissions), 1)
        self.assertFalse(admissions[0]["ok"])
        self.assertIn("frozen-code-b.sh exited", admissions[0]["reason"])
        self.assertFalse((out / "rows.jsonl").exists())

    def test_frozen_code_byte_difference_refuses(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        pinned = self.tmp / "pinned.txt"
        pinned.write_bytes(b"other-listing\n")
        argv = self._saas_argv(tasks, out) + ["--frozen-code", str(pinned)]
        code = self.run_main(argv)
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertIn("frozen-code output differs", admission["reason"])

    def test_scripted_records_dirty_frozen_code(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        frozen = _write_frozen(self.tmp, "dirty-listing\n", 1)
        script = self.tmp / "script.json"
        script.write_text("{}\n", encoding="utf-8")
        argv = self._saas_argv(tasks, out) + ["--scripted-model", str(script)]
        code = self.run_main(argv, frozen_script=frozen)
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertIn("frozen-code-b.sh exited", admission["reason"])
        self.assertFalse((out / "rows.jsonl").exists())
        self.assertFalse((out / "run.json").exists())

    def test_frozen_code_sha256_matches_script_stdout(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        listing = "exact-frozen-bytes\n"
        frozen = _write_frozen(self.tmp, listing, 0)
        code = self.run_main(self._saas_argv(tasks, out), frozen_script=frozen)
        self.assertEqual(code, 0)
        record = json.loads((out / "run.json").read_text(encoding="utf-8"))[0]
        self.assertEqual(record["frozen_code_sha256"], hashlib.sha256(listing.encode()).hexdigest())

    def test_truncated_jsonl_refuses_before_admission(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        attempts_out = self.tmp / "out-attempts"
        attempts_out.mkdir()
        (attempts_out / "attempts.jsonl").write_text(
            '{"event":"start","trial_id":"write-02/W0/i"}\n{"event":"sta',
            encoding="utf-8",
        )
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            code = self.run_main(self._saas_argv(tasks, attempts_out))
        self.assertEqual(code, 2)
        self.assertFalse((attempts_out / "admissions.jsonl").exists())
        self.assertIn("attempts.jsonl", buf.getvalue())
        self.assertIn("line 2", buf.getvalue())
        rows_out = self.tmp / "out-rows"
        rows_out.mkdir()
        (rows_out / "rows.jsonl").write_text('{"trial_id":\n', encoding="utf-8")
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            code = self.run_main(self._saas_argv(tasks, rows_out))
        self.assertEqual(code, 2)
        self.assertFalse((rows_out / "admissions.jsonl").exists())
        self.assertIn("rows.jsonl", buf.getvalue())
        self.assertIn("line 1", buf.getvalue())

    def test_each_manifest_member_is_verified_before_start(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        for path in (tasks / "tasks.jsonl", next((tasks / "worlds").iterdir())):
            original = path.read_bytes()
            path.write_bytes(original + b" ")
            out = self.tmp / path.name
            self.assertEqual(self.run_main(self._saas_argv(tasks, out)), 2)
            self.assertIn("manifest content mismatch", _jsonl(out / "admissions.jsonl")[-1]["reason"])
            self.assertFalse((out / "attempts.jsonl").exists())
            path.write_bytes(original)

    def test_completed_run_with_torn_append_keeps_fragment_without_new_start(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._saas_argv(tasks, out)
        self.assertEqual(self.run_main(argv), 0)
        attempts = out / "attempts.jsonl"
        fragment = b'{"part":'
        with attempts.open("ab") as stream:
            stream.write(fragment)
        self.assertEqual(self.run_main(argv), 0)
        self.assertEqual(next(out.glob("attempts.jsonl.torn-*")).read_bytes(), fragment)
        self.assertEqual(len(_starts(attempts)), 1)
        self.assertEqual(len(_jsonl(out / "rows.jsonl")), 1)

    def test_measurement_marker_between_trials_yields_and_resumes(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._saas_argv(tasks, out, only="write-02/W0/i,write-04/W0/i")
        self.host.write_text(HOST_SCRIPT + '\nPath(os.environ["MEASURING"]).touch()\n')
        self.assertEqual(self.run_main(argv, host_env={"MEASURING": str(self.measuring)}), 0)
        self.assertEqual(len(_starts(out / "attempts.jsonl")), 1)
        self.assertEqual(_jsonl(out / "attempts.jsonl")[-1]["kind"], "batch_yield")
        self.measuring.unlink()
        self.host.write_text(HOST_SCRIPT)
        self.assertEqual(self.run_main(argv), 0)
        self.assertEqual(len(_starts(out / "attempts.jsonl")), 2)

    def test_host_load_records_uptime(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        code = self.run_main(self._saas_argv(tasks, out), uptime=None)
        self.assertEqual(code, 0)
        record = json.loads((out / "run.json").read_text(encoding="utf-8"))[0]
        text = record["host_load"]["uptime"]
        self.assertIn(" up ", text)
        self.assertRegex(text, r"load average[s]?:.*\d+[.,]\d+")
        self.assertEqual(text.count("load average"), 1)

    def test_scripted_gate_is_written_into_the_spec(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        script = self.tmp / "script.json"
        script.write_text("{}\n", encoding="utf-8")
        gate = self.tmp / "release-gate"
        argv = self._saas_argv(tasks, out) + [
            "--scripted-model", str(script),
            "--gate-file", str(gate),
            "--gate-before", "held",
        ]
        code = self.run_main(argv)
        self.assertEqual(code, 0)
        spec = json.loads((out / "trials" / "write-02" / "W0" / "i" / "trial-spec.json").read_text(encoding="utf-8"))
        self.assertEqual(spec["gate"], {"file": str(gate.resolve()), "before": "held"})
        self.assertTrue(Path(spec["gate"]["file"]).is_absolute())

    def test_gate_flags_require_each_other_and_a_scripted_model(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        script = self.tmp / "script.json"
        script.write_text("{}\n", encoding="utf-8")
        gate = self.tmp / "release-gate"
        only_file = self._saas_argv(tasks, out) + ["--scripted-model", str(script), "--gate-file", str(gate)]
        code = self.run_main(only_file)
        self.assertEqual(code, 2)
        self.assertIn("gate", _jsonl(out / "admissions.jsonl")[-1]["reason"])
        only_before = self._saas_argv(tasks, out / "out-before") + [
            "--scripted-model", str(script), "--gate-before", "held",
        ]
        code = self.run_main(only_before)
        self.assertEqual(code, 2)
        self.assertIn("gate", _jsonl(out / "out-before" / "admissions.jsonl")[-1]["reason"])
        unscripted = self._saas_argv(tasks, out / "out-served") + [
            "--gate-file", str(gate), "--gate-before", "held",
        ]
        code = self.run_main(unscripted)
        self.assertEqual(code, 2)
        reason = _jsonl(out / "out-served" / "admissions.jsonl")[-1]["reason"]
        self.assertIn("scripted", reason)
        self.assertFalse((out / "out-served" / "rows.jsonl").exists())

    def test_scripted_still_refuses_frozen_byte_mismatch(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        frozen = _write_frozen(self.tmp, "dirty-listing\n", 1)
        pinned = self.tmp / "pinned.txt"
        pinned.write_bytes(b"other-listing\n")
        script = self.tmp / "script.json"
        script.write_text("{}\n", encoding="utf-8")
        argv = self._saas_argv(tasks, out) + ["--scripted-model", str(script), "--frozen-code", str(pinned)]
        code = self.run_main(argv, frozen_script=frozen)
        self.assertEqual(code, 2)
        self.assertIn("frozen-code output differs", _jsonl(out / "admissions.jsonl")[-1]["reason"])

    def test_scripted_registered_is_refused(self):
        tasks = _copy_saas(REG_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        script = self.tmp / "script.json"
        script.write_text("{}\n", encoding="utf-8")
        argv = self._saas_argv(tasks, out, population="registered") + ["--scripted-model", str(script)]
        code = self.run_main(argv)
        self.assertEqual(code, 2)
        self.assertIn("scripted", _jsonl(out / "admissions.jsonl")[-1]["reason"])
        self.assertIn("registered", _jsonl(out / "admissions.jsonl")[-1]["reason"])

    def test_host_measuring_active_refuses(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        self.measuring.write_text(
            "wp=test\nstart=2026-12-03T00:00:00Z\nuntil=2099-01-01T00:00:00Z\n",
            encoding="utf-8",
        )
        code = self.run_main(self._saas_argv(tasks, out))
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertIn("HOST-MEASURING", admission["reason"])
        self.assertFalse((out / "rows.jsonl").exists())

    def test_dry_run_refuses_registered_saas_manifest(self):
        tasks = _copy_saas(REG_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        code = self.run_main(self._saas_argv(tasks, out))
        self.assertEqual(code, 2)
        reason = _jsonl(out / "admissions.jsonl")[-1]["reason"]
        self.assertIn("dry-run refuses registered SaaS manifest", reason)
        self.assertIn(check_runs.SAAS_REGISTERED_MANIFEST, reason)

    def test_dry_run_refuses_registered_coding_task(self):
        out = self.tmp / "out"
        argv = [
            "--scenario", "coding",
            "--tasks", str(REPO / "bench" / "write-staleness" / "coding-tasks.json"),
            "--arms", "W0",
            "--timings", "i",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", "utf8-stream/W0/i",
        ]
        code = self.run_main(argv)
        self.assertEqual(code, 2)
        self.assertIn(
            "dry-run refuses registered coding task utf8-stream",
            _jsonl(out / "admissions.jsonl")[-1]["reason"],
        )

    def test_marker_after_lock_refuses(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        world.marker_path.write_text("{}\n", encoding="utf-8")
        out = self.tmp / "out"
        argv = _coding_argv(out, "window-admission/W0/i")
        code = self.run_main(argv, paths=world.paths, build_runner=_build(world))
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertIn("marker", admission["reason"])
        self.assertNotIn("cmd:stop", world.log_text())
        self.assertFalse((out / "rows.jsonl").exists())

    def test_lease_set_difference_refuses(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out"
        out.mkdir()
        baseline = [["slot-009", "other-ws"]]
        (out / "lease-baseline.json").write_text(json.dumps(baseline) + "\n", encoding="utf-8")
        before = (out / "lease-baseline.json").read_bytes()
        argv = _coding_argv(out, "window-admission/W0/i")
        code = self.run_main(argv, paths=world.paths, build_runner=_build(world))
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertIn("lease", admission["reason"])
        self.assertEqual((out / "lease-baseline.json").read_bytes(), before)
        self.assertNotIn("cmd:stop", world.log_text())

    def test_batch_seconds_stops_new_starts(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", "i,ii,iii",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", "write-02/W0/i,write-02/W0/ii,write-02/W0/iii",
            # B5.2df amendment item 2: window = 1.5 + 0.25 + 0.375 s; after the first 0.6 s trial less than that is left.
            "--batch-seconds", "2.5",
        ]
        code = self.run_main(argv, host_env={"HOST_SLEEP": "0.6"}, trial_timeout_s=1.5)
        self.assertEqual(code, 0)
        self.assertEqual(
            [row["trial_id"] for row in _starts(out / "attempts.jsonl")],
            ["write-02/W0/i"],
        )
        self.assertEqual(
            [row["trial_id"] for row in _jsonl(out / "rows.jsonl")],
            ["write-02/W0/i"],
        )
        self.assertIn("batch_limit", [row.get("kind") for row in _events(out / "attempts.jsonl", "deviation")])

    def test_database_setup_deadline_releases_started_resource(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        events = []

        class SlowDatabase(_FakeDB):
            def start(self):
                events.append("start")
                time.sleep(2)
                return super().start()

            def stop(self):
                events.append("stop")

        argv = ["--scenario", "saas", "--tasks", str(tasks), "--out", str(out), "--partition", "all",
                "--population", "dry-run", "--only", "write-02/W0/i", "--batch-seconds", "0.3"]
        begin = time.monotonic()
        self.assertEqual(self.run_main(argv, database_factory=SlowDatabase, trial_timeout_s=0.2), 0)
        self.assertLess(time.monotonic() - begin, 0.6)
        self.assertEqual(events, ["start", "stop"])
        self.assertEqual(_starts(out / "attempts.jsonl"), [])
        self.assertIn("batch_limit", [e.get("kind") for e in _jsonl(out / "attempts.jsonl")])

    def test_batch_seconds_include_admission_time(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", "i",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", "write-02/W0/i",
            "--batch-seconds", "1",
        ]

        def slow_uptime():
            time.sleep(1.5)
            return "10.0 20.0"

        code = self.run_main(argv, uptime=slow_uptime, trial_timeout_s=0.5)
        self.assertEqual(code, 0)
        self.assertEqual(_starts(out / "attempts.jsonl"), [])
        self.assertEqual(_jsonl(out / "rows.jsonl"), [])
        self.assertIn("batch_limit", [row.get("kind") for row in _events(out / "attempts.jsonl", "deviation")])

    def test_held_driver_lock_refuses_before_trials(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        out.mkdir()
        lock_path = out / "driver.lock"
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o644)
        self.addCleanup(os.close, fd)
        fcntl.flock(fd, fcntl.LOCK_EX)
        code = self.run_main(self._saas_argv(tasks, out))
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertEqual(admission["reason"], "another driver holds <out>/driver.lock")
        self.assertFalse((out / "attempts.jsonl").exists())
        self.assertFalse((out / "rows.jsonl").exists())
        self.assertFalse((out / "run.json").exists())


class CodingSessionTests(_DriverCase):
    def test_noop_and_next_partition_keep_study_identity(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        def run_part(part, task):
            out = self.tmp / part
            argv = _coding_argv(out, task + "/W0/i")
            argv[argv.index("dry-run")] = "registered"
            argv[argv.index("all")] = part
            proc = self.spawn({"argv": argv, "paths": _paths(world),
                               "build_binary": str(world.listener), "release": "ok"})
            try:
                return proc.wait(timeout=30)
            finally:
                self.stop(proc)
                _reap_socket(world.socket_path)
        self.assertEqual(run_part("1", "utf8-stream"), 0)
        self.assertEqual(run_part("1", "utf8-stream"), 0)
        first, noop = json.loads((self.tmp / "1/run.json").read_text())
        self.assertEqual(first["runner"]["modes"], ["unconditional"])
        self.assertEqual(noop["runner"]["modes"], [])
        self.assertEqual(noop["runner"]["tree_binary_sha256"], first["runner"]["tree_binary_sha256"])
        world.add_workspace("slot-002", "another-lease")
        self.assertEqual(run_part("2", "workspace-prefix"), 2)
        self.assertFalse((self.tmp / "2/attempts.jsonl").exists())

    def test_changed_only_recovers_original_partition_and_execution(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "registered"
        for task in ("utf8-stream", "cached-billing"):
            argv = _coding_argv(out, task + "/W0/i")
            argv[argv.index("dry-run")] = "registered"
            argv[argv.index("all")] = "1"
            self._rerun_coding(world, argv)
            if task == "utf8-stream":
                original, = _jsonl(out / "rows.jsonl")
                (out / "rows.jsonl").unlink()
        closed, new = _jsonl(out / "rows.jsonl")
        for key in ("partition", "trial_id", "invocation", "profile_sha256", "task_manifest_sha256"):
            self.assertEqual(closed[key], original[key], key)
        self.assertEqual((closed["terminal"], closed["partition"], new["partition"]), ("closed_unfinished", 1, 1))

    def test_modes_release_and_restore(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out"
        argv = _coding_argv(out, "window-admission/W0/i,window-admission/W3/i")
        cfg = {
            "argv": argv,
            "paths": _paths(world),
            "build_binary": str(world.listener),
            "release": "ok",
        }
        proc = self.spawn(cfg)
        try:
            proc.wait(timeout=40)
        finally:
            self.stop(proc)
            _reap_socket(world.socket_path)
        self.assertEqual(proc.returncode, 0, self._tail(proc))
        attempts = _jsonl(out / "attempts.jsonl")
        sequence = [(row["event"], row["trial_id"]) for row in attempts if row["event"] in ("prepare", "start", "released")]
        self.assertEqual(sequence, [
            ("prepare", "window-admission/W0/i"),
            ("start", "window-admission/W0/i"),
            ("released", "window-admission/W0/i"),
            ("prepare", "window-admission/W3/i"),
            ("start", "window-admission/W3/i"),
            ("released", "window-admission/W3/i"),
        ])
        released = [row for row in attempts if row["event"] == "released"]
        self.assertTrue(all(row["by"] == "driver" and row["epoch"] == 1 for row in released))
        self.assertFalse(world.marker_path.exists())
        self.assertIn("cmd:stop", world.log_text())
        self.assertIn("cmd:start", world.log_text())
        self.assertTrue((world.state / "running").is_file())
        record = json.loads((out / "run.json").read_text(encoding="utf-8"))[0]
        self.assertEqual(record["route"], "qwen3-14b-awq")
        self.assertIsInstance(record["runner"], dict)
        self.assertEqual(record["runner"]["modes"], ["unconditional", "plain"])
        self.assertEqual(
            record["runner"]["config_copy_sha256"]["unconditional"],
            check_runs.sha256_file(out / "runner" / "runner.unconditional.json"),
        )
        self.assertEqual(
            record["runner"]["config_copy_sha256"]["plain"],
            check_runs.sha256_file(out / "runner" / "runner.plain.json"),
        )
        self.assertIn("@sha256:", record["runner"]["image"])
        baseline = json.loads((out / "lease-baseline.json").read_text(encoding="utf-8"))
        self.assertEqual(baseline, [["slot-001", "baseline-ws"]])
        rows = _jsonl(out / "rows.jsonl")
        self.assertEqual([row["trial_id"] for row in rows], ["window-admission/W0/i", "window-admission/W3/i"])
        self.assertTrue(all(row["partition"] is None and row["status"] == "completed" for row in rows))
        spec = json.loads((out / "trials" / "window-admission" / "W0" / "i" / "trial-spec.json").read_text(encoding="utf-8"))
        self.assertEqual(spec["coding"]["mode"], "unconditional")
        self.assertEqual(spec["coding"]["task_id"], "window-admission")
        self.assertEqual(spec["model"]["route"], "qwen3-14b-awq")
        plain = json.loads((out / "trials" / "window-admission" / "W3" / "i" / "trial-spec.json").read_text(encoding="utf-8"))
        self.assertEqual(plain["coding"]["mode"], "plain")
        self.assertEqual(out.stat().st_dev, world.lock_path.stat().st_dev)
        self.assertTrue((out / "driver.lock").is_file())

    def test_truncated_host_result_keeps_marker_without_restore(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        host = self.tmp / "truncated-host.py"
        host.write_text(TRUNCATED_HOST, encoding="utf-8")
        out = self.tmp / "out-truncated"
        cfg = {
            "argv": _coding_argv(out, "window-admission/W0/i"),
            "paths": _paths(world),
            "build_binary": str(world.listener),
            "release": "ok",
            "host": str(host),
            "host_env": {"DEMO_DB": str(world.db_path)},
        }
        proc = self.spawn(cfg)
        try:
            proc.wait(timeout=40)
        finally:
            self.stop(proc)
            _reap_socket(world.socket_path)
        self.assertNotEqual(proc.returncode, 0, self._tail(proc))
        self.assertTrue(world.marker_path.is_file(), self._tail(proc))
        self.assertIn("stop", world.commands())
        self.assertNotIn("start", world.commands())
        events = [row["event"] for row in _jsonl(out / "attempts.jsonl")]
        self.assertIn("prepare", events)
        self.assertNotIn("released", events)
        self.assertFalse((out / "rows.jsonl").exists())

    def test_corrupt_attempts_while_prepared_does_not_restore(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        host = self.tmp / "corrupt-attempts-host.py"
        host.write_text(CORRUPT_ATTEMPTS_HOST, encoding="utf-8")
        out = self.tmp / "out-corrupt-attempts"
        cfg = {
            "argv": _coding_argv(out, "window-admission/W0/i"),
            "paths": _paths(world),
            "build_binary": str(world.listener),
            "release": "ok",
            "host": str(host),
            "host_env": {"DEMO_DB": str(world.db_path)},
        }
        proc = self.spawn(cfg)
        try:
            proc.wait(timeout=40)
        finally:
            self.stop(proc)
            _reap_socket(world.socket_path)
        self.assertNotEqual(proc.returncode, 0, self._tail(proc))
        self.assertTrue(world.marker_path.is_file(), self._tail(proc))
        self.assertIn("stop", world.commands())
        self.assertNotIn("start", world.commands())
        self.assertIn("attempts.jsonl", self._tail(proc))

    def test_release_failure_keeps_marker_and_writes_no_row(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out"
        flag = self.tmp / "release-flag"
        argv = _coding_argv(out, "window-admission/W0/i")
        cfg = {
            "argv": argv,
            "paths": _paths(world),
            "build_binary": str(world.listener),
            "release": "fail",
            "release_flag": str(flag),
            "host_env": {"HOST_NO_RELEASE": "1"},
        }
        proc = self.spawn(cfg)
        try:
            proc.wait(timeout=40)
        finally:
            self.stop(proc)
            _reap_socket(world.socket_path)
        self.assertNotEqual(proc.returncode, 0, self._tail(proc))
        self.assertTrue(flag.is_file())
        self.assertTrue(world.marker_path.is_file())
        marker = json.loads(world.marker_path.read_text(encoding="utf-8"))
        self.assertEqual(marker["driver"]["pid"], proc.pid)
        self.assertEqual(marker["driver"]["pgid"], proc.pid)
        self.assertFalse((out / "rows.jsonl").exists())
        events = [row["event"] for row in _jsonl(out / "attempts.jsonl")]
        self.assertIn("prepare", events)
        self.assertIn("start", events)
        self.assertNotIn("released", events)
        text = world.log_text()
        self.assertIn("cmd:stop", text)
        self.assertNotIn("cmd:start", text)

    def test_open_prepare_refuses_without_writing_released(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out"
        out.mkdir()
        workspace = "still-open-ws"
        world.add_workspace(
            "slot-002", workspace, epoch=3, tenant="write-staleness", run_id="run-x", released=0,
        )
        prepare = {
            "event": "prepare",
            "trial_id": "window-admission/W0/i",
            "workspace_id": workspace,
            "tenant": "write-staleness",
            "run_id": "run-x",
            "invocation": "old",
            "ts": "2026-12-03T00:00:00Z",
        }
        (out / "attempts.jsonl").write_text(json.dumps(prepare) + "\n", encoding="utf-8")
        before = (out / "attempts.jsonl").read_bytes()
        code = self.run_main(
            _coding_argv(out, "window-admission/W0/i"),
            paths=world.paths,
            build_runner=_build(world),
        )
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertIn(workspace, admission["reason"])
        self.assertEqual((out / "attempts.jsonl").read_bytes(), before)
        self.assertFalse(any(row.get("event") in ("released", "deviation") for row in _jsonl(out / "attempts.jsonl")))
        self.assertNotIn("cmd:stop", world.log_text())
        self.assertNotIn("cmd:start", world.log_text())
        self.assertFalse(world.marker_path.exists())
        probe = os.open(world.lock_path, os.O_RDWR)
        try:
            fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            fcntl.flock(probe, fcntl.LOCK_UN)
            os.close(probe)

    def test_pool_lock_busy_is_an_admission_failure(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        held = os.open(world.lock_path, os.O_RDWR)
        self.addCleanup(os.close, held)
        fcntl.flock(held, fcntl.LOCK_EX)
        out = self.tmp / "out"
        proc = self.spawn({
            "argv": _coding_argv(out, "window-admission/W0/i"),
            "paths": _paths(world),
            "build_binary": str(world.listener),
        })
        try:
            proc.wait(timeout=30)
        finally:
            self.stop(proc)
        self.assertEqual(proc.returncode, 2, self._tail(proc))
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertIn("BlockingIOError", admission["reason"])
        self.assertFalse(world.marker_path.exists())
        self.assertNotIn("cmd:stop", world.log_text())
        self.assertFalse(any(
            row.get("event") in ("prepare", "start", "released", "deviation")
            for row in _jsonl(out / "attempts.jsonl")
        ))

    def test_recover_torn_journal_then_resume_twice(self):
        import study_runner
        from test_study_runner import _ScriptedRpc

        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "interrupted"
        argv, interrupted, _ = self._kill_mid_coding(world, out)
        journal = out / "attempts.jsonl"
        prepare = next(a for a in _jsonl(journal)
                       if a["event"] == "prepare" and a["trial_id"] == interrupted)
        workspace = prepare["workspace_id"]
        world.add_workspace("slot-002", workspace, tenant=prepare["tenant"], run_id=prepare["run_id"])
        fragment = b'{"event":"host_ex'
        with journal.open("ab") as stream:
            stream.write(fragment)
        rpc = _ScriptedRpc(unknown_until_stop=False, on_release=lambda: world.release_lease(workspace))
        self.assertEqual(study_runner.recover(world.paths, rpc=rpc, bound_s=1, readiness_s=5), 0)
        for _ in range(2):
            self._rerun_coding(world, argv)
        self.assertEqual([p.read_bytes() for p in out.glob("attempts.jsonl.torn-*")], [fragment])
        self.assertEqual(len(_starts(journal, interrupted)), 1)
        closed = [r for r in _jsonl(out / "rows.jsonl") if r["trial_id"] == interrupted]
        self.assertEqual([(r["status"], r["terminal"]) for r in closed], [("error", "closed_unfinished")])

    def test_sigkill_prepare_reconciles_absent(self):
        self._assert_sigkill_reconcile(db_state="absent", epoch=None)

    def test_sigkill_prepare_reconciles_released_epoch(self):
        self._assert_sigkill_reconcile(db_state="released", epoch=2)

    def _assert_sigkill_reconcile(self, db_state, epoch):
        import study_runner

        world = World()
        self.addCleanup(_reap_socket, world.socket_path)
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out"
        argv, kill_id, ids = self._kill_mid_coding(world, out)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = study_runner.recover(world.paths, bound_s=2, readiness_s=5, stop_term_s=3)
        self.assertEqual(code, 0, buf.getvalue())
        self.assertFalse(world.marker_path.exists(), buf.getvalue())
        self.assertTrue((world.state / "running").is_file(), buf.getvalue())
        if db_state == "released":
            prepare = next(
                row for row in _jsonl(out / "attempts.jsonl")
                if row.get("event") == "prepare" and row.get("trial_id") == kill_id
            )
            world.add_workspace(
                "slot-002",
                prepare["workspace_id"],
                epoch=2,
                tenant=prepare["tenant"],
                run_id=prepare["run_id"],
                released=1,
            )
        self._rerun_coding(world, argv)
        attempts = _jsonl(out / "attempts.jsonl")
        reconciled = [
            row for row in attempts
            if row.get("event") == "released" and row.get("by") == "reconcile"
        ]
        self.assertEqual(len(reconciled), 1)
        self.assertEqual(reconciled[0]["trial_id"], kill_id)
        self.assertEqual(reconciled[0]["db_state"], db_state)
        self.assertEqual(reconciled[0]["epoch"], epoch)
        self.assertEqual(len(_starts(out / "attempts.jsonl", kill_id)), 1)
        rows = {row["trial_id"]: row for row in _jsonl(out / "rows.jsonl")}
        self.assertEqual(set(rows), set(ids))
        killed = rows[kill_id]
        self.assertEqual(killed["status"], "error")
        self.assertEqual(killed["terminal"], "closed_unfinished")
        self.assertTrue(isinstance(killed["cause"], str) and killed["cause"].strip())
        for trial_id in ids:
            self.assertEqual(len(_starts(out / "attempts.jsonl", trial_id)), 1)
        self.assertEqual(rows[ids[0]]["status"], "completed")
        self.assertEqual(rows[ids[2]]["status"], "completed")
        self.assertFalse(world.marker_path.exists())
        self.assertTrue((world.state / "running").is_file())
        root = self.tmp / "root"
        _profiles(root)
        summary_path = root / "docs" / "evidence" / "write-staleness" / "dry-runs" / "coding" / "summary.json"
        summary = check_runs.summarize("coding", "all", "dry-run", [out], out=summary_path)
        self.assertNotIn(kill_id, summary["retried"])
        self.assertEqual(summary["retried"], [])
        problems = check_runs.main([
            "runs", "--scenario", "coding", "--partition", "all",
            "--root", str(root), "--population", "dry-run", "--partial",
        ])
        self.assertEqual(problems, 0)

    def _kill_mid_coding(self, world, out):
        ids = [
            "window-admission/W0/i",
            "window-admission/W0/ii",
            "window-admission/W0/iii",
        ]
        kill_id = ids[1]
        argv = [
            "--scenario", "coding",
            "--tasks", str(REPO / "bench" / "write-staleness" / "coding-tasks.json"),
            "--arms", "W0",
            "--timings", "i,ii,iii",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", ",".join(ids),
        ]
        proc = self.spawn(
            {
                "argv": argv,
                "paths": _paths(world),
                "build_binary": str(world.listener),
                "release": "ok",
                "trial_timeout_s": 600,
                "readiness_s": 5,
                "stop_term_s": 3,
            },
            env_extra={"KILL_TRIAL": kill_id},
        )
        try:
            self.assertTrue(
                _wait(lambda: bool(_starts(out / "attempts.jsonl", kill_id)), 40),
                self._tail(proc),
            )
            self.assertIsNone(proc.poll(), self._tail(proc))
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=10)
        finally:
            self.stop(proc)
        return argv, kill_id, ids

    def _rerun_coding(self, world, argv):
        proc = self.spawn({
            "argv": argv,
            "paths": _paths(world),
            "build_binary": str(world.listener),
            "release": "ok",
            "recover": "real",
            # Same timeout as _kill_mid_coding: one value per study (B5.2df).
            "trial_timeout_s": 600,
            "readiness_s": 5,
            "stop_term_s": 3,
        })
        try:
            proc.wait(timeout=60)
        finally:
            self.stop(proc)
            _reap_socket(world.socket_path)
        self.assertEqual(proc.returncode, 0, self._tail(proc))
        return proc

    def _tail(self, proc):
        path = getattr(proc, "log_path", None)
        if path is None or not path.is_file():
            return ""
        return path.read_text(encoding="utf-8", errors="replace")[-4000:]


def _wait(predicate, timeout):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return False


def _coding_argv(out, only):
    return [
        "--scenario", "coding",
        "--tasks", str(REPO / "bench" / "write-staleness" / "coding-tasks.json"),
        "--arms", "W0,W3",
        "--timings", "i",
        "--partition", "all",
        "--out", str(out),
        "--population", "dry-run",
        "--only", only,
    ]


def _arm_pool(world):
    doc = json.loads(world.config_path.read_text(encoding="utf-8"))
    doc["volume_slots"] = [{"id": "slot-001"}, {"id": "slot-002"}, {"id": "slot-003"}]
    world.config_path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    world._config_bytes = world.config_path.read_bytes()
    world._config_mtime = world.config_path.stat().st_mtime_ns
    (world.state / "running").write_bytes(b"running\n")


def _paths(world):
    return {
        "deploy": str(world.deploy),
        "runner_json": str(world.config_path),
        "runner_db": str(world.db_path),
        "deployed_binary": str(world.binary),
        "pool_lock": str(world.lock_path),
        "marker": str(world.marker_path),
        "runner_sh": str(world.runner_sh),
        "socket": str(world.socket_path),
    }


def _build(world):
    def build_runner(tree, out_dir, binary=world.listener):
        import study_runner
        return binary, study_runner.sha256_file(binary)
    return build_runner


def _reap_socket(path):
    from study_runner import socket_peer
    peer = socket_peer(path)
    if not peer:
        return
    try:
        os.kill(peer, signal.SIGKILL)
    except ProcessLookupError:
        pass


TRUNCATED_HOST = r"""
import json, os, sqlite3, sys
from pathlib import Path

spec = json.loads(Path(sys.argv[sys.argv.index("--spec") + 1]).read_text(encoding="utf-8"))
trial_dir = Path(spec["trial_dir"])
out = trial_dir.parents[3]
prepared = [
    json.loads(line) for line in (out / "attempts.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()
]
prepared = [row for row in prepared if row.get("event") == "prepare"][-1]
conn = sqlite3.connect(os.environ["DEMO_DB"])
conn.execute("INSERT OR IGNORE INTO volume_slots(id, spec_json) VALUES('slot-002','{}')")
conn.execute(
    "INSERT INTO workspaces(id,tenant_id,run_id,source_id,profile_id,epoch,revision,active_operation,baseline_hash,released) "
    "VALUES(?,?,?,'s','p',1,1,'op-x','b',0)",
    (prepared["workspace_id"], prepared["tenant"], prepared["run_id"]),
)
conn.execute(
    "INSERT INTO volume_leases(workspace_id,slot_id,tenant_id,run_id,source_id,profile_id,released,epoch,source_hash) "
    "VALUES(?,?,?,?,'s','p',0,1,'b')",
    (prepared["workspace_id"], "slot-002", prepared["tenant"], prepared["run_id"]),
)
conn.execute(
    "INSERT INTO operations(id,workspace_id,tenant_id,run_id,request_json,status,job_id,before_hash,dispatch_started,docker_start_intent) "
    "VALUES('op-x',?,?,?,'{}','unknown','j','b',1,0)",
    (prepared["workspace_id"], prepared["tenant"], prepared["run_id"]),
)
conn.commit()
conn.close()
(trial_dir / "host-result.json").write_text("{truncated", encoding="utf-8")
"""


CORRUPT_ATTEMPTS_HOST = TRUNCATED_HOST.replace(
    '(trial_dir / "host-result.json").write_text("{truncated", encoding="utf-8")\n',
    '(out / "attempts.jsonl").write_text("{not-json\\n", encoding="utf-8")\n'
    '(trial_dir / "host-result.json").write_text("{truncated", encoding="utf-8")\n',
)



TREE_HOST = r"""
import json, os, signal, sys, time
from pathlib import Path

spec_path = Path(sys.argv[sys.argv.index("--spec") + 1])
spec = json.loads(spec_path.read_text(encoding="utf-8"))
trial_dir = Path(spec["trial_dir"])
signal.signal(signal.SIGTERM, signal.SIG_IGN)

def write_pid(name, pid):
    fd = os.open(trial_dir / name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644)
    os.write(fd, str(pid).encode() + b"\n")
    os.fsync(fd)
    os.close(fd)

write_pid("host.pid", os.getpid())
child = os.fork()
if child == 0:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    grand = os.fork()
    if grand == 0:
        write_pid("grandchild.pid", os.getpid())
        time.sleep(300)
        os._exit(0)
    write_pid("child.pid", os.getpid())
    time.sleep(300)
    os._exit(0)
time.sleep(300)
"""


TERM_HOST = r"""
import json, os, signal, sys, time
from pathlib import Path

spec_path = Path(sys.argv[sys.argv.index("--spec") + 1])
spec = json.loads(spec_path.read_text(encoding="utf-8"))
trial_dir = Path(spec["trial_dir"])
trial_id = spec["trial_id"]

def handle(_signum, _frame):
    (trial_dir / "signal.txt").write_text("SIGTERM\n", encoding="utf-8")
    result = {
        "trial_id": trial_id,
        "session_id": "sess-term",
        "status": "completed",
        "cause": None,
        "terminal": "finish",
        "released": None,
        "score_input": "score-input.json",
    }
    tmp = trial_dir / "host-result.json.tmp"
    tmp.write_text(json.dumps(result) + "\n", encoding="utf-8")
    os.replace(tmp, trial_dir / "host-result.json")
    os._exit(0)

signal.signal(signal.SIGTERM, handle)
time.sleep(300)
"""


def _proc_gone(pid):
    path = Path(f"/proc/{pid}/stat")
    if not path.exists():
        return True
    try:
        text = path.read_text(encoding="utf-8")
        state = text.rsplit(") ", 1)[1].split()[0]
    except OSError:
        return True
    return state in ("Z", "X")


def _kill_if_script(pid, script):
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return
    if str(script).encode() not in raw:
        return
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


class FixedTimeoutTests(_DriverCase):
    """B5.2df: every trial runs with one fixed timeout; a trial starts only while a full window is left."""

    IDS = ["write-02/W0/i", "write-02/W0/ii", "write-02/W0/iii"]

    def _argv(self, tasks, out, batch):
        return [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", "i,ii,iii",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", ",".join(self.IDS),
            "--batch-seconds", str(batch),
        ]

    def test_trial_near_the_batch_end_waits_for_the_next_batch(self):
        # Window = 2.0 timeout + 0.4 grace + 0.6 cleanup = 3.0 s of a 4.0 s batch. The first trial takes ~1.6 s, so
        # less than a window is left afterwards. The B5.2d driver started the next trial with a shortened timeout
        # (about 1 s) and closed it as a timeout; now it waits for the next batch and runs with the full timeout.
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        for invocation in range(3):
            self.assertEqual(
                self.run_main(self._argv(tasks, out, 4.0), host_env={"HOST_SLEEP": "1.6"}, trial_timeout_s=2.0), 0)
            self.assertEqual([row["trial_id"] for row in _starts(out / "attempts.jsonl")], self.IDS[:invocation + 1])
            rows = _jsonl(out / "rows.jsonl")
            self.assertEqual([row["trial_id"] for row in rows], self.IDS[:invocation + 1])
            self.assertEqual([row["status"] for row in rows], ["completed"] * (invocation + 1), rows)
            self.assertNotIn("timeout", [row.get("terminal") for row in rows])
            if invocation < 2:
                limits = [e for e in _events(out / "attempts.jsonl", "deviation") if e.get("kind") == "batch_limit"]
                self.assertEqual(len(limits), invocation + 1)
                self.assertIn("full trial window", limits[-1]["detail"])
        records = json.loads((out / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(len(records), 3)
        self.assertEqual({record["trial_timeout_s"] for record in records}, {2.0})
        root = self.tmp / "root"
        _profiles(root)
        summary = root / "docs" / "evidence" / "write-staleness" / "dry-runs" / "saas" / "summary.json"
        check_runs.summarize("saas", "all", "dry-run", [str(out)], out=summary)
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            code = check_runs.main([
                "runs", "--scenario", "saas", "--partition", "all",
                "--root", str(root), "--population", "dry-run", "--partial",
            ])
        self.assertEqual((code, buf.getvalue()), (0, ""))

    def test_window_is_checked_again_after_a_mode_switch(self):
        # Coding batches start the runner for a new mode before a trial. Window = 1.0 timeout + 0.3 grace + 0.45
        # cleanup = 1.75 s of a 3.0 s batch. The first trial (0.5 s) leaves ~2.5 s, enough for a window; the switch to
        # the second trial's mode takes 1.0 s and leaves ~1.5 s, so the second trial is not started.
        import types
        from unittest.mock import patch

        import run_trials

        run_trials._modules()
        out = self.tmp / "out"
        out.mkdir()
        options = self.options(trial_timeout_s=1.0)
        state = types.SimpleNamespace(out=out)
        trials = [types.SimpleNamespace(trial_id="window-admission/W0/i"),
                  types.SimpleNamespace(trial_id="window-admission/W3/i")]
        modes, ran = [], []

        def on_mode(trial):
            modes.append(trial.trial_id)
            if len(modes) == 2:
                time.sleep(1.0)

        def fake_trial(trial, *args):
            ran.append((trial.trial_id, args[-2]))
            time.sleep(0.5)

        with patch.object(run_trials, "_run_trial", fake_trial):
            limited = run_trials._run_pending(
                trials, None, options, state, None, None, None, "inv-mode", [], [], "route", None, 3.0,
                time.monotonic(), on_mode)
        self.assertTrue(limited)
        self.assertEqual(modes, ["window-admission/W0/i", "window-admission/W3/i"])
        self.assertEqual(ran, [("window-admission/W0/i", 1.0)])
        limits = [e for e in _events(out / "attempts.jsonl", "deviation") if e.get("kind") == "batch_limit"]
        self.assertEqual(len(limits), 1)
        self.assertIn("full trial window", limits[0]["detail"])

    def test_batch_shorter_than_one_window_is_refused(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        err = io.StringIO()
        # Window = 30 s timeout + 1 s grace + 1.5 s cleanup > 10 s.
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as raised:
            self.run_main(self._argv(tasks, out, 10), trial_timeout_s=30)
        self.assertEqual(raised.exception.code, 2)
        self.assertIn("shorter than one trial window", err.getvalue())
        self.assertFalse((out / "attempts.jsonl").exists())

    def test_run_record_carries_the_fixed_timeout(self):
        import run_trials

        self.assertEqual(run_trials.TRIAL_TIMEOUT_S, 1800.0)
        self.assertEqual(run_trials.Options().trial_timeout_s, run_trials.TRIAL_TIMEOUT_S)
        flags = [flag for action in run_trials._parser()._actions for flag in action.option_strings]
        self.assertEqual([flag for flag in flags if "timeout" in flag], [])
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._argv(tasks, out, 3500)
        argv[argv.index("--only") + 1] = self.IDS[0]
        self.assertEqual(self.run_main(argv), 0)
        record, = json.loads((out / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(record["trial_timeout_s"], 30.0)
        self.assertIsInstance(record["trial_timeout_s"], float)


class HostTimeoutTests(_DriverCase):
    def _saas_one(self, out):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        return [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", "i",
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", "write-02/W0/i",
        ]

    def _read_pid(self, path):
        return int(path.read_text(encoding="utf-8").strip())

    def test_timeout_kills_descendant_tree(self):
        script = self.tmp / "tree_host.py"
        script.write_text(TREE_HOST, encoding="utf-8")
        out = self.tmp / "out"
        trial_dir = out / "trials" / "write-02" / "W0" / "i"
        self.addCleanup(lambda: self._reap_tree(trial_dir, script))
        host = [PY, str(script)]
        code = self.run_main(
            self._saas_one(out),
            host_commands={"saas": host, "coding": host},
            trial_timeout_s=2.0,
            host_term_grace_s=0.4,
        )
        self.assertEqual(code, 0)
        row = _jsonl(out / "rows.jsonl")[0]
        self.assertEqual(row["status"], "error")
        self.assertEqual(row["terminal"], "timeout")
        self.assertIn("timed out", row["cause"])
        pids = [self._read_pid(trial_dir / name) for name in ("host.pid", "child.pid", "grandchild.pid")]
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not all(_proc_gone(pid) for pid in pids):
            time.sleep(0.05)
        alive = [pid for pid in pids if not _proc_gone(pid)]
        self.assertEqual(alive, [], row["cause"])
        self.assertIn("SIGKILL", row["cause"])

    def test_timeout_sigterm_is_still_a_timeout_row(self):
        script = self.tmp / "term_host.py"
        script.write_text(TERM_HOST, encoding="utf-8")
        out = self.tmp / "out"
        trial_dir = out / "trials" / "write-02" / "W0" / "i"
        host = [PY, str(script)]
        code = self.run_main(
            self._saas_one(out),
            host_commands={"saas": host, "coding": host},
            trial_timeout_s=0.4,
            host_term_grace_s=2.0,
        )
        self.assertEqual(code, 0)
        row = _jsonl(out / "rows.jsonl")[0]
        self.assertEqual(row["terminal"], "timeout")
        self.assertIn("timed out", row["cause"])
        self.assertIn("SIGTERM", row["cause"])
        self.assertNotIn("SIGKILL", row["cause"])
        self.assertEqual((trial_dir / "signal.txt").read_text(encoding="utf-8").strip(), "SIGTERM")

    def _reap_tree(self, trial_dir, script):
        for name in ("host.pid", "child.pid", "grandchild.pid"):
            path = trial_dir / name
            if not path.is_file():
                continue
            try:
                pid = int(path.read_text(encoding="utf-8").strip())
            except ValueError:
                continue
            _kill_if_script(pid, script)


class CodeDatabaseTests(_DriverCase):
    """The driver stops per-trial coding databases. Stand-ins never call Docker."""

    def _run_coding(self, world, argv, **cfg):
        proc = self.spawn({
            "argv": argv,
            "paths": _paths(world),
            "build_binary": str(world.listener),
            "release": "ok",
            **cfg,
        })
        try:
            proc.wait(timeout=40)
        finally:
            self.stop(proc)
            _reap_socket(world.socket_path)
        return proc

    def _spec_name(self, out, trial_id):
        task, arm, timing = trial_id.split("/")
        spec = json.loads((out / "trials" / task / arm / timing / "trial-spec.json").read_text(encoding="utf-8"))
        name = spec["coding"]["database_name"]
        workspace = spec["coding"]["workspace_id"]
        slug = "".join(char for char in workspace.lower() if char.isalnum())[:12]
        self.assertEqual(name, "hfdev-b5-2d-code-" + slug)
        self.assertRegex(name, r"^hfdev-b5-2d-code-[a-z0-9]{12}$")
        return name

    def test_leftover_stops_share_one_deadline_then_resume(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "two-leftovers"
        argv = _coding_argv(out, "window-admission/W0/i")
        pending = ["hfdev-b5-2d-code-" + c * 12 for c in "ab"]
        stopped = []
        def stop(name):
            if name in pending:
                stopped.append(name)
                time.sleep(0.8)
                pending.remove(name)
        options = dict(paths=world.paths, build_runner=_build(world),
                       list_code_containers=lambda: list(pending), database_stop=stop, trial_timeout_s=0.2)
        begin = time.monotonic()
        self.assertEqual(self.run_main(argv + ["--batch-seconds", "0.30"], **options), 0)
        self.assertLess(time.monotonic() - begin, 0.55)
        self.assertEqual(stopped, pending[:1])
        self.assertEqual(_starts(out / "attempts.jsonl"), [])
        self.assertEqual(_jsonl(out / "admissions.jsonl")[-1]["checks"]["pending_database_stops"], pending)
        log = self.tmp / "retry-stops.txt"
        proc = self._run_coding(world, argv + ["--batch-seconds", "8"], code_containers=pending,
                                database_stop_log=str(log), database_stop_delay=0.8, trial_timeout_s=1.0)
        self.assertEqual(proc.returncode, 0, self._tail(proc))
        self.assertEqual(log.read_text().splitlines()[:2], pending)
        self.assertEqual(len(_starts(out / "attempts.jsonl")), 1)

    def test_stop_after_normal_and_error_exits_and_admission_leftovers(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out-stops"
        log = self.tmp / "stops.txt"
        leftovers = ["hfdev-b5-2d-code-aaaaaaaaaaaa", "hfdev-b5-2d-code-bbbbbbbbbbbb"]
        proc = self._run_coding(
            world,
            _coding_argv(out, "window-admission/W0/i,window-admission/W3/i"),
            host_env={"FAIL_TRIAL": "window-admission/W3/i"},
            database_stop_log=str(log),
            code_containers=leftovers,
        )
        self.assertEqual(proc.returncode, 0, self._tail(proc))
        rows = {row["trial_id"]: row for row in _jsonl(out / "rows.jsonl")}
        self.assertEqual(rows["window-admission/W0/i"]["status"], "completed")
        self.assertEqual(rows["window-admission/W3/i"]["status"], "error")
        self.assertIn("host exited 7", rows["window-admission/W3/i"]["cause"])
        stopped = log.read_text(encoding="utf-8").splitlines() if log.is_file() else []
        expected = [
            *leftovers,
            self._spec_name(out, "window-admission/W0/i"),
            self._spec_name(out, "window-admission/W3/i"),
        ]
        self.assertEqual(stopped, expected)

    def test_stop_after_timeout_kill(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out-timeout"
        log = self.tmp / "timeout-stops.txt"
        trial_id = "window-admission/W0/i"
        proc = self._run_coding(
            world,
            _coding_argv(out, trial_id),
            host_env={"KILL_TRIAL": trial_id},
            database_stop_log=str(log),
            code_containers=[],
            trial_timeout_s=0.4,
            host_term_grace_s=0.3,
        )
        self.assertEqual(proc.returncode, 0, self._tail(proc))
        row = _jsonl(out / "rows.jsonl")[0]
        self.assertEqual(row["trial_id"], trial_id)
        self.assertEqual(row["status"], "error")
        self.assertEqual(row["terminal"], "timeout")
        stopped = log.read_text(encoding="utf-8").splitlines() if log.is_file() else []
        self.assertEqual(stopped, [self._spec_name(out, trial_id)])

    def test_stop_failure_is_logged_and_the_row_stays(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.tmp / "out-stop-fail"
        trial_id = "window-admission/W0/i"
        proc = self._run_coding(
            world,
            _coding_argv(out, trial_id),
            database_stop_fail=True,
            code_containers=["hfdev-b5-2d-code-cccccccccccc"],
        )
        self.assertEqual(proc.returncode, 0, self._tail(proc))
        row = _jsonl(out / "rows.jsonl")[0]
        self.assertEqual(row["status"], "completed")
        self.assertEqual(row["terminal"], "finish")
        host_log = (out / "trials" / "window-admission" / "W0" / "i" / "host.log").read_text(encoding="utf-8")
        self.assertIn("database stop failed", host_log)
        self.assertIn("hfdev-b5-2d-code-cccccccccccc", self._tail(proc))

    def test_refused_admission_stops_no_container(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        world.marker_path.write_text("{}\n", encoding="utf-8")
        out = self.tmp / "out-refused"
        stopped = []
        code = self.run_main(
            _coding_argv(out, "window-admission/W0/i"),
            paths=world.paths,
            build_runner=_build(world),
            database_stop=lambda name: stopped.append(name),
            list_code_containers=lambda: ["hfdev-b5-2d-code-dddddddddddd"],
        )
        self.assertEqual(code, 2)
        self.assertEqual(stopped, [])
        self.assertFalse((out / "rows.jsonl").exists())


class ForcedCompactionRowTests(_DriverCase):
    """New rows carry forced_compaction. Legacy readers still treat a missing key as null."""

    def _argv(self, tasks, out, timing="i"):
        return [
            "--scenario", "saas",
            "--tasks", str(tasks),
            "--arms", "W0",
            "--timings", timing,
            "--partition", "all",
            "--out", str(out),
            "--population", "dry-run",
            "--only", f"write-02/W0/{timing}",
        ]

    def _check(self, out, root):
        _profiles(root)
        summary = root / "docs" / "evidence" / "write-staleness" / "dry-runs" / "saas" / "summary.json"
        check_runs.summarize("saas", "all", "dry-run", [str(out)], out=summary)
        buf = io.StringIO()
        with contextlib.redirect_stderr(buf):
            code = check_runs.main([
                "runs", "--scenario", "saas", "--partition", "all",
                "--root", str(root), "--population", "dry-run", "--partial",
            ])
        return code, buf.getvalue()

    def test_completed_timing_i_row_carries_null(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        self.assertEqual(self.run_main(self._argv(tasks, out)), 0)
        row, = _jsonl(out / "rows.jsonl")
        self.assertIn("forced_compaction", row)
        self.assertIsNone(row["forced_compaction"])

    def _close_again(self, out, plant):
        row, = _jsonl(out / "rows.jsonl")
        directory = out / row["transcript_dir"]
        plant(directory, row)
        for name in ("score-input.json", "host-result.json"):
            (directory / name).unlink()
        (out / "rows.jsonl").unlink()
        return directory, row

    def test_closed_unfinished_reads_request_file_without_journal(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._argv(tasks, out, "iii")
        self.assertEqual(self.run_main(argv), 0)

        def plant(directory, row):
            sid = row["session_id"]
            spec = json.loads((directory / "trial-spec.json").read_text())
            resource = spec["saas"]["task"]["resource"]
            race = directory / sid
            race.mkdir(exist_ok=True)
            journal = race / "race-events.jsonl"
            if journal.exists():
                journal.unlink()
            envelope = {
                "runId": sid, "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
                "data": {"compactionId": "ab" * 32, "seq": 4, "messages": [
                    {"role": "tool", "toolCallId": "read", "content": "observed"},
                ]},
            }
            (race / "forced-compaction.json").write_text(json.dumps(envelope) + "\n")

        self._close_again(out, plant)
        self.assertEqual(self.run_main(argv), 0)
        closed, = _jsonl(out / "rows.jsonl")
        self.assertEqual(closed["terminal"], "closed_unfinished")
        self.assertIn("forced_compaction", closed)
        self.assertEqual(closed["forced_compaction"], {
            "compaction_id": "ab" * 32, "request_seq": 4, "committed": False, "fallback": None,
        })

    def test_transcript_summary_marks_committed_and_fallback(self):
        tasks = _copy_saas(DEV_TASKS, self.tmp / "tasks")
        out = self.tmp / "out"
        argv = self._argv(tasks, out, "iii")
        self.assertEqual(self.run_main(argv), 0)
        compaction_id = "cd" * 32

        def plant(directory, row):
            sid = row["session_id"]
            spec = json.loads((directory / "trial-spec.json").read_text())
            resource = spec["saas"]["task"]["resource"]
            race = directory / sid
            race.mkdir(exist_ok=True)
            envelope = {
                "runId": sid, "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
                "data": {"compactionId": compaction_id, "seq": 2, "messages": []},
            }
            (race / "forced-compaction.json").write_text(json.dumps(envelope) + "\n")
            committed = race / "forced-compaction-committed.json"
            if committed.exists():
                committed.unlink()
            summary = f'<holdfast-summary v="1" id="{compaction_id}" fallback="false">noted</holdfast-summary>'
            with (directory / "transcript.jsonl").open("a", encoding="utf-8") as handle:
                handle.write(json.dumps({
                    "kind": "request", "call_id": "later", "run_id": sid,
                    "messages": [{"role": "user", "content": summary}],
                }) + "\n")

        self._close_again(out, plant)
        self.assertEqual(self.run_main(argv), 0)
        closed, = _jsonl(out / "rows.jsonl")
        self.assertIn("forced_compaction", closed)
        self.assertEqual(closed["forced_compaction"]["committed"], True)
        self.assertEqual(closed["forced_compaction"]["fallback"], False)
        self.assertEqual(closed["forced_compaction"]["compaction_id"], compaction_id)

    def test_unpublished_score_counts_compacted_results(self):
        trial = self.tmp / "killed"
        session = trial / "sid"
        session.mkdir(parents=True)
        resource = "sfdc://Case/500000000000001AAA"
        spec = {"timing": "iii", "run_id": "trial-run", "saas": {"task": {"resource": resource, "mutation": {"Status": "Closed"}}}}
        (trial / "trial-spec.json").write_text(json.dumps(spec))
        envelope = {
            "runId": "sid", "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
            "data": {"compactionId": "ef" * 32, "seq": 2, "messages": [
                {"role": "tool", "toolCallId": "read", "content": "{\"Status\":\"New\"}"},
            ]},
        }
        (session / "forced-compaction.json").write_text(json.dumps(envelope) + "\n")
        entries = [
            {"kind": "request", "run_id": "sid", "call_id": "before"},
            {"kind": "response", "run_id": "sid", "call_id": "s:1", "toolCalls": [
                {"id": "read", "name": "salesforce.query", "args": {"soql": "SELECT Status FROM Case WHERE Id = '500'"}},
            ], "usage": {"input": 4, "output": 1}},
        ]
        score = check_runs.unpublished_score(trial, entries=entries)
        self.assertEqual(score["tool_calls"], 1)


class StudyRunIdTests(unittest.TestCase):
    def test_coding_ids_are_dashed_uuids_and_saas_ids_stay_hex(self):
        import run_trials

        coding = run_trials.study_run_id("coding")
        parsed = uuid.UUID(coding)
        self.assertEqual(parsed.version, 4)
        self.assertIn("-", coding)
        self.assertEqual(str(parsed), coding)
        saas = run_trials.study_run_id("saas")
        self.assertEqual(len(saas), 32)
        self.assertNotIn("-", saas)
        self.assertTrue(all(char in "0123456789abcdef" for char in saas))


if __name__ == "__main__":
    unittest.main()
