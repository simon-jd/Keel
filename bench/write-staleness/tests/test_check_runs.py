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
    "extra_rereads": 0,
    "forced_rereads": 0,
    "reread_tool_calls": 0,
    "reread_tokens": 0,
    "model_calls": 0,
    "tool_calls": 0,
    "tokens": {"prompt": 0, "completion": 0},
    "wall_s": 0,
}
SCORED_KEYS = list(ERROR_DEFAULTS) + ["started_at", "ended_at"]
RUNNER_BINARY = "e" * 64
RUNNER_IMAGE = "forge-fixtures@sha256:" + ("ab" * 32)
SHARED_CONFIG = "f" * 64
CHECKER_HASH = "c" * 64
CODING_MANIFEST = "d" * 64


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
    receipt = {"timing": timing, "before": "v0", "after": "v1", "actor": "other"} if reached else None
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
        "config_copy_sha256": {"unconditional": "1" * 64, "plain": "2" * 64},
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
                "cause": "driver crashed before the session existed", "terminal": "closed_unfinished",
                "session_id": None, "transcript_dir": f"trials/{task}/{arm}/{timing}",
                "task_manifest_sha256": manifest, "profile_sha256": profiles[arm], "invocation": invocation,
                "started_at": "2026-12-03T00:00:00Z", "ended_at": "2026-12-03T00:00:01Z",
            }
            row.update(ERROR_DEFAULTS)
            rows.append(row)
            continue
        reached = True if reached_ids is None else trial_id in reached_ids
        score_input = _score_input(trial_id, scenario, arm, timing, reached=reached)
        (transcript / "score-input.json").write_text(json.dumps(score_input) + "\n", encoding="utf-8")
        scored = score_trial(score_input)
        row = {
            "trial_id": trial_id, "scenario": scenario, "task": task, "arm": arm, "timing": timing,
            "partition": _partition(task, scenario), "status": "completed", "cause": None, "terminal": "finish",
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
    _write_json(raw / "run.json", [_run_record(invocation, scenario, manifest, profiles, git_sha, frozen, population)])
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
        populate_raw(
            cls.p1, _ids(CODING_PARTITION_1), "coding", CODING_MANIFEST, cls.profiles,
            "b" * 40, cls.frozen_hash, "registered", retry_ids={"utf8-stream/W0/iii"})
        populate_raw(
            cls.p2, _ids(CODING_PARTITION_2), "coding", CODING_MANIFEST, cls.profiles,
            "c" * 40, cls.frozen_hash, "registered")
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
        self.assertEqual(coding["git_sha"], ["b" * 40, "c" * 40])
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
            raw, ["write-02/W0/i", "write-02/W3/iii"], "saas", SAAS_DEV_MANIFEST, profiles,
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
            raw, ["window-admission/W0/ii", "retry-header/W3/i"], "coding", CODING_MANIFEST, profiles,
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
        for path in required:
            path.parent.mkdir(parents=True, exist_ok=True)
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
