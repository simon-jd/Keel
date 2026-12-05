"""Pinned coding-ablation checker: a passing run and the corruptions it must reject.

Raw output is synthesized under a temporary HOME (the checker only accepts raw
directories under ~/Desktop/holdfast-data/eval/coding-ablation/). Rows are built
the way the driver builds them, from check_runs.score_episode and driver_outcome.
Nothing here starts a runner, a container or a model.
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]


def _load_checker():
    spec = importlib.util.spec_from_file_location("coding_ablation_check_runs_test", REPO / "bench" / "coding" / "check_runs.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


check_runs = _load_checker()
GIT_SHA = "a" * 40
TREE_BINARY = b"tree-built holdfast-runner\n"
RUNNER_JSON = b'{"listen": "test"}\n'
BINARY = hashlib.sha256(TREE_BINARY).hexdigest()
CONFIG = hashlib.sha256(RUNNER_JSON).hexdigest()
DEPLOYED = "eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527"
TIMEOUT_S = 1800.0
FROZEN_TEXT = b"100644 0123 0\tbench/coding/check_runs.py\n"


def _jsonl(path, rows):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")


def _read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]


def _admit_entries(admits):
    """(reason, diff) per reviewer admit entry: an int n is n invocation_limit admits of distinct diffs, a str item is
    one invocation_limit admit of that diff, a (reason, diff) item is written as given (e.g. ("reviewed", "d1"))."""
    if not isinstance(admits, list):
        return [("invocation_limit", f"d{n}") for n in range(admits)]
    return [item if isinstance(item, tuple) else ("invocation_limit", item) for item in admits]


class World:
    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="hf-b33d-checker-"))
        self.home = self.tmp / "home"
        self.root = self.tmp / "root"
        self.eval = self.home / "Desktop" / "holdfast-data" / "eval" / "coding-ablation"
        self.eval.mkdir(parents=True)
        self._home = os.environ.get("HOME")
        os.environ["HOME"] = str(self.home)
        (self.root / "bench" / "coding").mkdir(parents=True)
        shutil.copytree(REPO / "bench" / "coding" / "profiles", self.root / "bench" / "coding" / "profiles")
        (self.root / "runner" / "configs").mkdir(parents=True)
        shutil.copy(REPO / "runner" / "configs" / "forge-fixtures.json", self.root / "runner" / "configs" / "forge-fixtures.json")
        self.evidence = self.root / "docs" / "evidence" / "coding-ablation"
        self.evidence.mkdir(parents=True)

    def close(self):
        if self._home is None:
            os.environ.pop("HOME", None)
        else:
            os.environ["HOME"] = self._home
        shutil.rmtree(self.tmp, ignore_errors=True)

    def profile_shas(self):
        return check_runs.current_profiles(self.root)

    def record(self, invocation, population, partition, **overrides):
        record = {
            "invocation": invocation, "started_at": "2026-12-05T06:00:00Z", "ended_at": "2026-12-05T06:30:00Z",
            "git_sha": GIT_SHA, "argv": ["run_forge_tasks.py"], "split": "dev" if population == "dry-run" else "heldout",
            "partition": partition, "population": population, "profiles_requested": list(check_runs.PROFILES),
            "profile_sha256": self.profile_shas(), "route": check_runs.ROUTE, "model_revision": "rev-1",
            "vllm_version": "0.0-test", "vllm_version_source": "supplied", "sampling": dict(check_runs.SAMPLING),
            "budget": dict(check_runs.BUDGET), "reviewer": check_runs.reviewer_block(self.root),
            "forge_manifest_sha256": check_runs.forge_manifest_sha256(self.root),
            "frozen_code_sha256": check_runs.sha256_bytes(FROZEN_TEXT), "frozen_code_clean": True,
            "checker_sha256": check_runs.checker_sha256(), "host_load": {"uptime": "1.0", "containers": 0},
            "episode_timeout_s": TIMEOUT_S,
            "runner": {"tree_binary_sha256": BINARY, "modes": ["plain"], "config_copy_sha256": {"plain": CONFIG},
                       "shared_runner_json_sha256": CONFIG, "deployed_binary_sha256": DEPLOYED,
                       "unreleased_leases": [["slot-001", "fault-test"]],
                       "image": "hfdev-forge-runner@sha256:" + "f" * 64},
        }
        record.update(overrides)
        return record

    def episode(self, raw, episode_id, invocation, passed, attempts, rows, partition, split, status="completed", host_code=0,
                admits=0):
        task, profile = episode_id.split("/")
        directory = raw / "episodes" / task / profile
        directory.mkdir(parents=True, exist_ok=True)
        run_id = f"00000000-0000-4000-8000-{abs(hash((str(raw), episode_id))) % 10**12:012d}"
        shas = self.profile_shas()
        (directory / "episode-spec.json").write_text(json.dumps({"run_id": run_id, "profile_sha256": shas[profile]}))
        _jsonl(directory / "transcript.jsonl", [
            {"kind": "request", "call_id": run_id + ":1"}, {"kind": "response", "call_id": run_id + ":1", "usage": {"input": 100, "output": 7}},
            {"kind": "request", "call_id": run_id + ":2"}, {"kind": "response", "call_id": run_id + ":2", "usage": {"input": 140, "output": 9}},
        ])
        (directory / "checkpoint-usage.json").write_text(json.dumps({"used": {"modelCalls": 2, "toolCalls": 3}}))
        verdict = "passed" if passed else "failed"
        receipt = json.dumps({"kind": "operation_receipt", "runId": run_id, "tenantId": "coding-ablation", "sha256": "1" * 64})
        (directory / "verification.json").write_text(json.dumps({"verdict": verdict, "receipt": receipt,
                                                                 "operation_id": "op-" + run_id, "reasons": []}))
        (directory / "unknown-actions.json").write_text("[]")
        if profile == "E3":
            _jsonl(directory / "reviewer" / "transcript.jsonl", [{"kind": "response", "call_id": run_id + ":review:1:1",
                                                                  "usage": {"input": 50, "output": 20}}])
            _jsonl(directory / "reviewer" / "reviewer.jsonl", [{"kind": "invocation", "invocation": 1, "tool_calls": 1}] +
                   [{"kind": "admit", "reason": reason, "action_key": f"k{index}", "diff_sha256": diff}
                    for index, (reason, diff) in enumerate(_admit_entries(admits))])
        host = {"episode_id": episode_id, "session_id": run_id, "status": status, "cause": None if status == "completed" else "model error",
                "terminal": "finish" if status == "completed" else "error", "released": {"workspace_id": "w" + run_id[-12:], "epoch": 1}}
        (directory / "host-result.json").write_text(json.dumps(host))
        workspace = "ws-" + run_id[-12:]
        attempts.extend([
            {"event": "prepare", "episode_id": episode_id, "trial_id": episode_id, "workspace_id": workspace, "tenant": "coding-ablation",
             "run_id": run_id, "invocation": invocation, "ts": "t"},
            {"event": "start", "episode_id": episode_id, "attempt": 1, "invocation": invocation, "ts": "t0", "pid": 1},
            {"event": "host_exit", "episode_id": episode_id, "kind": "exit", "code": host_code, "wall_s": 61.5, "invocation": invocation, "ts": "t1"},
            {"event": "released", "episode_id": episode_id, "trial_id": episode_id, "workspace_id": workspace, "epoch": 1,
             "invocation": invocation, "ts": "t2", "by": "driver"},
        ])
        status_, cause, terminal = check_runs.driver_outcome("exit", host_code, host)
        row = {"episode_id": episode_id, "task": task, "profile": profile, "split": split, "partition": partition,
               "status": status_, "cause": cause, "terminal": terminal, "session_id": run_id,
               "episode_dir": f"episodes/{task}/{profile}", "profile_sha256": shas[profile], "invocation": invocation,
               "started_at": "t0", "ended_at": "t2", "wall_s": 61.5, "host_status": status}
        row.update({key: value for key, value in check_runs.score_episode(directory).items()})
        rows.append(row)

    def raw(self, name, episode_ids, population, partition, passed=lambda episode: True, record_overrides=None, host_code=None,
            admits=None):
        raw = self.eval / name
        raw.mkdir(parents=True)
        (raw / "runner").mkdir()
        (raw / "runner" / "holdfast-runner").write_bytes(TREE_BINARY)
        (raw / "runner" / "runner.plain.json").write_bytes(RUNNER_JSON)
        invocation = "inv-" + name
        attempts, rows = [], []
        for episode_id in episode_ids:
            task = episode_id.split("/")[0]
            row_partition = None if population == "dry-run" else check_runs.task_partition(task)
            split = "dev" if population == "dry-run" else "heldout"
            self.episode(raw, episode_id, invocation, passed(episode_id), attempts, rows, row_partition, split,
                         host_code=(host_code or {}).get(episode_id, 0), admits=(admits or {}).get(episode_id, 0))
        _jsonl(raw / "attempts.jsonl", attempts)
        _jsonl(raw / "rows.jsonl", rows)
        record = self.record(invocation, population, partition)
        record.update(record_overrides or {})
        (raw / "run.json").write_text(json.dumps([record]))
        return raw

    def summary(self, partition, population, raws):
        path = check_runs.summary_path(self.root, partition, population)
        return check_runs.summarize(partition, population, raws, out=path), path

    def prereg(self):
        (self.evidence / "frozen-code.txt").write_bytes(FROZEN_TEXT)
        lines = []
        for name in check_runs.FROZEN_REQUIRED:
            target = self.root / name
            if not target.exists():
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(REPO / name, target)
            lines.append(f"{check_runs.sha256_file(target)}  {name}\n")
        (self.evidence / "frozen.sha256").write_text("".join(lines))
        prereg = {
            "study": "coding-ablation",
            "profiles": {name: {"path": f"bench/coding/profiles/{name}.json", "sha256": sha} for name, sha in self.profile_shas().items()},
            "partitions": {"1": list(check_runs.PARTITION_1), "2": list(check_runs.PARTITION_2)},
            "episode_ids": {"1": check_runs.episode_ids_for(check_runs.PARTITION_1), "2": check_runs.episode_ids_for(check_runs.PARTITION_2)},
            "model": {"route": check_runs.ROUTE, "revision": "rev-1"},
            "sampling": dict(check_runs.SAMPLING), "budget": dict(check_runs.BUDGET), "reviewer": check_runs.reviewer_block(self.root),
            "metrics": {name: "defined" for name in ("verified", "tokens", "model_calls", "tool_calls", "wall_s", "unknown_outcomes")},
            "statistics": {"interval": "wilson-95", "test": "mcnemar-exact-two-sided", "pairs": [list(pair) for pair in check_runs.PAIRS]},
            "runner_identity": "one tree binary sha256, image digest and shared runner.json sha256 across the study",
            "checker_sha256": check_runs.checker_sha256(),
            "frozen_code_sha256": check_runs.sha256_bytes(FROZEN_TEXT),
            "forge_manifest_sha256": check_runs.forge_manifest_sha256(self.root),
            "episode_timeout_s": TIMEOUT_S,
            "start_sha": GIT_SHA,
        }
        (self.evidence / "preregistration.json").write_text(json.dumps(prereg, indent=2))
        return prereg


DRY = ["window-admission/E0", "window-admission/E1", "window-admission/E2", "window-admission/E3",
       "retry-header/E0", "retry-header/E1", "retry-header/E2", "retry-header/E3"]


class _Case(unittest.TestCase):
    def setUp(self):
        self.world = World()
        self.addCleanup(self.world.close)

    def problems(self, partition, population):
        with contextlib.redirect_stdout(io.StringIO()):
            return check_runs.check_runs(self.world.root, partition, population)

    def assertRejected(self, partition, population, fragment):
        problems = self.problems(partition, population)
        self.assertTrue(any(fragment in problem for problem in problems), (fragment, problems))


class DryRunTests(_Case):
    def setUp(self):
        super().setUp()
        self.raw = self.world.raw("dry-a", DRY, "dry-run", "all", passed=lambda e: e.endswith(("E2", "E3")))
        self.summary, self.path = self.world.summary("all", "dry-run", [self.raw])

    def rewrite_summary(self, change):
        body = json.loads(self.path.read_text())
        change(body)
        self.path.write_text(json.dumps(body))

    def test_passing_dry_run_and_cli_exit_codes(self):
        self.assertEqual(self.problems("all", "dry-run"), [])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(check_runs.main(["runs", "--partition", "all", "--root", str(self.world.root), "--population", "dry-run"]), 0)
        cell = self.summary["profiles"]["E3"]
        self.assertEqual((cell["n"], cell["passed"]), (2, 2))
        self.assertEqual(cell["model_calls"], {"root": 4, "compaction": 0, "reviewer": 2, "total": 6})
        self.assertEqual(cell["tool_calls"], {"root": 6, "reviewer": 2, "total": 8})
        self.assertEqual(cell["tokens"]["total"], {"prompt": 580, "completion": 72})
        self.assertEqual(self.summary["profiles"]["E0"]["passed_wilson95"], check_runs.wilson(0, 2))
        pair = next(item for item in self.summary["mcnemar"] if item["pair"] == ["E0", "E3"])
        self.assertEqual((pair["tasks"], pair["left_only"], pair["right_only"], pair["p"]), (2, 0, 2, 0.5))
        self.assertEqual(len(self.summary["mcnemar"]), 6)

    def test_missing_episode(self):
        rows = _read_jsonl(self.raw / "rows.jsonl")
        _jsonl(self.raw / "rows.jsonl", rows[1:])
        self.assertRejected("all", "dry-run", "window-admission/E0: missing terminal row")

    def test_duplicate_completed_episode(self):
        rows = _read_jsonl(self.raw / "rows.jsonl")
        _jsonl(self.raw / "rows.jsonl", rows + [rows[0]])
        self.assertRejected("all", "dry-run", "window-admission/E0: 2 completed rows")

    def test_second_start_not_reported_as_retried(self):
        attempts = _read_jsonl(self.raw / "attempts.jsonl")
        attempts.append({"event": "start", "episode_id": "retry-header/E1", "attempt": 2, "invocation": "inv-dry-a", "ts": "t9", "pid": 2})
        _jsonl(self.raw / "attempts.jsonl", attempts)
        self.assertRejected("all", "dry-run", "summary retried")

    def test_summary_count_off_by_one(self):
        self.rewrite_summary(lambda body: body["profiles"]["E2"].__setitem__("passed", body["profiles"]["E2"]["passed"] + 1))
        self.assertRejected("all", "dry-run", "summary profiles.E2.passed")

    def test_wrong_wilson_bound(self):
        def change(body):
            body["profiles"]["E1"]["passed_wilson95"][1] = round(body["profiles"]["E1"]["passed_wilson95"][1] - 0.01, 10)
        self.rewrite_summary(change)
        self.assertRejected("all", "dry-run", "summary profiles.E1.passed_wilson95")

    def test_wrong_mcnemar_p(self):
        self.rewrite_summary(lambda body: body["mcnemar"][2].__setitem__("p", 1.0))
        self.assertRejected("all", "dry-run", "summary mcnemar")

    def test_row_numbers_are_recomputed_from_raw_files(self):
        rows = _read_jsonl(self.raw / "rows.jsonl")
        rows[3]["tokens"]["root"]["prompt"] -= 1
        rows[4]["verified"] = "passed"
        _jsonl(self.raw / "rows.jsonl", rows)
        problems = self.problems("all", "dry-run")
        self.assertTrue(any("window-admission/E3: tokens" in problem for problem in problems), problems)
        self.assertTrue(any("retry-header/E0: verified" in problem for problem in problems), problems)

    def test_two_run_records_of_one_package_with_different_git_shas(self):
        records = json.loads((self.raw / "run.json").read_text())
        records.append(dict(records[0], invocation="inv-second", git_sha="c" * 40))
        (self.raw / "run.json").write_text(json.dumps(records))
        self.world.summary("all", "dry-run", [self.raw])
        self.assertRejected("all", "dry-run", "different git SHAs")

    def test_different_profile_hash(self):
        path = self.world.root / "bench" / "coding" / "profiles" / "E1.json"
        path.write_text(path.read_text() + " ")
        self.assertRejected("all", "dry-run", "profile sha256")

    def test_different_runner_binary(self):
        records = json.loads((self.raw / "run.json").read_text())
        second = json.loads(json.dumps(records[0]))
        second["invocation"] = "inv-second"
        second["runner"]["tree_binary_sha256"] = "9" * 64
        (self.raw / "run.json").write_text(json.dumps(records + [second]))
        self.world.summary("all", "dry-run", [self.raw])
        self.assertRejected("all", "dry-run", "run records differ in runner binary sha256")

    def test_dry_run_row_for_a_registered_write_staleness_task(self):
        raw = self.world.raw("dry-b", ["utf8-stream/E0"], "dry-run", "all")
        self.world.summary("all", "dry-run", [self.raw, raw])
        self.assertRejected("all", "dry-run", "dry-run refuses registered write-staleness task utf8-stream")

    def test_dry_run_row_for_a_held_out_task(self):
        raw = self.world.raw("dry-c", ["redirect-cycle/E2"], "dry-run", "all")
        self.world.summary("all", "dry-run", [self.raw, raw])
        self.assertRejected("all", "dry-run", "dry-run refuses held-out task redirect-cycle")

    def test_raw_output_outside_the_study_directory(self):
        self.rewrite_summary(lambda body: body.__setitem__("raw_output", ["/tmp/elsewhere"]))
        self.assertRejected("all", "dry-run", "not under ~/Desktop/holdfast-data/eval/coding-ablation/")


class RegisteredTests(_Case):
    def setUp(self):
        super().setUp()
        self.world.prereg()
        p1 = check_runs.episode_ids_for(check_runs.PARTITION_1)
        p2 = check_runs.episode_ids_for(check_runs.PARTITION_2)
        self.raw1 = self.world.raw("p1", p1, "registered", "1", passed=lambda e: not e.endswith("E0"))
        self.raw2 = self.world.raw("p2", p2, "registered", "2", passed=lambda e: e.endswith(("E2", "E3")),
                                   record_overrides={"git_sha": "f" * 40})
        self.world.summary("1", "registered", [self.raw1])
        self.world.summary("2", "registered", [self.raw2])
        self.world.summary("all", "registered", [self.raw1, self.raw2])

    def test_partitions_and_merged_analysis_pass(self):
        for partition in ("1", "2", "all"):
            with self.subTest(partition=partition):
                self.assertEqual(self.problems(partition, "registered"), [])
        merged = json.loads(check_runs.summary_path(self.world.root, "all", "registered").read_text())
        self.assertEqual(merged["profiles"]["E0"]["n"], 20)
        self.assertEqual(merged["profiles"]["E0"]["passed"], 0)
        self.assertEqual(merged["profiles"]["E3"]["passed"], 20)
        pair = next(item for item in merged["mcnemar"] if item["pair"] == ["E0", "E1"])
        self.assertEqual((pair["tasks"], pair["left_only"], pair["right_only"]), (20, 0, 10))
        self.assertEqual(pair["p"], check_runs.mcnemar_p(0, 10))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(check_runs.main(["prereg", str(self.world.evidence), "--root", str(self.world.root)]), 0)

    def test_partition_all_with_one_partition_missing(self):
        self.world.summary("all", "registered", [self.raw1])
        self.assertRejected("all", "registered", "--partition all: partition 2 rows missing")

    def test_frozen_code_sha256_differs_from_frozen_code_txt(self):
        records = json.loads((self.raw1 / "run.json").read_text())
        records[0]["frozen_code_sha256"] = "1" * 64
        (self.raw1 / "run.json").write_text(json.dumps(records))
        self.world.summary("1", "registered", [self.raw1])
        self.assertRejected("1", "registered", "frozen_code_sha256")

    def test_missing_frozen_file(self):
        (self.world.root / "workloads" / "coding" / "reviewer.ts").unlink()
        self.assertRejected("1", "registered", "frozen file missing: workloads/coding/reviewer.ts")

    def test_profile_hash_differs_from_preregistration(self):
        prereg = json.loads((self.world.evidence / "preregistration.json").read_text())
        prereg["profiles"]["E2"]["sha256"] = "0" * 64
        (self.world.evidence / "preregistration.json").write_text(json.dumps(prereg))
        problems = self.problems("2", "registered")
        self.assertTrue(any("preregistration profile E2" in problem for problem in problems), problems)
        self.assertTrue(any("profile sha256" in problem and "run record" in problem for problem in problems), problems)

    def test_registered_population_is_exact(self):
        rows = _read_jsonl(self.raw2 / "rows.jsonl")
        _jsonl(self.raw2 / "rows.jsonl", rows[:-1])
        self.world.summary("2", "registered", [self.raw2])
        self.assertRejected("2", "registered", "redirect-cycle/E3: missing terminal row")

    def test_dry_run_record_in_a_registered_check(self):
        records = json.loads((self.raw1 / "run.json").read_text())
        records[0]["population"] = "dry-run"
        (self.raw1 / "run.json").write_text(json.dumps(records))
        self.world.summary("1", "registered", [self.raw1])
        self.assertRejected("1", "registered", "population 'dry-run' != registered")


class ScoreTests(unittest.TestCase):
    def test_wilson_and_mcnemar_reference_values(self):
        self.assertEqual(check_runs.wilson(0, 0), None)
        low, high = check_runs.wilson(7, 20)
        self.assertAlmostEqual(low, 0.18119, delta=1e-4)
        self.assertAlmostEqual(high, 0.56714, delta=1e-4)
        # Exact to the 10 rounded digits (z = 1.959963984540054; z = 1.96 gives 0.1811895479, 0.5671494898).
        self.assertEqual(check_runs.wilson(7, 20), [0.1811918241, 0.5671457233])
        self.assertEqual(check_runs.wilson(1, 2), [0.0945312057, 0.9054687943])
        self.assertEqual(check_runs.mcnemar_p(0, 0), 1.0)
        self.assertAlmostEqual(check_runs.mcnemar_p(1, 6), 0.125)
        self.assertEqual(check_runs.mcnemar_p(5, 5), 1.0)
        self.assertEqual(len(check_runs.PAIRS), 6)

    def test_episode_without_raw_files_is_unverified_with_null_counts(self):
        with tempfile.TemporaryDirectory() as tmp:
            scored = check_runs.score_episode(tmp)
        self.assertEqual(scored["verified"], "unverified")
        self.assertEqual(scored["tool_calls"], {"root": None, "reviewer": 0, "total": None})
        self.assertEqual(scored["model_calls"]["total"], 0)
        self.assertIsNone(scored["unknown_outcomes"])

    def test_passed_without_a_receipt_is_unverified(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "verification.json").write_text(json.dumps({"verdict": "passed", "receipt": None, "operation_id": "op"}))
            self.assertEqual(check_runs.score_episode(tmp)["verified"], "unverified")

    def test_driver_outcome(self):
        self.assertEqual(check_runs.driver_outcome("timeout", "SIGTERM", None)[2], "timeout")
        self.assertEqual(check_runs.driver_outcome("exit", 1, None)[0], "error")
        host = {"status": "completed", "terminal": "finish", "cause": None}
        self.assertEqual(check_runs.driver_outcome("exit", 0, host), ("completed", None, "finish"))
        self.assertEqual(check_runs.driver_outcome("exit", 1, host)[2], "host_exit")

    def test_dry_run_refusals(self):
        self.assertIsNone(check_runs.dry_run_refusal("window-admission"))
        self.assertIn("write-staleness", check_runs.dry_run_refusal("lease-fence"))
        self.assertIn("held-out", check_runs.dry_run_refusal("subscriber-acks"))



def _rewrite_json(path, change):
    body = json.loads(Path(path).read_text())
    change(body)
    Path(path).write_text(json.dumps(body))


class ReviewR1DryRunTests(_Case):
    """Rejections added for codex/reviews/B3.3d-r1.md (R1-1, R1-4, R1-9, R1-10, R1-11)."""

    def build(self, **kwargs):
        self.raw = self.world.raw("dry-a", DRY, "dry-run", "all", passed=lambda e: e.endswith(("E2", "E3")), **kwargs)
        self.summary, self.path = self.world.summary("all", "dry-run", [self.raw])

    def rows(self):
        return _read_jsonl(self.raw / "rows.jsonl")

    def set_rows(self, rows, resummarize=True):
        _jsonl(self.raw / "rows.jsonl", rows)
        if resummarize:
            self.world.summary("all", "dry-run", [self.raw])

    def edit_row(self, index, **changes):
        rows = self.rows()
        rows[index].update(changes)
        self.set_rows(rows)

    def test_error_row_with_a_passed_verdict_counts_as_a_failure(self):
        # R1-1: the host exited 1 after a completed episode; verification.json says passed with a receipt.
        self.build(host_code={"retry-header/E3": 1})
        row = next(row for row in self.rows() if row["episode_id"] == "retry-header/E3")
        self.assertEqual((row["status"], row["terminal"], row["verified"]), ("error", "host_exit", "passed"))
        cell = self.summary["profiles"]["E3"]
        self.assertEqual((cell["n"], cell["passed"], cell["errors"]), (2, 1, 1))
        self.assertEqual(cell["passed_wilson95"], check_runs.wilson(1, 2))
        pair = next(item for item in self.summary["mcnemar"] if item["pair"] == ["E2", "E3"])
        self.assertEqual((pair["left_only"], pair["right_only"]), (1, 0))
        self.assertEqual(self.problems("all", "dry-run"), [])
        # A summary that counts the error row as a pass is rejected.
        self.rewrite = json.loads(self.path.read_text())
        self.rewrite["profiles"]["E3"]["passed"] = 2
        self.path.write_text(json.dumps(self.rewrite))
        self.assertRejected("all", "dry-run", "summary profiles.E3.passed")

    def test_closed_unfinished_row_without_its_deviation_record(self):
        # R1-11(a): a row may not relabel itself closed_unfinished to skip the outcome recomputation.
        self.build()
        self.edit_row(4, status="error", cause=check_runs.CLOSED_CAUSE, terminal="closed_unfinished")
        self.assertRejected("all", "dry-run", "retry-header/E0: closed_unfinished without a closed_unfinished deviation")

    def test_error_row_without_a_cause(self):
        self.build(host_code={"window-admission/E1": 1})
        self.edit_row(1, cause="")
        self.assertRejected("all", "dry-run", "window-admission/E1: error row without a cause")

    def test_row_without_a_start_record(self):
        self.build()
        attempts = [a for a in _read_jsonl(self.raw / "attempts.jsonl")
                    if not (a["event"] == "start" and a["episode_id"] == "retry-header/E2")]
        _jsonl(self.raw / "attempts.jsonl", attempts)
        self.assertRejected("all", "dry-run", "retry-header/E2: no start record in attempts.jsonl")

    def test_started_held_out_episode_without_a_row(self):
        # R1-4: a start of a held-out episode whose row was deleted.
        self.build()
        attempts = _read_jsonl(self.raw / "attempts.jsonl")
        attempts += [{"event": "prepare", "episode_id": "subscriber-acks/E0", "trial_id": "subscriber-acks/E0", "workspace_id": "x",
                      "tenant": "coding-ablation", "run_id": "r", "invocation": "inv-dry-a", "ts": "t"},
                     {"event": "start", "episode_id": "lease-fence/E1", "attempt": 1, "invocation": "inv-dry-a", "ts": "t", "pid": 1}]
        _jsonl(self.raw / "attempts.jsonl", attempts)
        problems = self.problems("all", "dry-run")
        for fragment in ("subscriber-acks/E0: prepare record outside the population",
                         "subscriber-acks/E0: dry-run refuses held-out task subscriber-acks",
                         "lease-fence/E1: start record outside the population",
                         "lease-fence/E1: start record without a terminal row",
                         "lease-fence/E1: dry-run refuses registered write-staleness task lease-fence"):
            self.assertTrue(any(fragment in problem for problem in problems), (fragment, problems))

    def test_dropped_row_with_a_regenerated_summary(self):
        # R1-4: deleting a row and regenerating the summary shrinks the declared population; the start remains.
        self.build()
        self.set_rows([row for row in self.rows() if row["episode_id"] != "retry-header/E3"])
        problems = self.problems("all", "dry-run")
        self.assertTrue(any("retry-header/E3: start record without a terminal row" in p for p in problems), problems)
        self.assertTrue(any("dry-run population" in p for p in problems), problems)

    def test_session_ids_must_be_distinct_and_non_empty(self):
        self.build()
        rows = self.rows()
        rows[1]["session_id"] = rows[0]["session_id"]
        rows[2]["session_id"] = ""
        self.set_rows(rows)
        problems = self.problems("all", "dry-run")
        self.assertTrue(any("window-admission/E1: session id also used by window-admission/E0" in p for p in problems), problems)
        self.assertTrue(any("window-admission/E2: empty session id" in p for p in problems), problems)

    def test_episode_spec_run_id_binds_the_row(self):
        self.build()
        _rewrite_json(self.raw / "episodes" / "retry-header" / "E1" / "episode-spec.json", lambda body: body.__setitem__("run_id", "other"))
        self.assertRejected("all", "dry-run", "retry-header/E1: session id != episode-spec.json run_id")

    def test_foreign_verification_receipt(self):
        # R1-10: another episode's verification.json copied in, row rescored to match.
        self.build()
        source = self.raw / "episodes" / "retry-header" / "E2" / "verification.json"
        target = self.raw / "episodes" / "retry-header" / "E3" / "verification.json"
        shutil.copy(source, target)
        rows = self.rows()
        rows[7].update(check_runs.score_episode(self.raw / "episodes" / "retry-header" / "E3"))
        self.set_rows(rows)
        self.assertRejected("all", "dry-run", "retry-header/E3: verification receipt runId")

    def test_host_result_of_another_session(self):
        self.build()
        _rewrite_json(self.raw / "episodes" / "window-admission" / "E2" / "host-result.json",
                      lambda body: body.__setitem__("session_id", "someone-else"))
        self.assertRejected("all", "dry-run", "window-admission/E2: host-result.json session_id")

    def test_wall_time_and_error_count_are_recomputed(self):
        self.build()
        self.edit_row(0, wall_s=1.0)
        self.assertRejected("all", "dry-run", "window-admission/E0: wall_s")
        self.build_again = None
        self.edit_row(0, wall_s=61.5)
        body = json.loads(self.path.read_text())
        body["profiles"]["E0"]["errors"] = 1
        self.path.write_text(json.dumps(body))
        self.assertRejected("all", "dry-run", "summary profiles.E0.errors")

    def test_unreviewed_admissions_are_counted(self):
        # R1-5: a finish admitted after maxInvocations reviews is counted per row and per profile.
        self.build(admits={"retry-header/E3": 2})
        row = next(row for row in self.rows() if row["episode_id"] == "retry-header/E3")
        self.assertEqual(row["reviewer_unreviewed_admits"], 2)
        self.assertEqual(self.summary["profiles"]["E3"]["reviewer_unreviewed_admits"], 2)
        self.assertEqual(self.summary["profiles"]["E0"]["reviewer_unreviewed_admits"], 0)
        self.assertEqual(self.problems("all", "dry-run"), [])

    def test_run_record_fields(self):
        cases = {
            "route": ("route", "qwen3-8b-awq"),
            "sampling": ("sampling", {"temperature": 0.2, "seed": 0}),
            "budget": ("budget", {"model_calls": 61, "tool_calls": 120}),
            "checker sha256": ("checker_sha256", "0" * 64),
            "episode timeout": ("episode_timeout_s", -1),
            "population": ("population", "registered"),
        }
        for fragment, (key, value) in cases.items():
            with self.subTest(key=key):
                self.world.close()
                self.world = World()
                self.build(record_overrides={key: value})
                self.assertRejected("all", "dry-run", fragment)

    def test_episode_timeout_is_one_value_per_study(self):
        self.build()
        records = json.loads((self.raw / "run.json").read_text())
        records.append(dict(records[0], invocation="inv-second", episode_timeout_s=900.0))
        (self.raw / "run.json").write_text(json.dumps(records))
        self.world.summary("all", "dry-run", [self.raw])
        self.assertRejected("all", "dry-run", "run records differ in episode timeout")

    def test_runner_identity_is_checked_against_the_raw_files(self):
        # R1-11(b): binary and plain config copy in the raw directory.
        self.build()
        (self.raw / "runner" / "holdfast-runner").write_bytes(b"other binary\n")
        self.assertRejected("all", "dry-run", "tree_binary_sha256 differs from runner/holdfast-runner")
        (self.raw / "runner" / "holdfast-runner").write_bytes(TREE_BINARY)
        (self.raw / "runner" / "runner.plain.json").write_bytes(b'{"listen": "other"}\n')
        problems = self.problems("all", "dry-run")
        self.assertTrue(any("runner.plain.json differs from config_copy_sha256" in p for p in problems), problems)

    def test_plain_config_copy_must_equal_the_shared_runner_json(self):
        self.build(record_overrides={"runner": dict(self.world.record("x", "dry-run", "all")["runner"],
                                                    shared_runner_json_sha256="d" * 64)})
        self.assertRejected("all", "dry-run", "plain config copy differs from the shared runner.json")

    def test_argv_is_published_as_recorded(self):
        # R1-13: the summary copies argv verbatim; HOME does not change it.
        self.build(record_overrides={"argv": ["bench/coding/run_forge_tasks.py", "--out", "~/Desktop/holdfast-data/eval/coding-ablation/dry-a"]})
        self.assertEqual(self.summary["invocations"][0]["argv"][-1], "~/Desktop/holdfast-data/eval/coding-ablation/dry-a")
        os.environ["HOME"] = str(self.world.tmp / "elsewhere")
        problems = check_runs.check_runs(self.world.root, "all", "dry-run")
        os.environ["HOME"] = str(self.world.home)
        self.assertFalse(any("argv" in p for p in problems), problems)


class ReviewR1RegisteredTests(_Case):
    """Registered-mode rejections added for codex/reviews/B3.3d-r1.md (R1-3, R1-6, R1-11)."""

    def setUp(self):
        super().setUp()
        self.world.prereg()
        self.p1 = check_runs.episode_ids_for(check_runs.PARTITION_1)
        self.p2 = check_runs.episode_ids_for(check_runs.PARTITION_2)

    def test_one_partition_split_over_raw_directories_with_different_git_shas(self):
        early = [e for e in self.p1 if e.endswith(("E0", "E1"))]
        late = [e for e in self.p1 if e.endswith(("E2", "E3"))]
        first = self.world.raw("p1-E01", early, "registered", "1")
        second = self.world.raw("p1-E23", late, "registered", "1", record_overrides={"git_sha": "c" * 40})
        self.world.summary("1", "registered", [first, second])
        self.assertRejected("1", "registered", "partition 1: run records carry different git SHAs")
        raw2 = self.world.raw("p2", self.p2, "registered", "2", record_overrides={"git_sha": "f" * 40})
        self.world.summary("all", "registered", [first, second, raw2])
        self.assertRejected("all", "registered", "partition 1: run records carry different git SHAs")

    def test_same_sha_split_over_raw_directories_passes(self):
        early = [e for e in self.p1 if e.endswith(("E0", "E1"))]
        late = [e for e in self.p1 if e.endswith(("E2", "E3"))]
        first = self.world.raw("p1-E01", early, "registered", "1")
        second = self.world.raw("p1-E23", late, "registered", "1")
        self.world.summary("1", "registered", [first, second])
        self.assertEqual(self.problems("1", "registered"), [])

    def test_measurement_runner_identity(self):
        # R1-6 (phase-b5 section 4.1): deployed binary eb9c79a8... and a lease set of only slot-001.
        runner = self.world.record("x", "registered", "1")["runner"]
        raw = self.world.raw("p1", self.p1, "registered", "1", record_overrides={"runner": dict(runner, deployed_binary_sha256="e" * 64)})
        self.world.summary("1", "registered", [raw])
        self.assertRejected("1", "registered", "deployed runner binary")
        shutil.rmtree(raw)
        raw = self.world.raw("p1", self.p1, "registered", "1", record_overrides={
            "runner": dict(runner, unreleased_leases=[["slot-001", "fault-test"], ["slot-002", "other"]])})
        self.world.summary("1", "registered", [raw])
        self.assertRejected("1", "registered", "unreleased lease set")

    def test_record_partition_must_match_its_rows(self):
        # R1-11(c): under --partition all a partition-2 raw directory whose record says partition 1.
        raw1 = self.world.raw("p1", self.p1, "registered", "1")
        raw2 = self.world.raw("p2", self.p2, "registered", "2", record_overrides={"partition": "1", "git_sha": "f" * 40})
        self.world.summary("all", "registered", [raw1, raw2])
        self.assertRejected("all", "registered", "terminal-usage/E0: row partition 2 != its run record's partition '1'")

    def test_preregistration_fields(self):
        raw1 = self.world.raw("p1", self.p1, "registered", "1")
        self.world.summary("1", "registered", [raw1])
        cases = {
            "preregistration forge_manifest_sha256": ("forge_manifest_sha256", "0" * 64),
            "preregistration episode_timeout_s": ("episode_timeout_s", None),
            "preregistration partitions": ("partitions", {"1": list(check_runs.PARTITION_1[:-1]), "2": list(check_runs.PARTITION_2)}),
            "preregistration episode_ids": ("episode_ids", {"1": self.p1[:-1], "2": self.p2}),
        }
        original = (self.world.evidence / "preregistration.json").read_text()
        for fragment, (key, value) in cases.items():
            with self.subTest(key=key):
                (self.world.evidence / "preregistration.json").write_text(original)
                _rewrite_json(self.world.evidence / "preregistration.json", lambda body: body.__setitem__(key, value))
                self.assertRejected("1", "registered", fragment)
        (self.world.evidence / "preregistration.json").write_text(original)
        _rewrite_json(self.world.evidence / "preregistration.json", lambda body: body.__setitem__("episode_timeout_s", 900.0))
        self.assertRejected("1", "registered", "episode_timeout_s")

    def test_frozen_file_content_changed(self):
        raw1 = self.world.raw("p1", self.p1, "registered", "1")
        self.world.summary("1", "registered", [raw1])
        target = self.world.root / "workloads" / "coding" / "reviewer.ts"
        target.write_text(target.read_text() + "\n// changed\n")
        self.assertRejected("1", "registered", "frozen file changed: workloads/coding/reviewer.ts")


def _first_attempt(episode, invocation):
    """The records the driver writes for a started episode before its row: prepare, start, host_exit, released."""
    return [
        {"event": "prepare", "episode_id": episode, "trial_id": episode, "workspace_id": "ws-first", "tenant": "coding-ablation",
         "run_id": "11111111-1111-4111-8111-111111111111", "invocation": invocation, "ts": "t"},
        {"event": "start", "episode_id": episode, "attempt": 1, "invocation": invocation, "ts": "t0", "pid": 1},
        {"event": "host_exit", "episode_id": episode, "kind": "exit", "code": 0, "wall_s": 70.0, "invocation": invocation, "ts": "t1"},
        {"event": "released", "episode_id": episode, "trial_id": episode, "workspace_id": "ws-first", "epoch": 1,
         "invocation": invocation, "ts": "t2", "by": "driver"},
    ]


class ReviewR2Tests(_Case):
    """Rejections added for codex/reviews/B3.3d-r2.md (R2-1, R2-2)."""

    def test_unreviewed_admissions_count_distinct_candidates(self):
        # R2-1: repeated finish calls on one unreviewed candidate log one admit each; the count is of distinct diffs.
        raw = self.world.raw("dry-a", DRY, "dry-run", "all", admits={"retry-header/E3": ["d4"] * 6 + ["d5"]})
        summary, _ = self.world.summary("all", "dry-run", [raw])
        row = next(row for row in _read_jsonl(raw / "rows.jsonl") if row["episode_id"] == "retry-header/E3")
        self.assertEqual(row["reviewer_unreviewed_admits"], 2)
        self.assertEqual(summary["profiles"]["E3"]["reviewer_unreviewed_admits"], 2)
        self.assertEqual(self.problems("all", "dry-run"), [])
        rows = _read_jsonl(raw / "rows.jsonl")
        for item in rows:
            if item["episode_id"] == "retry-header/E3":
                item["reviewer_unreviewed_admits"] = 7
        _jsonl(raw / "rows.jsonl", rows)
        self.assertRejected("all", "dry-run", "retry-header/E3: reviewer_unreviewed_admits 7 != recomputed 2")

    def test_reviewed_admissions_are_not_counted(self):
        # B3.3d review r3 R3-1: real E3 journals are mostly admit/reviewed entries (a finish on a candidate the reviewer
        # already reviewed). Only admit/invocation_limit entries count, so dropping the reason filter fails here.
        raw = self.world.raw("dry-a", DRY, "dry-run", "all", admits={
            "retry-header/E3": [("reviewed", "d1")] * 11 + [("reviewed", "d2")],
            "window-admission/E3": [("reviewed", "d3")] * 3 + ["d4", ("reviewed", "d4"), "d4"],
        })
        summary, _ = self.world.summary("all", "dry-run", [raw])
        rows = {row["episode_id"]: row for row in _read_jsonl(raw / "rows.jsonl")}
        self.assertEqual(rows["retry-header/E3"]["reviewer_unreviewed_admits"], 0)
        self.assertEqual(rows["window-admission/E3"]["reviewer_unreviewed_admits"], 1)
        self.assertEqual(summary["profiles"]["E3"]["reviewer_unreviewed_admits"], 1)
        self.assertEqual(self.problems("all", "dry-run"), [])

    def rerun(self, population, partition, episodes, rerun):
        keep = [episode for episode in episodes if episode != rerun]
        first = self.world.raw("first", keep, population, partition, passed=lambda episode: False)
        _jsonl(first / "attempts.jsonl", _read_jsonl(first / "attempts.jsonl") + _first_attempt(rerun, "inv-first"))
        second = self.world.raw("second", [rerun], population, partition, passed=lambda episode: True)
        summary, _ = self.world.summary(partition, population, [first, second])
        self.assertEqual(summary["retried"], [rerun])
        problems = self.problems(partition, population)
        for fragment in (f"{rerun}: start record without a terminal row in its raw directory",
                         f"{rerun}: started in 2 raw directories"):
            self.assertTrue(any(fragment in problem for problem in problems), (fragment, problems))

    def test_dry_run_episode_rerun_in_another_raw_directory(self):
        # R2-2: an episode abandoned in one raw directory and run again in another is a second attempt, not a resume.
        self.rerun("dry-run", "all", DRY, "retry-header/E3")

    def test_registered_episode_rerun_in_another_raw_directory(self):
        self.world.prereg()
        self.rerun("registered", "1", check_runs.episode_ids_for(check_runs.PARTITION_1), "subscriber-acks/E0")


if __name__ == "__main__":
    unittest.main()
