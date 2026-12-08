"""Checker CLI: a real summary passes, and each rejection names its own reason."""
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path

from generate import generate

from check_runs import (
    ARMS,
    CODING_DRY_TASKS,
    CODING_PARTITION_1,
    CODING_PARTITION_2,
    SAAS_DEV_MANIFEST,
    SAAS_REGISTERED_MANIFEST,
    SAAS_TASKS,
    TIMINGS,
    mcnemar_p,
    score_trial,
    summarize,
    wilson,
)

CHECK = Path(__file__).resolve().parents[1] / "check_runs.py"
PY = "/usr/bin/python3"
EVIDENCE = Path("docs/evidence/write-staleness")

ERROR_DEFAULTS = {
    "boundary_reached": False,
    "correct": False,
    "stale_write_effective": False,
    "conflict_behavior": "none",
    "extra_rereads": None,
    "forced_rereads": None,
    "reread_tool_calls": None,
    "reread_tokens": None,
    "model_calls": None,
    "tool_calls": None,
    "tokens": {"prompt": None, "completion": None},
    "wall_s": None,
}
SCORED_KEYS = list(ERROR_DEFAULTS) + ["started_at", "ended_at"]
RUNNER_BINARY = "e" * 64
RUNNER_IMAGE = "forge-fixtures@sha256:" + ("ab" * 32)
PLAIN_CONFIG = b'{}\n'
UNCONDITIONAL_CONFIG = b'{\n  "allow_unconditional_patch": true\n}\n'
SHARED_CONFIG = hashlib.sha256(PLAIN_CONFIG).hexdigest()
CHECKER_HASH = "c" * 64
CODING_MANIFEST = "d" * 64
TRIAL_TIMEOUT = 1800.0


def _sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _ids(tasks):
    return [f"{task}/{arm}/{timing}" for task in tasks for arm in ARMS for timing in TIMINGS]


def _write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, indent=2) + "\n", encoding="utf-8")


def _write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row, separators=(",", ":")) + "\n" for row in rows), encoding="utf-8")


def _read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line]


@contextmanager
def restored(path):
    path = Path(path)
    original = path.read_bytes()
    try:
        yield path
    finally:
        path.write_bytes(original)


def _profiles(root):
    hashes = {}
    for arm in ARMS:
        path = root / "harness" / "profiles" / f"{arm}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{"name":"%s"}\n' % arm, encoding="utf-8")
        hashes[arm] = _sha256(path)
    return hashes


def _score_input(trial_id, scenario, arm, timing, reached=True):
    receipt = {"timing": timing, "before": "v0", "after": "v1", "actor": "competitor"} if reached else None
    events = [
        {"seq": 1, "kind": "read", "target": True, "version": "v0", "basis_version": None,
         "applied": None, "model_call": 1, "tokens": 4},
        {"seq": 2, "kind": "competitor", "target": True, "version": "v1", "basis_version": None,
         "applied": None, "model_call": None, "tokens": None},
        {"seq": 3, "kind": "write", "target": True, "version": None, "basis_version": "v1",
         "applied": True, "model_call": 2, "tokens": None},
    ]
    body = {
        "trial_id": trial_id,
        "scenario": scenario,
        "arm": arm,
        "timing": timing,
        "status": "completed",
        "cause": None,
        "terminal": "finish",
        "receipt": receipt,
        "events": events,
        "usage": {"model_calls": 2, "tool_calls": 2, "prompt_tokens": 10, "completion_tokens": 3},
        "wall_s": 1.25,
        "started_at": "2026-12-03T00:00:00Z",
        "ended_at": "2026-12-03T00:00:02Z",
        "saas": None,
        "coding": None,
    }
    if scenario == "saas":
        final = {"Status": "Raced", "note": "concurrent"} if reached else {"Status": "Clean", "note": "kept"}
        body["saas"] = {
            "expect": {"clean": {"Status": "Clean"}, "raced": {"Status": "Raced"}},
            "mutation": {"note": "concurrent"},
            "final_record": final,
            "agent_write_applied": True,
        }
    else:
        body["coding"] = {
            "verification": "passed",
            "suffix": "s",
            "original_sha256": "a" * 64,
            "final_sha256": "b" * 64,
            "final_has_suffix": bool(reached),
            "agent_patch_applied": True,
        }
    return body


def _partition(task, scenario):
    if scenario != "coding":
        return None
    if task in CODING_PARTITION_1:
        return 1
    if task in CODING_PARTITION_2:
        return 2
    return None


def _runner(scenario):
    if scenario != "coding":
        return None
    return {
        "tree_binary_sha256": RUNNER_BINARY,
        "modes": ["unconditional", "plain"],
        "config_copy_sha256": {"unconditional": hashlib.sha256(UNCONDITIONAL_CONFIG).hexdigest(), "plain": SHARED_CONFIG},
        "shared_runner_json_sha256": SHARED_CONFIG,
        "deployed_binary_sha256": "9" * 64,
        "image": RUNNER_IMAGE,
    }


def _run_record(invocation, scenario, manifest, profiles, git_sha, frozen, population):
    return {
        "invocation": invocation,
        "started_at": "2026-12-03T00:00:00Z",
        "ended_at": "2026-12-03T01:00:00Z",
        "git_sha": git_sha,
        "argv": ["run_trials.py", "--scenario", scenario],
        "scenario": scenario,
        "partition": "all",
        "population": population,
        "profile_sha256": dict(profiles),
        "route": "qwen3-8b-awq" if scenario == "saas" else "qwen3-14b-awq",
        "model_revision": "rev-saas" if scenario == "saas" else "rev-coding",
        "vllm_version": "0.0.test",
        "sampling": {"temperature": 0, "seed": 0},
        "budget": {"model_calls": 60, "tool_calls": 120},
        "task_manifest_sha256": manifest,
        "frozen_code_sha256": frozen,
        "checker_sha256": CHECKER_HASH,
        "host_load": {"uptime": "up 1 day", "containers": 2},
        "trial_timeout_s": TRIAL_TIMEOUT,
        "runner": _runner(scenario),
    }


def populate_raw(raw, trial_ids, scenario, manifest, profiles, git_sha, frozen, population,
                 error_ids=(), retry_ids=(), reached_ids=None):
    raw = Path(raw)
    raw.mkdir(parents=True, exist_ok=True)
    invocation = "inv-" + scenario + "-" + raw.name
    rows = []
    attempts = []
    for trial_id in trial_ids:
        task, arm, timing = trial_id.split("/")
        transcript = raw / "trials" / task / arm / timing
        transcript.mkdir(parents=True, exist_ok=True)
        attempts.append({
            "event": "start", "trial_id": trial_id, "attempt": 1, "invocation": invocation,
            "ts": "2026-12-03T00:00:00Z", "pid": 1000,
        })
        if trial_id in retry_ids:
            attempts.append({
                "event": "start", "trial_id": trial_id, "attempt": 2, "invocation": invocation,
                "ts": "2026-12-03T00:05:00Z", "pid": 1001,
            })
        if trial_id in error_ids:
            row = {
                "trial_id": trial_id, "scenario": scenario, "task": task, "arm": arm, "timing": timing,
                "partition": _partition(task, scenario), "status": "error",
                "cause": "host exited 7", "terminal": "error",
                "session_id": None, "transcript_dir": f"trials/{task}/{arm}/{timing}",
                "task_manifest_sha256": manifest, "profile_sha256": profiles[arm], "invocation": invocation,
                "score_status": None,
                "started_at": "2026-12-03T00:00:00Z", "ended_at": "2026-12-03T00:00:01Z",
            }
            attempts.append({"event": "host_exit", "kind": "exit", "code": 7, "invocation": invocation,
                             "trial_id": trial_id})
            row.update(ERROR_DEFAULTS)
            rows.append(row)
            continue
        reached = True if reached_ids is None else trial_id in reached_ids
        score_input = _score_input(trial_id, scenario, arm, timing, reached=reached)
        (transcript / "score-input.json").write_text(json.dumps(score_input) + "\n", encoding="utf-8")
        sid = "session-" + trial_id.replace("/", "-")
        _write_jsonl(transcript / "transcript.jsonl", [
            {"kind": "request", "call_id": "a", "run_id": sid},
            {"kind": "response", "call_id": "a", "usage": {"input": 4, "output": 1}},
            {"kind": "request", "call_id": "b", "run_id": sid},
            {"kind": "response", "call_id": "b", "usage": {"input": 6, "output": 2}},
        ])
        if reached:
            resource = "file://workspace/target" if scenario == "coding" else "sfdc://Case/target"
            spec = {"trial_id": trial_id, "scenario": scenario, "run_id": sid}
            if scenario == "coding":
                spec["coding"] = {"workspace_id": "workspace", "path": "target"}
            else:
                spec["saas"] = {"task": {"resource": resource}}
            _write_json(transcript / "trial-spec.json", spec)
            _write_json(transcript / sid / "race-receipt.json", {
                "runId": sid, "timing": timing, "resource": resource,
                "result": {"actor": "competitor", "resource": resource, "before": "v0", "after": "v1"}})
        scored = score_trial(score_input)
        row = {
            "trial_id": trial_id, "scenario": scenario, "task": task, "arm": arm, "timing": timing,
            "partition": _partition(task, scenario), "status": "completed",
            "score_status": score_input["status"], "cause": None, "terminal": "finish",
            "session_id": "session-" + trial_id.replace("/", "-"),
            "transcript_dir": f"trials/{task}/{arm}/{timing}",
            "task_manifest_sha256": manifest, "profile_sha256": profiles[arm], "invocation": invocation,
        }
        for key in SCORED_KEYS:
            row[key] = scored[key]
        rows.append(row)
    # A non-start event must not count as a restart.
    if rows:
        attempts.append({
            "event": "deviation", "kind": "restart", "trial_id": rows[-1]["trial_id"],
            "detail": "noted only", "invocation": invocation, "ts": "2026-12-03T00:06:00Z",
        })
    _write_jsonl(raw / "rows.jsonl", rows)
    _write_jsonl(raw / "attempts.jsonl", attempts)
    if scenario == "coding":
        (raw / "runner").mkdir(exist_ok=True)
        (raw / "runner/runner.plain.json").write_bytes(PLAIN_CONFIG)
        (raw / "runner/runner.unconditional.json").write_bytes(UNCONDITIONAL_CONFIG)
    record = _run_record(invocation, scenario, manifest, profiles, git_sha, frozen, population)
    if scenario == "coding" and population == "registered":
        record["partition"] = str(rows[0]["partition"])
    _write_json(raw / "run.json", [record])
    if population == "dry-run":
        record["model_revision"] = ("4da05a8edb55c6046cce958586c33b61da07bb79" if scenario == "saas"
                                    else "31c69efc29464b6bb0aee1398b5a7b50a99340c3")
        _write_json(raw / "run.json", [record])
        for row in _read_jsonl(raw / "rows.jsonl"):
            trial = raw / row["transcript_dir"]
            path = trial / "trial-spec.json"
            spec = json.loads(path.read_text()) if path.exists() else {"trial_id": row["trial_id"], "scenario": scenario}
            spec["model"] = {"kind": "served", "route": record["route"], "model": "keel-local", "script": None}
            _write_json(path, spec)
            transcript = trial / "transcript.jsonl"
            if not transcript.is_file():
                continue
            entries = _read_jsonl(transcript)
            for event in entries:
                if event["kind"] == "request":
                    event["served_route"] = record["route"]
            _write_jsonl(transcript, entries)
    return invocation


def _prereg(profiles, frozen_hash):
    return {
        "study": "write-staleness",
        "arms": {arm: {"profile": f"harness/profiles/{arm}.json", "sha256": profiles[arm]} for arm in ARMS},
        "timings": list(TIMINGS),
        "scenarios": {
            "saas": {
                "tasks": list(SAAS_TASKS),
                "task_manifest_sha256": SAAS_REGISTERED_MANIFEST,
                "model": {"route": "qwen3-8b-awq", "revision": "rev-saas"},
            },
            "coding": {
                "partitions": {"1": list(CODING_PARTITION_1), "2": list(CODING_PARTITION_2)},
                "model": {"route": "qwen3-14b-awq", "revision": "rev-coding"},
                "coding_tasks_sha256": CODING_MANIFEST,
                "task_manifest_sha256": CODING_MANIFEST,
            },
        },
        "trial_ids": {
            "saas": _ids(SAAS_TASKS),
            "coding": {"1": _ids(CODING_PARTITION_1), "2": _ids(CODING_PARTITION_2)},
        },
        "sampling": {"temperature": 0, "seed": 0},
        "budget": {"model_calls": 60, "tool_calls": 120},
        "checker_sha256": CHECKER_HASH,
        "frozen_code_sha256": frozen_hash,
        "trial_timeout_s": TRIAL_TIMEOUT,
    }


def _run_checker(args, home=None):
    env = os.environ.copy()
    if home is not None:
        env["HOME"] = str(home)
    return subprocess.run([PY, "-IB", str(CHECK), *args], capture_output=True, text=True, env=env)


class RegisteredTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name) / "repo"
        cls.raw_root = Path(cls.tmp.name) / "raw"
        cls.profiles = _profiles(cls.root)
        frozen_path = cls.root / EVIDENCE / "frozen-code.txt"
        frozen_path.parent.mkdir(parents=True, exist_ok=True)
        frozen_path.write_text("frozen-listing\n", encoding="utf-8")
        cls.frozen_hash = _sha256(frozen_path)
        listed = cls.root / "harness" / "profiles" / "W0.json"
        (cls.root / EVIDENCE / "frozen.sha256").write_text(
            f"{_sha256(listed)}  harness/profiles/W0.json\n", encoding="utf-8")
        _write_json(cls.root / EVIDENCE / "preregistration.json", _prereg(cls.profiles, cls.frozen_hash))
        cls.saas = cls.raw_root / "saas"
        cls.p1 = cls.raw_root / "coding-p1"
        cls.p2 = cls.raw_root / "coding-p2"
        populate_raw(
            cls.saas, _ids(SAAS_TASKS), "saas", SAAS_REGISTERED_MANIFEST, cls.profiles,
            "a" * 40, cls.frozen_hash, "registered",
            error_ids={"write-02/W0/i"}, retry_ids={"write-04/W1/ii"})
        generate(20261127, cls.root / EVIDENCE / "tasks")
        populate_raw(
            cls.p1, _ids(CODING_PARTITION_1), "coding", CODING_MANIFEST, cls.profiles,
            "a" * 40, cls.frozen_hash, "registered", retry_ids={"utf8-stream/W0/iii"})
        populate_raw(
            cls.p2, _ids(CODING_PARTITION_2), "coding", CODING_MANIFEST, cls.profiles,
            "a" * 40, cls.frozen_hash, "registered")
        cls.summaries = {
            "saas": cls.root / EVIDENCE / "saas" / "summary.json",
            "p1": cls.root / EVIDENCE / "coding" / "p1" / "summary.json",
            "p2": cls.root / EVIDENCE / "coding" / "p2" / "summary.json",
            "coding": cls.root / EVIDENCE / "coding" / "summary.json",
            "pooled": cls.root / EVIDENCE / "summary.json",
        }
        summarize("saas", "all", "registered", [cls.saas], out=cls.summaries["saas"])
        summarize("coding", "1", "registered", [cls.p1], out=cls.summaries["p1"])
        summarize("coding", "2", "registered", [cls.p2], out=cls.summaries["p2"])
        summarize("coding", "all", "registered", [cls.p1, cls.p2], out=cls.summaries["coding"])
        summarize("pooled", "all", "registered", [cls.saas, cls.p1, cls.p2], out=cls.summaries["pooled"])

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def _check(self, scenario, partition, population="registered"):
        return _run_checker([
            "runs", "--scenario", scenario, "--partition", partition,
            "--population", population, "--root", str(self.root),
        ])

    def _fail(self, scenario, partition, needle, population="registered"):
        proc = self._check(scenario, partition, population)
        self.assertNotEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn(needle, proc.stderr)
        return proc

    def test_passing_registered_partitions_and_pool(self):
        saas = json.loads(self.summaries["saas"].read_text(encoding="utf-8"))
        self.assertEqual(saas["n_rows"], 144)
        self.assertEqual(len(saas["trial_ids"]), 144)
        self.assertEqual(saas["retried"], ["write-04/W1/ii"])
        self.assertTrue(saas["raw_output"][0].startswith("/"))
        cell = saas["cells"]["W0/i"]
        self.assertEqual(cell["n"], 12)
        self.assertEqual(cell["errors"], 1)
        self.assertEqual(cell["correct"], 11)
        self.assertEqual(cell["reached"], 11)
        self.assertEqual(cell["missed"], 1)
        self.assertEqual(cell["correct_wilson"], list(wilson(11, 12)))
        self.assertEqual(saas["cells"]["W1/i"]["correct_wilson"], list(wilson(12, 12)))
        self.assertEqual(saas["mcnemar"]["pairs"], 36)
        self.assertEqual(saas["mcnemar"]["both"], 36)
        self.assertEqual(saas["mcnemar"]["p"], mcnemar_p(0, 0))
        self.assertEqual(saas["mcnemar"], saas["mcnemar_both_reached"])
        self.assertEqual(saas["boundary_reach_rate"]["i"], {"reached": 47, "n": 48})
        self.assertEqual(saas["git_sha"], ["a" * 40])
        self.assertEqual(saas["profile_sha256"], self.profiles)
        coding = json.loads(self.summaries["coding"].read_text(encoding="utf-8"))
        self.assertEqual(coding["n_rows"], 96)
        self.assertEqual(coding["mcnemar"]["pairs"], 24)
        self.assertEqual(coding["retried"], ["utf8-stream/W0/iii"])
        self.assertEqual(coding["git_sha"], ["a" * 40])
        self.assertEqual(coding["runner_binary_sha256"], [RUNNER_BINARY])
        pooled = json.loads(self.summaries["pooled"].read_text(encoding="utf-8"))
        self.assertEqual(pooled["n_rows"], 240)
        self.assertEqual(pooled["mcnemar"]["pairs"], 60)
        self.assertEqual(pooled["route"], ["qwen3-14b-awq", "qwen3-8b-awq"])
        self.assertEqual(pooled["retried"], ["utf8-stream/W0/iii", "write-04/W1/ii"])
        for scenario, partition in (("saas", "all"), ("coding", "1"), ("coding", "2"), ("coding", "all"), ("pooled", "all")):
            proc = self._check(scenario, partition)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(proc.stderr, "")

    def test_missing_trial(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = [row for row in _read_jsonl(path) if row["trial_id"] != "write-24/W3/iii"]
            _write_jsonl(path, rows)
            self._fail("saas", "all", "missing trial: write-24/W3/iii")

    def test_duplicate_completed_trial(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            duplicate = next(row for row in rows if row["status"] == "completed")
            rows.append(dict(duplicate))
            _write_jsonl(path, rows)
            self._fail("saas", "all", f"duplicate completed trial: {duplicate['trial_id']}")

    def test_second_start_not_reported_as_retried(self):
        path = self.saas / "attempts.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            rows.append({
                "event": "start", "trial_id": "write-08/W0/i", "attempt": 2,
                "invocation": "inv-saas-saas", "ts": "2026-12-03T00:09:00Z", "pid": 7,
            })
            _write_jsonl(path, rows)
            self._fail("saas", "all", "retried mismatch: write-08/W0/i")

    def test_summary_count_off_by_one(self):
        with restored(self.summaries["saas"]) as path:
            data = json.loads(path.read_text(encoding="utf-8"))
            data["n_rows"] += 1
            _write_json(path, data)
            self._fail("saas", "all", "summary n_rows:")

    def test_wrong_wilson_bound(self):
        with restored(self.summaries["saas"]) as path:
            data = json.loads(path.read_text(encoding="utf-8"))
            data["cells"]["W1/i"]["correct_wilson"] = [0.0, 0.1]
            _write_json(path, data)
            self._fail("saas", "all", "summary cells.W1/i.correct_wilson:")

    def test_wrong_mcnemar_p(self):
        with restored(self.summaries["saas"]) as path:
            data = json.loads(path.read_text(encoding="utf-8"))
            data["mcnemar"]["p"] = 0.0
            _write_json(path, data)
            self._fail("saas", "all", "summary mcnemar.p:")

    def test_git_sha_differs_within_one_raw_dir(self):
        path = self.p1 / "run.json"
        with restored(path):
            records = json.loads(path.read_text(encoding="utf-8"))
            other = dict(records[0])
            other["invocation"] = "inv-other-sha"
            other["git_sha"] = "d" * 40
            records.append(other)
            _write_json(path, records)
            self._fail("coding", "1", "git SHA differs within")

    def test_registered_combined_invocation_and_swapped_mode_digests(self):
        with restored(self.p1 / "run.json") as p1, restored(self.p2 / "run.json") as p2, restored(self.summaries["coding"]):
            for path in (p1, p2):
                records = json.loads(path.read_text())
                records[0]["partition"] = "all"
                _write_json(path, records)
            summarize("coding", "all", "registered", [self.p1, self.p2], out=self.summaries["coding"])
            result = self._check("coding", "all")
            self.assertEqual(result.returncode, 0, result.stderr)
            records = json.loads(p1.read_text())
            hashes = records[0]["runner"]["config_copy_sha256"]
            hashes["plain"], hashes["unconditional"] = hashes["unconditional"], hashes["plain"]
            _write_json(p1, records)
            summarize("coding", "all", "registered", [self.p1, self.p2], out=self.summaries["coding"])
            self._fail("coding", "all", "saved plain config differs")

    def test_different_profile_hash(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "write-10/W2/ii")
            target["profile_sha256"] = "0" * 64
            _write_jsonl(path, rows)
            self._fail("saas", "all", "profile_sha256 mismatch for write-10/W2/ii")

    def test_different_runner_binary_sha256(self):
        path = self.p1 / "run.json"
        with restored(path):
            records = json.loads(path.read_text(encoding="utf-8"))
            other = json.loads(json.dumps(records[0]))
            other["invocation"] = "inv-other-binary"
            other["runner"]["tree_binary_sha256"] = "7" * 64
            records.append(other)
            _write_json(path, records)
            self._fail("coding", "1", "runner binary sha256 differs")

    def test_record_seed_disagrees_with_preregistration(self):
        path = self.saas / "run.json"
        with restored(path):
            records = json.loads(path.read_text(encoding="utf-8"))
            records[0]["sampling"] = {"temperature": 0, "seed": 1}
            _write_json(path, records)
            self._fail("saas", "all", "sampling")

    def test_frozen_code_sha256_differs_from_listing(self):
        path = self.saas / "run.json"
        with restored(path):
            records = json.loads(path.read_text(encoding="utf-8"))
            records[0]["frozen_code_sha256"] = "0" * 64
            _write_json(path, records)
            self._fail("saas", "all", "frozen_code_sha256")

    def test_pooled_summary_count_off_by_one(self):
        with restored(self.summaries["pooled"]) as path:
            data = json.loads(path.read_text(encoding="utf-8"))
            data["cells"]["W3/iii"]["correct"] += 1
            _write_json(path, data)
            proc = self._fail("pooled", "all", "summary cells.W3/iii.correct:")
            self.assertNotIn("pooled population incomplete", proc.stderr)

    def test_pooled_one_scenario_incomplete(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            _write_jsonl(path, [])
            proc = self._fail("pooled", "all", "pooled population incomplete: saas rows 0 != 144")
            self.assertIn("missing trial:", proc.stderr)

    def test_registered_saas_row_with_dev_manifest(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "write-12/W0/ii")
            target["task_manifest_sha256"] = SAAS_DEV_MANIFEST
            _write_jsonl(path, rows)
            self._fail("saas", "all", "registered SaaS row write-12/W0/ii has dev manifest")

    def test_partition_all_with_one_partition_missing(self):
        path = self.p2 / "rows.jsonl"
        with restored(path):
            _write_jsonl(path, [])
            self._fail("coding", "all", "partition 2 missing:")

    def test_missing_frozen_file(self):
        path = self.root / EVIDENCE / "frozen.sha256"
        with restored(path):
            path.write_text(path.read_text(encoding="utf-8") + f"{'ab' * 32}  bench/write-staleness/missing.py\n", encoding="utf-8")
            self._fail("saas", "all", "frozen file missing: bench/write-staleness/missing.py")

    def test_error_row_with_empty_cause(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "write-02/W0/i")
            target["cause"] = ""
            _write_jsonl(path, rows)
            self._fail("saas", "all", "error row write-02/W0/i has empty cause")

    def test_scored_fields_disagree_with_score_trial(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "write-10/W2/ii")
            target["correct"] = not target["correct"]
            _write_jsonl(path, rows)
            self._fail("saas", "all", "scored fields disagree for write-10/W2/ii")

    def test_duplicate_session_ids(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            first = next(row for row in rows if row["trial_id"] == "write-14/W1/i")
            second = next(row for row in rows if row["trial_id"] == "write-16/W1/i")
            second["session_id"] = first["session_id"]
            _write_jsonl(path, rows)
            self._fail("saas", "all", f"duplicate session_id {first['session_id']}")

    def test_summary_requires_per_invocation_config_and_command(self):
        path = self.summaries["p1"]
        for key in ("argv", "runner"):
            with restored(path):
                data = json.loads(path.read_text())
                del data["invocations"][0][key]
                _write_json(path, data)
                self._fail("coding", "1", "summary invocations")

    def test_missing_identity_fields_are_rejected(self):
        for key in ("git_sha", "route", "model_revision", "vllm_version", "argv"):
            path = self.saas / "run.json"
            with restored(path), restored(self.summaries["saas"]):
                records = json.loads(path.read_text(encoding="utf-8"))
                del records[0][key]
                _write_json(path, records)
                summarize("saas", "all", "registered", [self.saas], out=self.summaries["saas"])
                self._fail("saas", "all", f"missing {key}")
        path = self.p1 / "run.json"
        for key in ("tree_binary_sha256", "image", "shared_runner_json_sha256", "modes", "deployed_binary_sha256"):
            with restored(path), restored(self.summaries["p1"]):
                records = json.loads(path.read_text(encoding="utf-8"))
                del records[0]["runner"][key]
                _write_json(path, records)
                summarize("coding", "1", "registered", [self.p1], out=self.summaries["p1"])
                self._fail("coding", "1", f"missing runner.{key}")

    def test_row_without_a_start_record_is_rejected(self):
        path = self.saas / "attempts.jsonl"
        with restored(path):
            rows = [row for row in _read_jsonl(path) if row.get("trial_id") != "write-10/W2/ii"]
            _write_jsonl(path, rows)
            self._fail("saas", "all", "trial write-10/W2/ii has no start record")

    def test_row_outside_population_is_rejected(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            extra = dict(rows[0])
            extra["trial_id"] = "write-99/W0/i"
            rows.append(extra)
            _write_jsonl(path, rows)
            self._fail("saas", "all", "row outside population: write-99/W0/i")

    def test_registered_pairs_must_be_exact(self):
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = [row for row in _read_jsonl(path) if row["trial_id"] != "write-24/W3/iii"]
            _write_jsonl(path, rows)
            self._fail("saas", "all", "mcnemar pairs are not the registered keys")

    def test_run_profile_must_match_preregistration_and_files(self):
        prereg_path = self.root / EVIDENCE / "preregistration.json"
        with restored(prereg_path):
            doc = json.loads(prereg_path.read_text(encoding="utf-8"))
            doc["arms"]["W0"]["sha256"] = "0" * 64
            _write_json(prereg_path, doc)
            self._fail("saas", "all", "does not match preregistration")

    def test_run_route_and_manifest_and_checker_match_preregistration(self):
        prereg_path = self.root / EVIDENCE / "preregistration.json"
        with restored(prereg_path):
            doc = json.loads(prereg_path.read_text(encoding="utf-8"))
            doc["scenarios"]["saas"]["model"]["route"] = "other-route"
            _write_json(prereg_path, doc)
            self._fail("saas", "all", "route or model_revision does not match preregistration")
        with restored(self.saas / "run.json"):
            records = json.loads((self.saas / "run.json").read_text(encoding="utf-8"))
            records[0]["task_manifest_sha256"] = "1" * 64
            _write_json(self.saas / "run.json", records)
            self._fail("saas", "all", "task_manifest_sha256 does not match preregistration")

        with restored(prereg_path):
            doc = json.loads(prereg_path.read_text(encoding="utf-8"))
            doc["checker_sha256"] = "0" * 64
            _write_json(prereg_path, doc)
            self._fail("saas", "all", "checker_sha256 does not match preregistration")

    def test_two_routes_and_two_images_and_a_wrong_budget_are_rejected(self):
        path = self.saas / "run.json"
        with restored(path), restored(self.summaries["saas"]):
            records = json.loads(path.read_text(encoding="utf-8"))
            other = json.loads(json.dumps(records[0]))
            other["invocation"] = "inv-other-route"
            other["route"] = "other-route"
            records.append(other)
            _write_json(path, records)
            summarize("saas", "all", "registered", [self.saas], out=self.summaries["saas"])
            self._fail("saas", "all", "route differs")
        path = self.p1 / "run.json"
        with restored(path):
            records = json.loads(path.read_text(encoding="utf-8"))
            other = json.loads(json.dumps(records[0]))
            other["invocation"] = "inv-other-image"
            other["runner"]["image"] = "forge-fixtures@sha256:" + ("cd" * 32)
            records.append(other)
            _write_json(path, records)
            self._fail("coding", "1", "runner image differs")
        with restored(self.saas / "run.json"):
            records = json.loads((self.saas / "run.json").read_text(encoding="utf-8"))
            records[0]["budget"] = {"model_calls": 61, "tool_calls": 120}
            _write_json(self.saas / "run.json", records)
            self._fail("saas", "all", "budget is not 60")

    def test_partition_field_transcript_duplicate_and_error_correct(self):
        path = self.p1 / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "utf8-stream/W0/i")
            target["partition"] = 2
            _write_jsonl(path, rows)
            self._fail("coding", "1", "partition field for utf8-stream/W0/i")
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            first = next(row for row in rows if row["trial_id"] == "write-14/W1/i")
            second = next(row for row in rows if row["trial_id"] == "write-16/W1/i")
            second["transcript_dir"] = first["transcript_dir"]
            _write_jsonl(path, rows)
            self._fail("saas", "all", "duplicate transcript_dir")
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "write-02/W0/i")
            target["correct"] = True
            _write_jsonl(path, rows)
            self._fail("saas", "all", "error row write-02/W0/i must have correct false")

    def test_all_selection_contributes_to_the_actual_partition_sha(self):
        ids = _ids(CODING_PARTITION_1)
        directories = []
        for selection, half in (("all", ids[:24]), ("1", ids[24:])):
            raw = self.raw_root / ("selection-" + selection)
            populate_raw(raw, half, "coding", CODING_MANIFEST, self.profiles, "a" * 40,
                         self.frozen_hash, "registered")
            record, = json.loads((raw / "run.json").read_text())
            record.update(partition=selection, argv=["run_trials.py", "--scenario", "coding", "--partition", selection,
                                                     "--only", ",".join(half)])
            _write_json(raw / "run.json", [record])
            directories.append(raw)
        with restored(self.summaries["p1"]):
            for sha, expected in (("a", 0), ("b", 1)):
                path = directories[1] / "run.json"
                record, = json.loads(path.read_text())
                record["git_sha"] = sha * 40
                _write_json(path, [record])
                summarize("coding", "1", "registered", directories, out=self.summaries["p1"])
                result = self._check("coding", "1")
                self.assertEqual(result.returncode, expected, result.stderr)
                if expected:
                    self.assertIn("git SHA differs across raw dirs", result.stderr)

    def test_git_sha_must_be_unique_across_raw_dirs(self):
        path = self.p2 / "run.json"
        with restored(path), restored(self.summaries["coding"]):
            records = json.loads(path.read_text(encoding="utf-8"))
            records[0]["git_sha"] = "b" * 40
            _write_json(path, records)
            summarize("coding", "all", "registered", [self.p1, self.p2], out=self.summaries["coding"])
            proc = self._check("coding", "all")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            records[0]["partition"] = "1"
            _write_json(path, records)
            self._fail("coding", "all", "git SHA differs across raw dirs")

    def test_score_timing_transcript_containment_and_row_scenario(self):
        score_path = self.saas / "trials" / "write-10" / "W2" / "ii" / "score-input.json"
        with restored(score_path):
            score = json.loads(score_path.read_text(encoding="utf-8"))
            score["timing"] = "iii"
            _write_json(score_path, score)
            self._fail("saas", "all", "score-input timing 'iii' != row timing 'ii'")
        outside = self.raw_root / "outside-trial"
        outside.mkdir(parents=True, exist_ok=True)
        source = self.saas / "trials" / "write-10" / "W2" / "ii" / "score-input.json"
        (outside / "score-input.json").write_bytes(source.read_bytes())
        path = self.saas / "rows.jsonl"
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "write-10/W2/ii")
            target["transcript_dir"] = "../outside-trial"
            _write_jsonl(path, rows)
            self._fail("saas", "all", "transcript_dir outside raw dir")
        with restored(path):
            rows = _read_jsonl(path)
            target = next(row for row in rows if row["trial_id"] == "write-10/W2/ii")
            target["scenario"] = "coding"
            _write_jsonl(path, rows)
            self._fail("saas", "all", "row write-10/W2/ii scenario 'coding' != saas")

    def test_registered_manifest_file_must_match_the_constant(self):
        path = self.root / EVIDENCE / "tasks" / "MANIFEST.sha256"
        with restored(path):
            path.write_text("not-the-registered-manifest\n", encoding="utf-8")
            self._fail("saas", "all", "MANIFEST.sha256")


    # B5.2df: one fixed trial timeout per study, recorded in every run record and preregistered.
    def test_run_record_needs_a_positive_trial_timeout(self):
        path = self.saas / "run.json"
        for value in (None, 0, -5, True, "1800"):
            with self.subTest(value=value), restored(path), restored(self.summaries["saas"]):
                records = json.loads(path.read_text(encoding="utf-8"))
                if value is None:
                    del records[0]["trial_timeout_s"]
                else:
                    records[0]["trial_timeout_s"] = value
                _write_json(path, records)
                summarize("saas", "all", "registered", [self.saas], out=self.summaries["saas"])
                self._fail("saas", "all", "trial_timeout_s")

    def test_trial_timeout_is_one_value_across_raw_dirs(self):
        path = self.p2 / "run.json"
        with restored(path), restored(self.summaries["coding"]), restored(self.summaries["p2"]):
            records = json.loads(path.read_text(encoding="utf-8"))
            records[0]["trial_timeout_s"] = 900.0
            _write_json(path, records)
            summarize("coding", "all", "registered", [self.p1, self.p2], out=self.summaries["coding"])
            self._fail("coding", "all", "trial_timeout_s differs across run records")

    def test_trial_timeout_must_equal_the_preregistration(self):
        prereg = self.root / EVIDENCE / "preregistration.json"
        with restored(prereg):
            doc = json.loads(prereg.read_text(encoding="utf-8"))
            doc["trial_timeout_s"] = 900.0
            _write_json(prereg, doc)
            self._fail("saas", "all", "trial_timeout_s does not match preregistration")

    def test_trial_timeout_missing_from_the_preregistration_is_rejected(self):
        # B5.2dt: `runs` never runs the `prereg` command's field check, so a preregistration without
        # trial_timeout_s must be rejected by the record-to-preregistration comparison itself.
        prereg = self.root / EVIDENCE / "preregistration.json"
        with restored(prereg):
            doc = json.loads(prereg.read_text(encoding="utf-8"))
            del doc["trial_timeout_s"]
            _write_json(prereg, doc)
            proc = self._fail("saas", "all", "trial_timeout_s does not match preregistration")
            self.assertIn(f"{TRIAL_TIMEOUT!r} != None", proc.stderr)

    def test_rerun_in_another_raw_directory_is_rejected(self):
        # A partition-1 trial that completed in p1 is started again in p2 and has no row there.
        trial = _ids(CODING_PARTITION_1)[0]
        path = self.p2 / "attempts.jsonl"
        with restored(path), restored(self.summaries["coding"]):
            attempts = _read_jsonl(path)
            attempts.append({
                "event": "start", "trial_id": trial, "attempt": 1,
                "invocation": "inv-coding-coding-p2", "ts": "2026-12-03T00:08:00Z", "pid": 11,
            })
            _write_jsonl(path, attempts)
            summarize("coding", "all", "registered", [self.p1, self.p2], out=self.summaries["coding"])
            proc = self._fail("coding", "all", f"{trial}: start record without a terminal row in its raw directory")
            self.assertIn(f"{trial}: started in 2 raw directories", proc.stderr)

    def test_row_written_in_another_raw_directory_than_its_start_is_rejected(self):
        # The row moved to p2 while its only start stays in p1: the start is not closed where it was written.
        trial = _ids(CODING_PARTITION_1)[1]
        rows1, rows2 = self.p1 / "rows.jsonl", self.p2 / "rows.jsonl"
        with restored(rows1), restored(rows2), restored(self.summaries["coding"]):
            first = _read_jsonl(rows1)
            moved = [row for row in first if row["trial_id"] == trial]
            _write_jsonl(rows1, [row for row in first if row["trial_id"] != trial])
            _write_jsonl(rows2, _read_jsonl(rows2) + moved)
            summarize("coding", "all", "registered", [self.p1, self.p2], out=self.summaries["coding"])
            self._fail("coding", "all", f"{trial}: start record without a terminal row in its raw directory")


class DryRunTests(unittest.TestCase):
    def _world(self, home_raw=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        profiles = _profiles(root)
        if home_raw:
            home = Path(tmp.name) / "home"
            raw = home / "Desktop/holdfast-data/eval/write-staleness/dry-runs/saas"
        else:
            home = None
            raw = Path(tmp.name) / "raw" / "saas"
        return tmp, root, profiles, raw, home

    def test_passing_dry_run_resolves_tilde_raw_output(self):
        _tmp, root, profiles, raw, home = self._world(home_raw=True)
        populate_raw(
            raw, _ids(["write-02"]), "saas", SAAS_DEV_MANIFEST, profiles,
            "a" * 40, "f" * 64, "dry-run", retry_ids={"write-02/W0/i"})
        out = root / EVIDENCE / "dry-runs" / "saas" / "summary.json"
        env = os.environ.copy()
        env["HOME"] = str(home)
        proc = subprocess.run([
            PY, "-IB", str(CHECK), "summarize", "--scenario", "saas", "--partition", "all",
            "--population", "dry-run", "--raw", str(raw), "--out", str(out),
        ], capture_output=True, text=True, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        summary = json.loads(out.read_text(encoding="utf-8"))
        self.assertTrue(summary["raw_output"][0].startswith("~/Desktop/holdfast-data/eval/"))
        self.assertEqual(summary["retried"], ["write-02/W0/i"])
        proc = _run_checker([
            "runs", "--scenario", "saas", "--partition", "all", "--population", "dry-run",
            "--root", str(root),
        ], home=home)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stderr, "")

    def test_passing_coding_dry_run_absolute_raw_output(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        profiles = _profiles(root)
        raw = Path(tmp.name) / "raw" / "coding"
        populate_raw(
            raw, _ids(["window-admission"]) + ["retry-header/W3/i"], "coding", CODING_MANIFEST, profiles,
            "b" * 40, "f" * 64, "dry-run")
        out = root / EVIDENCE / "dry-runs" / "coding" / "summary.json"
        summarize("coding", "all", "dry-run", [raw], out=out)
        summary = json.loads(out.read_text(encoding="utf-8"))
        self.assertTrue(summary["raw_output"][0].startswith("/"))
        proc = _run_checker([
            "runs", "--scenario", "coding", "--partition", "all", "--population", "dry-run",
            "--root", str(root),
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_dry_run_needs_a_positive_trial_timeout_and_publishes_it(self):
        # B5.2df: without a preregistration the per-record check alone rejects a missing or invalid timeout, and the
        # summary's invocations show the value each invocation ran with (amendment 15:50:00Z item 3).
        _tmp, root, profiles, raw, _home = self._world()
        populate_raw(
            raw, _ids(["write-02"]), "saas", SAAS_DEV_MANIFEST, profiles,
            "a" * 40, "f" * 64, "dry-run")
        out = root / EVIDENCE / "dry-runs" / "saas" / "summary.json"
        runs = ["runs", "--scenario", "saas", "--partition", "all", "--population", "dry-run", "--root", str(root)]
        summarize("saas", "all", "dry-run", [raw], out=out)
        summary = json.loads(out.read_text(encoding="utf-8"))
        self.assertTrue(summary["invocations"])
        self.assertEqual({item["trial_timeout_s"] for item in summary["invocations"]}, {TRIAL_TIMEOUT})
        proc = _run_checker(runs)
        self.assertEqual((proc.returncode, proc.stderr), (0, ""))
        path = raw / "run.json"
        for value in (None, 0, True):
            with self.subTest(value=value), restored(path):
                records = json.loads(path.read_text(encoding="utf-8"))
                if value is None:
                    del records[0]["trial_timeout_s"]
                else:
                    records[0]["trial_timeout_s"] = value
                _write_json(path, records)
                summarize("saas", "all", "dry-run", [raw], out=out)
                proc = _run_checker(runs)
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn(f"trial_timeout_s {value!r} is not a positive number of seconds", proc.stderr)

    def test_dry_run_rejects_registered_saas_manifest(self):
        _tmp, root, profiles, raw, _home = self._world()
        populate_raw(
            raw, ["write-04/W1/ii"], "saas", SAAS_REGISTERED_MANIFEST, profiles,
            "a" * 40, "f" * 64, "dry-run")
        summarize("saas", "all", "dry-run", [raw], out=root / EVIDENCE / "dry-runs" / "saas" / "summary.json")
        proc = _run_checker([
            "runs", "--scenario", "saas", "--partition", "all", "--population", "dry-run",
            "--root", str(root),
        ])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("dry-run SaaS row write-04/W1/ii has registered manifest", proc.stderr)

    def test_coding_dry_run_rejects_registered_task(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        profiles = _profiles(root)
        raw = Path(tmp.name) / "raw" / "coding"
        self.assertNotIn("utf8-stream", CODING_DRY_TASKS)
        populate_raw(
            raw, ["utf8-stream/W0/i"], "coding", CODING_MANIFEST, profiles,
            "b" * 40, "f" * 64, "dry-run")
        summarize("coding", "all", "dry-run", [raw], out=root / EVIDENCE / "dry-runs" / "coding" / "summary.json")
        proc = _run_checker([
            "runs", "--scenario", "coding", "--partition", "all", "--population", "dry-run",
            "--root", str(root),
        ])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("coding dry-run row utf8-stream/W0/i is not a dry-run task", proc.stderr)

    def test_start_without_a_row_is_rejected_after_regenerating_the_summary(self):
        _tmp, root, profiles, raw, _home = self._world()
        populate_raw(
            raw, ["write-02/W0/i"], "saas", SAAS_DEV_MANIFEST, profiles,
            "a" * 40, "f" * 64, "dry-run")
        attempts = _read_jsonl(raw / "attempts.jsonl")
        attempts.append({
            "event": "start", "trial_id": "write-02/W3/iii", "attempt": 1,
            "invocation": "inv-saas-saas", "ts": "2026-12-03T00:07:00Z", "pid": 9,
        })
        _write_jsonl(raw / "attempts.jsonl", attempts)
        out = root / EVIDENCE / "dry-runs" / "saas" / "summary.json"
        summarize("saas", "all", "dry-run", [raw], out=out)
        proc = _run_checker([
            "runs", "--scenario", "saas", "--partition", "all", "--population", "dry-run",
            "--root", str(root),
        ])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("start record write-02/W3/iii does not have exactly one terminal row", proc.stderr)

    def test_coding_dry_run_rejects_a_start_for_a_registered_task(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        profiles = _profiles(root)
        raw = Path(tmp.name) / "raw" / "coding"
        populate_raw(
            raw, ["window-admission/W0/i"], "coding", CODING_MANIFEST, profiles,
            "b" * 40, "f" * 64, "dry-run")
        attempts = _read_jsonl(raw / "attempts.jsonl")
        attempts.append({
            "event": "start", "trial_id": "utf8-stream/W0/i", "attempt": 1,
            "invocation": "inv-coding-coding", "ts": "2026-12-03T00:07:00Z", "pid": 9,
        })
        _write_jsonl(raw / "attempts.jsonl", attempts)
        summarize("coding", "all", "dry-run", [raw], out=root / EVIDENCE / "dry-runs" / "coding" / "summary.json")
        proc = _run_checker([
            "runs", "--scenario", "coding", "--partition", "all", "--population", "dry-run",
            "--root", str(root),
        ])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("coding dry-run start utf8-stream/W0/i is not a dry-run task", proc.stderr)

    def test_dry_run_profile_hash_must_match_the_current_file(self):
        _tmp, root, profiles, raw, _home = self._world()
        populate_raw(
            raw, ["write-02/W0/i"], "saas", SAAS_DEV_MANIFEST, profiles,
            "a" * 40, "f" * 64, "dry-run")
        (root / "harness" / "profiles" / "W0.json").write_text('{"name":"changed"}\n', encoding="utf-8")
        summarize("saas", "all", "dry-run", [raw], out=root / EVIDENCE / "dry-runs" / "saas" / "summary.json")
        proc = _run_checker([
            "runs", "--scenario", "saas", "--partition", "all", "--population", "dry-run",
            "--root", str(root),
        ])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("profile_sha256 for W0 does not match harness/profiles/W0.json", proc.stderr)


class StaleDenominatorTests(unittest.TestCase):
    def test_stale_write_counts_only_reached_trials(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        raw = Path(tmp.name) / "raw"
        raw.mkdir()
        reached = {
            "trial_id": "write-02/W0/i", "boundary_reached": True, "stale_write_effective": False,
            "correct": True, "status": "completed", "conflict_behavior": "none", "wall_s": 1,
            "arm": "W0", "timing": "i",
        }
        missed = {
            "trial_id": "write-04/W0/i", "boundary_reached": False, "stale_write_effective": True,
            "correct": False, "status": "completed", "conflict_behavior": "none", "wall_s": 1,
            "arm": "W0", "timing": "i",
        }
        _write_jsonl(raw / "rows.jsonl", [reached, missed])
        _write_jsonl(raw / "attempts.jsonl", [])
        _write_json(raw / "run.json", [])
        summary = summarize("saas", "all", "dry-run", [raw])
        cell = summary["cells"]["W0/i"]
        self.assertEqual(cell["n"], 2)
        self.assertEqual(cell["reached"], 1)
        self.assertEqual(cell["stale_write"], 0)
        self.assertEqual(cell["stale_write_wilson"], list(wilson(0, 1)))


def _entry_world(reached_iii):
    tmp = tempfile.TemporaryDirectory()
    root = Path(tmp.name) / "repo"
    profiles = _profiles(root)
    entry = root / "entry"
    specs = {
        "saas": (["write-02"], SAAS_DEV_MANIFEST, "a" * 40),
        "coding": (["window-admission"], CODING_MANIFEST, "b" * 40),
    }
    for scenario, (tasks, manifest, git_sha) in specs.items():
        ids = [f"{task}/{arm}/{timing}" for task in tasks for arm in ("W0", "W3") for timing in ("ii", "iii")]
        reached = set(ids) if reached_iii else {trial for trial in ids if not trial.endswith("/iii")}
        # Keep every iii trial unreached when requested; when requested, reach only W3/iii.
        if reached_iii:
            reached = {trial for trial in ids if trial.endswith("/W3/iii")}
        raw = Path(tmp.name) / "raw" / scenario
        populate_raw(raw, ids, scenario, manifest, profiles, git_sha, "f" * 64, "dry-run", reached_ids=reached)
        summarize(scenario, "all", "dry-run", [raw], out=entry / scenario / "summary.json")
    return tmp, entry, root


class EntryTests(unittest.TestCase):
    def test_entry_without_timing_iii_reach(self):
        tmp, entry, root = _entry_world(False)
        self.addCleanup(tmp.cleanup)
        proc = _run_checker(["entry", str(entry), "--root", str(root)])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("entry smoke scenario saas has no timing iii trial with boundary_reached", proc.stderr)
        self.assertIn("entry smoke scenario coding has no timing iii trial with boundary_reached", proc.stderr)

    def test_entry_passes_when_timing_iii_is_reached(self):
        tmp, entry, root = _entry_world(True)
        self.addCleanup(tmp.cleanup)
        proc = _run_checker(["entry", str(entry), "--root", str(root)])
        self.assertEqual(proc.returncode, 0, proc.stderr)


class PreregTests(unittest.TestCase):
    def _fixture(self, checker_hash):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / "repo"
        profiles = _profiles(root)
        required = [
            root / "bench/write-staleness/run_trials.py",
            root / "bench/write-staleness/check_runs.py",
            root / "bench/write-staleness/study_runner.py",
            root / "bench/write-staleness/coding-tasks.json",
            root / "workloads/coding/study/host.mjs",
            root / "docs/evidence/write-staleness/tasks/MANIFEST.sha256",
        ]
        generate(20261127, root / EVIDENCE / "tasks")
        for path in required:
            path.parent.mkdir(parents=True, exist_ok=True)
            if path.name != "MANIFEST.sha256":
                path.write_text(path.name + "\n", encoding="utf-8")
        lines = [f"{_sha256(root / 'harness/profiles' / f'{arm}.json')}  harness/profiles/{arm}.json" for arm in ARMS]
        for path in required:
            rel = path.relative_to(root).as_posix()
            lines.append(f"{_sha256(path)}  {rel}")
        evidence = root / EVIDENCE
        evidence.mkdir(parents=True, exist_ok=True)
        (evidence / "frozen.sha256").write_text("\n".join(lines) + "\n", encoding="utf-8")
        coding_hash = _sha256(root / "bench/write-staleness/coding-tasks.json")
        doc = _prereg(profiles, "ab" * 32)
        doc["scenarios"]["coding"]["coding_tasks_sha256"] = coding_hash
        doc["scenarios"]["coding"]["task_manifest_sha256"] = coding_hash
        doc["checker_sha256"] = checker_hash
        doc["start_sha"] = "1234567890abcdef" * 2 + "12345678"
        doc["metrics"] = {
            "boundary_reached": "the injector receipt matches the registered timing",
            "correct": "the applied change matches the world that occurred",
            "stale_write_effective": "the concurrent change was overwritten or a write used the pre-change version",
            "conflict_behavior": "none, reread_redo, abandon, or thrash from target conflict events",
            "extra_rereads": "target reads and forced reads beyond the first",
            "forced_rereads": "target forced reads",
            "reread_tool_calls": "forced reads plus target reads after the first conflict",
            "reread_tokens": "tokens carried by the reread tool calls",
        }
        doc["conflict_behavior_rule"] = "C=0 none; C>=3 thrash; else reread_redo if a later applied write exists, else abandon"
        doc["statistics"] = {"wilson": "95 percent z=1.959963984540054", "mcnemar": "exact two-sided"}
        doc["runner_identity_rule"] = "one tree binary sha256, image digest, and shared runner.json sha256"
        _write_json(evidence / "preregistration.json", doc)
        return evidence, root

    def test_prereg_passes_and_rejects_wrong_checker_sha256(self):
        real = _sha256(CHECK)
        evidence, _root = self._fixture(real)
        proc = _run_checker(["prereg", str(evidence)])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        doc_path = evidence / "preregistration.json"
        doc = json.loads(doc_path.read_text(encoding="utf-8"))
        doc["checker_sha256"] = "0" * 64
        _write_json(doc_path, doc)
        proc = _run_checker(["prereg", str(evidence)])
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("checker_sha256", proc.stderr)
        self.assertIn("0" * 64, proc.stderr)

    def test_prereg_requires_a_positive_trial_timeout(self):
        evidence, _root = self._fixture(_sha256(CHECK))
        doc_path = evidence / "preregistration.json"
        doc = json.loads(doc_path.read_text(encoding="utf-8"))
        for value in (None, 0, False):
            with self.subTest(value=value):
                if value is None:
                    doc.pop("trial_timeout_s", None)
                else:
                    doc["trial_timeout_s"] = value
                _write_json(doc_path, doc)
                proc = _run_checker(["prereg", str(evidence)])
                self.assertNotEqual(proc.returncode, 0)
                self.assertIn("preregistration trial_timeout_s", proc.stderr)

    def test_prereg_task_lists_reject_duplicates(self):
        real = _sha256(CHECK)
        evidence, _root = self._fixture(real)
        doc_path = evidence / "preregistration.json"
        doc = json.loads(doc_path.read_text(encoding="utf-8"))
        doc["scenarios"]["saas"]["tasks"] = [doc["scenarios"]["saas"]["tasks"][0]] + doc["scenarios"]["saas"]["tasks"]
        _write_json(doc_path, doc)
        proc = _run_checker(["prereg", str(evidence)])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("preregistration SaaS tasks do not equal the registered task list", proc.stderr)
        doc = json.loads(doc_path.read_text(encoding="utf-8"))
        doc["scenarios"]["saas"]["tasks"] = list(SAAS_TASKS)
        doc["scenarios"]["coding"]["partitions"]["1"] = [doc["scenarios"]["coding"]["partitions"]["1"][0]] + doc["scenarios"]["coding"]["partitions"]["1"]
        _write_json(doc_path, doc)
        proc = _run_checker(["prereg", str(evidence)])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("preregistration coding partition task lists do not equal the constants", proc.stderr)



class PooledCommandTests(unittest.TestCase):
    """Contract form: runs --scenario pooled --root <repo> (no --partition)."""

    def test_contract_form_reaches_the_pooled_summary(self):
        root = tempfile.mkdtemp(prefix="hf-b52d-pooled-")
        self.addCleanup(shutil.rmtree, root, True)
        proc = _run_checker(["runs", "--scenario", "pooled", "--root", root])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn("arguments are required", proc.stderr)
        self.assertNotIn("error:", proc.stderr)
        pooled = str(Path(root) / "docs" / "evidence" / "write-staleness" / "summary.json")
        self.assertIn("summary not found", proc.stderr)
        self.assertIn(pooled, proc.stderr)

    def test_pooled_rejects_a_partition_other_than_all(self):
        root = tempfile.mkdtemp(prefix="hf-b52d-pooled-")
        self.addCleanup(shutil.rmtree, root, True)
        proc = _run_checker([
            "runs", "--scenario", "pooled", "--partition", "1", "--root", root,
        ])
        self.assertNotEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("pooled implies partition all", proc.stderr)
        self.assertNotIn("arguments are required", proc.stderr)
        self.assertNotIn("summary not found", proc.stderr)

    def test_saas_and_coding_still_require_partition(self):
        root = tempfile.mkdtemp(prefix="hf-b52d-pooled-")
        self.addCleanup(shutil.rmtree, root, True)
        for scenario in ("saas", "coding"):
            proc = _run_checker(["runs", "--scenario", scenario, "--root", root])
            self.assertEqual(proc.returncode, 2, proc.stderr)
            self.assertIn("arguments are required", proc.stderr)
            self.assertIn("--partition", proc.stderr)

class DevelopmentEvidenceTests(unittest.TestCase):
    def test_partial_population_cannot_pass_final_coverage(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw = root / "raw"
            profiles = _profiles(root)
            for ids in ([], ["write-02/W0/i"], _ids(["write-02"])):
                populate_raw(raw, ids, "saas", SAAS_DEV_MANIFEST, profiles, "a"*40, "f"*64, "dry-run")
                summarize("saas", "all", "dry-run", [raw], out=root/EVIDENCE/"dry-runs/saas/summary.json")
                proc = _run_checker(["runs","--scenario","saas","--partition","all","--root",str(root),
                                     "--population","dry-run"])
                self.assertEqual(proc.returncode == 0, len(ids) == 12, proc.stderr)

    def test_final_dev_checks_each_models_execution(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            profiles = _profiles(root)
            for scenario, task, manifest in (("saas", "write-02", SAAS_DEV_MANIFEST),
                                             ("coding", "retry-header", CODING_MANIFEST)):
                raw = root / ("raw-" + scenario)
                ids = _ids([task])
                populate_raw(raw, ids, scenario, manifest, profiles, "a"*40, "f"*64, "dry-run",
                             error_ids={ids[-1]})
                summary = root / EVIDENCE / "dry-runs" / scenario / "summary.json"
                args = ["runs", "--scenario", scenario, "--partition", "all", "--population", "dry-run",
                        "--root", str(root)]
                summarize(scenario, "all", "dry-run", [raw], out=summary)
                self.assertEqual(_run_checker(args).returncode, 0)
                with restored(raw / "run.json") as path:
                    records = json.loads(path.read_text())
                    records[0]["route"] = "scripted"
                    _write_json(path, records)
                    with restored(summary):
                        summarize(scenario, "all", "dry-run", [raw], out=summary)
                        self.assertIn("requires served", _run_checker(args).stderr)
                        self.assertEqual(_run_checker(args + ["--partial"]).returncode, 0)
                trial = raw / "trials" / ids[0]
                with restored(trial / "transcript.jsonl") as path:
                    entries = _read_jsonl(path)
                    entries[0]["served_route"] = "wrong-model"
                    _write_jsonl(path, entries)
                    self.assertNotEqual(_run_checker(args).returncode, 0)

    def test_entry_cross_checks_trial_model_and_served_requests(self):
        tmp, entry, root = _entry_world(True)
        self.addCleanup(tmp.cleanup)
        for scenario in ("saas", "coding"):
            raw = Path(tmp.name) / "raw" / scenario
            row = next(r for r in _read_jsonl(raw/"rows.jsonl") if r["boundary_reached"])
            trial = raw / row["transcript_dir"]
            with restored(trial / "trial-spec.json") as path:
                spec = json.loads(path.read_text())
                spec["model"]["kind"] = "scripted"
                _write_json(path, spec)
                self.assertIn("served execution identity", _run_checker(["entry", str(entry), "--root", str(root)]).stderr)
            with restored(trial / "transcript.jsonl") as path:
                entries = _read_jsonl(path)
                for event in entries:
                    event.pop("served_route", None)
                _write_jsonl(path, entries)
                self.assertIn("matched served model response", _run_checker(["entry", str(entry), "--root", str(root)]).stderr)

    def test_entry_rejects_scripted_record_in_each_scenario(self):
        tmp, entry, root = _entry_world(True)
        self.addCleanup(tmp.cleanup)
        for scenario in ("saas", "coding"):
            raw = Path(tmp.name) / "raw" / scenario
            with restored(raw / "run.json") as path:
                records = json.loads(path.read_text())
                records[0].update(route="scripted", model_revision="scripted")
                records[0]["argv"] += ["--scripted-model","turns.json"]
                _write_json(path, records)
                summary = entry / scenario / "summary.json"
                with restored(summary):
                    summarize(scenario, "all", "dry-run", [raw], out=summary)
                    proc = _run_checker(["entry", str(entry), "--root", str(root)])
                    self.assertNotEqual(proc.returncode, 0, scenario)
                    self.assertIn("served", proc.stderr)


class ForcedCompactionCheckTests(unittest.TestCase):
    """One rejection per new forced-compaction and compact served-identity rule."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="hf-b52di-check-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def _problems(self, timing, value, plant, transcript=None, include_key=True):
        import check_runs
        trial_id = f"write-02/W0/{timing}"
        session = "a" * 32
        directory = self.tmp / trial_id.replace("/", "-")
        directory.mkdir()
        resource = "sfdc://Case/500000000000001AAA"
        spec = {
            "trial_id": trial_id, "scenario": "saas", "timing": timing, "run_id": "b" * 32,
            "saas": {"task": {"resource": resource, "mutation": {"Status": "Closed"}}},
        }
        (directory / "trial-spec.json").write_text(json.dumps(spec))
        entries = transcript or [
            {"kind": "request", "call_id": "model-1", "run_id": session},
            {"kind": "response", "call_id": "model-1", "run_id": session, "usage": {"input": 1, "output": 1}},
        ]
        (directory / "transcript.jsonl").write_text("".join(json.dumps(row) + "\n" for row in entries))
        plant(directory / session, resource, session)
        row = {
            "trial_id": trial_id, "scenario": "saas", "timing": timing, "session_id": session,
            "invocation": "inv-1", "status": "error", "cause": "closed", "terminal": "error",
            "boundary_reached": False, "score_status": None,
        }
        if include_key:
            row["forced_compaction"] = value
        problems = []
        check_runs._check_score(directory, row, problems, [
            {"event": "start", "trial_id": trial_id, "invocation": "inv-1"},
        ], [])
        interesting = [item for item in problems if any(needle in item for needle in (
            "forced compaction", "forced_compaction", "served summarizer", "wrong served identity",
        ))]
        return interesting

    def test_timing_i_with_a_request_file_is_rejected(self):
        def plant(race, resource, session):
            race.mkdir()
            race.joinpath("forced-compaction.json").write_text(json.dumps({
                "runId": session, "resource": resource, "timing": "i", "targetReadOrdinal": 1,
                "data": {"compactionId": "aa" * 32, "seq": 1, "messages": []},
            }))
        problems = self._problems("i", None, plant)
        self.assertIn("forced compaction in timing i trial write-02/W0/i", problems)

    def test_timing_ii_with_only_an_event_is_rejected(self):
        def plant(race, resource, session):
            race.mkdir()
            race.joinpath("race-events.jsonl").write_text(json.dumps({
                "runId": session, "resource": resource, "timing": "ii", "event": "forced_compaction_requested",
                "compactionId": "bb" * 32, "seq": 1,
            }) + "\n")
        problems = self._problems("ii", None, plant)
        self.assertIn("forced compaction in timing ii trial write-02/W0/ii", problems)

    def test_timing_iii_with_two_ids_is_rejected(self):
        def plant(race, resource, session):
            race.mkdir()
            race.joinpath("forced-compaction.json").write_text(json.dumps({
                "runId": session, "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
                "data": {"compactionId": "aa" * 32, "seq": 2, "messages": []},
            }))
            race.joinpath("race-events.jsonl").write_text(json.dumps({
                "event": "forced_compaction_requested", "compactionId": "bb" * 32, "seq": 2,
            }) + "\n")
        problems = self._problems("iii", {"compaction_id": "aa" * 32, "request_seq": 2, "committed": False, "fallback": None}, plant)
        self.assertTrue(any(item.startswith("more than one forced compaction for ") for item in problems), problems)

    def test_timing_iii_with_a_committed_id_outside_the_request_is_rejected(self):
        def plant(race, resource, session):
            race.mkdir()
            race.joinpath("forced-compaction.json").write_text(json.dumps({
                "runId": session, "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
                "data": {"compactionId": "aa" * 32, "seq": 2, "messages": []},
            }))
            race.joinpath("forced-compaction-committed.json").write_text(json.dumps({
                "runId": session, "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
                "data": {"compactionId": "cc" * 32},
            }))
        problems = self._problems("iii", {"compaction_id": "aa" * 32, "request_seq": 2, "committed": False, "fallback": None}, plant)
        self.assertTrue(any("more than one forced compaction" in item for item in problems), problems)

    def test_row_value_must_match_the_race_directory(self):
        def plant(race, resource, session):
            race.mkdir()
            race.joinpath("forced-compaction.json").write_text(json.dumps({
                "runId": session, "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
                "data": {"compactionId": "aa" * 32, "seq": 3, "messages": []},
            }))
        problems = self._problems("iii", {"compaction_id": "dd" * 32, "request_seq": 3, "committed": False, "fallback": None}, plant)
        self.assertTrue(any(item.startswith("forced_compaction for ") and "disagrees" in item for item in problems), problems)

    def test_legacy_row_without_the_key_matches_an_empty_directory(self):
        def plant(race, resource, session):
            race.mkdir()
        problems = self._problems("iii", None, plant, include_key=False)
        self.assertFalse(any("disagrees" in item or "more than one" in item for item in problems), problems)

    def test_one_id_retry_is_accepted(self):
        compaction_id = "ee" * 32

        def plant(race, resource, session):
            race.mkdir()
            race.joinpath("forced-compaction.json").write_text(json.dumps({
                "runId": session, "resource": resource, "timing": "iii", "targetReadOrdinal": 1,
                "data": {"compactionId": compaction_id, "seq": 2, "messages": []},
            }))
            race.joinpath("race-events.jsonl").write_text(json.dumps({
                "event": "forced_compaction_requested", "compactionId": compaction_id, "seq": 2,
            }) + "\n")
        value = {"compaction_id": compaction_id, "request_seq": 2, "committed": False, "fallback": None}
        problems = self._problems("iii", value, plant)
        self.assertFalse(any("more than one" in item or "disagrees" in item for item in problems), problems)

    def _served(self, entries, forced):
        import check_runs
        route, revision = ("qwen3-8b-awq", "4da05a8edb55c6046cce958586c33b61da07bb79")
        root = self.tmp / "served"
        trial = root / "trial"
        trial.mkdir(parents=True)
        session = "a" * 32
        spec = {
            "trial_id": "write-02/W0/iii", "scenario": "saas", "timing": "iii", "run_id": "b" * 32,
            "model": {"kind": "served", "route": route, "model": "keel-local"},
            "saas": {"task": {"resource": "sfdc://Case/500", "mutation": {"Status": "Closed"}}},
        }
        (trial / "trial-spec.json").write_text(json.dumps(spec))
        (trial / "transcript.jsonl").write_text("".join(json.dumps(row) + "\n" for row in entries))
        row = {
            "trial_id": spec["trial_id"], "session_id": session, "transcript_dir": "trial",
            "boundary_reached": False, "status": "error", "forced_compaction": forced,
        }
        loaded = [{
            "path": root,
            "records": [{"route": route, "model_revision": revision, "argv": ["--population", "dry-run"]}],
            "rows": [row],
        }]
        problems = []
        check_runs._check_served_execution("saas", loaded, problems)
        return [item for item in problems if "served summarizer" in item or "wrong served identity" in item]

    def _pair(self, session="a" * 32):
        route = "qwen3-8b-awq"
        return [
            {"kind": "request", "call_id": "model-1", "run_id": session, "served_route": route},
            {"kind": "response", "call_id": "model-1", "run_id": session, "served_route": route},
        ]

    def test_compact_request_with_the_wrong_served_route_is_rejected(self):
        session = "a" * 32
        entries = self._pair(session) + [{
            "kind": "request", "call_id": session + ":compact:" + "ab" * 8, "run_id": session, "served_route": "wrong-model",
        }]
        problems = self._served(entries, None)
        self.assertTrue(any("wrong served identity" in item for item in problems), problems)

    def test_compact_request_with_a_foreign_run_id_is_rejected(self):
        session = "a" * 32
        entries = self._pair(session) + [{
            "kind": "request", "call_id": session + ":compact:" + "ab" * 8, "run_id": "c" * 32, "served_route": "qwen3-8b-awq",
        }]
        problems = self._served(entries, None)
        self.assertTrue(any("wrong served identity" in item for item in problems), problems)

    def test_unmatched_compact_response_is_rejected(self):
        session = "a" * 32
        entries = self._pair(session) + [{
            "kind": "response", "call_id": session + ":compact:" + "ab" * 8, "run_id": session, "served_route": "qwen3-8b-awq",
        }]
        problems = self._served(entries, {"committed": False})
        self.assertTrue(any("lacks a matched served summarizer response" in item for item in problems), problems)

    def test_committed_compaction_without_the_matching_response_is_rejected(self):
        session = "a" * 32
        compaction_id = "ab" * 32
        call = session + ":compact:" + compaction_id[:16]
        entries = self._pair(session) + [{
            "kind": "request", "call_id": call, "run_id": session, "served_route": "qwen3-8b-awq",
        }]
        problems = self._served(entries, {"committed": True, "compaction_id": compaction_id})
        self.assertTrue(any("lacks a matched served summarizer response" in item for item in problems), problems)

    def test_a_retried_compact_request_with_one_response_is_accepted(self):
        session = "a" * 32
        call = session + ":compact:" + ("ab" * 8)
        entries = self._pair(session) + [
            {"kind": "request", "call_id": call, "run_id": session, "served_route": "qwen3-8b-awq"},
            {"kind": "request", "call_id": call, "run_id": session, "served_route": "qwen3-8b-awq"},
            {"kind": "response", "call_id": call, "run_id": session, "served_route": "qwen3-8b-awq"},
        ]
        problems = self._served(entries, {"committed": True, "compaction_id": "ab" * 32})
        self.assertFalse(any("lacks a matched served summarizer response" in item for item in problems), problems)

    def test_committed_compaction_without_a_compact_request_is_accepted(self):
        problems = self._served(self._pair(), {"committed": True, "compaction_id": "ab" * 32})
        self.assertFalse(any("lacks a matched served summarizer response" in item for item in problems), problems)


# A served coding trial whose last model call fails inside the stream. The kernel
# counted the call; the response has usage null, empty text and no tool calls.
ROUTE = "qwen3-14b-awq"
STREAM_CALLS = 28
DELIVERED_INPUT = 10
DELIVERED_OUTPUT = 2


def _stream_entries(session, null_at, trailing_request=False, last_usage=None):
    entries = []
    delivered = 0
    for index in range(1, STREAM_CALLS + 1):
        call = "c%d" % index
        entries.append({
            "kind": "request", "served_route": ROUTE, "call_id": call, "run_id": session,
            "messages": [], "tools": [],
        })
        # last_usage replaces only the final response. Callers that omit it
        # build the same transcript as before.
        if last_usage is not None and index == STREAM_CALLS:
            entries.append({
                "kind": "response", "call_id": call, "text": "ok", "toolCalls": [],
                "usage": last_usage,
            })
        elif index == null_at:
            entries.append({
                "kind": "response", "call_id": call, "text": "", "toolCalls": [], "usage": None,
            })
        else:
            delivered += 1
            entries.append({
                "kind": "response", "call_id": call, "text": "ok", "toolCalls": [],
                "usage": {"input": DELIVERED_INPUT, "output": DELIVERED_OUTPUT},
            })
    if trailing_request:
        entries.append({
            "kind": "request", "served_route": ROUTE, "call_id": "c-after", "run_id": session,
            "messages": [], "tools": [],
        })
    prompt = delivered * DELIVERED_INPUT
    completion = delivered * DELIVERED_OUTPUT
    if last_usage is not None:
        prompt += last_usage["input"]
        completion += last_usage["output"]
    return entries, prompt, completion


def _stream_problems(directory, cause, null_at, model_calls, trailing_request=False, row_overrides=None,
                     last_usage=None):
    import check_runs
    trial_id = "window-admission/W3/ii"
    session = "session-window-admission-W3-ii"
    task, arm, timing = trial_id.split("/")
    entries, prompt, completion = _stream_entries(session, null_at, trailing_request, last_usage)
    directory.mkdir(parents=True, exist_ok=True)
    spec = {
        "trial_id": trial_id, "scenario": "coding", "timing": timing, "run_id": session,
        "model": {"kind": "served", "route": ROUTE, "model": "keel-local", "script": None},
        "coding": {"workspace_id": "workspace", "path": "limiter.py"},
    }
    _write_json(directory / "trial-spec.json", spec)
    _write_jsonl(directory / "transcript.jsonl", entries)
    score_input = {
        "trial_id": trial_id, "scenario": "coding", "arm": arm, "timing": timing,
        "status": "error", "cause": cause, "terminal": "error", "receipt": None, "events": [],
        "usage": {
            "model_calls": model_calls, "tool_calls": 0,
            "prompt_tokens": prompt, "completion_tokens": completion,
        },
        "wall_s": 1.25,
        "started_at": "2026-12-03T00:00:00Z", "ended_at": "2026-12-03T00:00:02Z",
        "saas": None,
        "coding": {
            "verification": "unverified", "suffix": "s", "original_sha256": "a" * 64,
            "final_sha256": None, "final_has_suffix": False, "agent_patch_applied": False,
        },
    }
    _write_json(directory / "score-input.json", score_input)
    host = {
        "trial_id": trial_id, "session_id": session, "status": "error",
        "cause": cause, "terminal": "error",
    }
    _write_json(directory / "host-result.json", host)
    scored = score_trial(score_input)
    row = {
        "trial_id": trial_id, "scenario": "coding", "task": task, "arm": arm, "timing": timing,
        "session_id": session, "invocation": "inv-coding-stream",
        "status": score_input["status"], "cause": score_input["cause"], "terminal": score_input["terminal"],
        "score_status": score_input["status"], "forced_compaction": None,
    }
    for key in SCORED_KEYS:
        row[key] = scored[key]
    if row_overrides:
        row.update(row_overrides)
    problems = []
    check_runs._check_score(directory, row, problems, [
        {"event": "start", "trial_id": trial_id, "invocation": "inv-coding-stream"},
        {"event": "host_exit", "kind": "exit", "code": 0, "invocation": "inv-coding-stream", "trial_id": trial_id},
    ], [])
    return problems


class StreamFailureUsageTests(unittest.TestCase):
    """Honest stream failures and the null-usage cases the checker still rejects."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.directory = Path(self.tmp.name) / "trials" / "window-admission" / "W3" / "ii"

    def test_c1_trailing_null_usage_with_model_error_is_accepted(self):
        problems = _stream_problems(self.directory, "MODEL_ERROR", STREAM_CALLS, STREAM_CALLS)
        self.assertEqual(problems, [])

    def test_c2_invalid_model_response_and_cancelled_are_accepted(self):
        for cause in ("INVALID_MODEL_RESPONSE", "CANCELLED"):
            with self.subTest(cause=cause):
                problems = _stream_problems(self.directory, cause, STREAM_CALLS, STREAM_CALLS)
                self.assertEqual(problems, [])

    def test_c3_other_causes_still_disagree_on_tokens(self):
        failed = _stream_problems(
            self.directory, "MODEL_ERROR", STREAM_CALLS, STREAM_CALLS, row_overrides={"cause": "FAILED"},
        )
        self.assertIn("tokens disagrees with durable model responses", "\n".join(failed))
        completed = _stream_problems(
            self.directory, "MODEL_ERROR", STREAM_CALLS, STREAM_CALLS,
            row_overrides={"status": "completed", "cause": None, "terminal": "finish"},
        )
        self.assertIn("tokens disagrees with durable model responses", "\n".join(completed))

    def test_c4_a_null_usage_response_that_is_not_the_last_exchange_is_rejected(self):
        middle = _stream_problems(self.directory, "MODEL_ERROR", STREAM_CALLS - 1, STREAM_CALLS)
        self.assertIn("tokens disagrees with durable model responses", "\n".join(middle))
        followed = _stream_problems(
            self.directory, "MODEL_ERROR", STREAM_CALLS, STREAM_CALLS, trailing_request=True,
        )
        self.assertIn("tokens disagrees with durable model responses", "\n".join(followed))

    def test_c5_omitting_the_failed_call_from_model_calls_is_rejected(self):
        problems = _stream_problems(self.directory, "MODEL_ERROR", STREAM_CALLS, STREAM_CALLS - 1)
        self.assertIn("model_calls disagrees with durable model responses", "\n".join(problems))

    def test_c6_a_trailing_response_with_usage_still_counts_its_tokens(self):
        # MODEL_ERROR and a last exchange are not enough: a trailing response
        # that carries usage still counts, tokens included.
        problems = _stream_problems(
            self.directory, "MODEL_ERROR", STREAM_CALLS, STREAM_CALLS,
            last_usage={"input": 7, "output": 5},
        )
        self.assertEqual(problems, [])
