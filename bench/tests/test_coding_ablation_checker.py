"""Pinned coding-ablation checker: a passing run and the corruptions it must reject.

Raw output is synthesized under a temporary HOME (the checker only accepts raw
directories under ~/Desktop/holdfast-data/eval/coding-ablation/). Rows are built
the way the driver builds them, from check_runs.score_episode and driver_outcome.
Nothing here starts a runner, a container or a model.
"""
import contextlib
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
BINARY = "b" * 64
FROZEN_TEXT = b"100644 0123 0\tbench/coding/check_runs.py\n"


def _jsonl(path, rows):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    Path(path).write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")


def _read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text(encoding="utf-8").splitlines() if line.strip()]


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
            "runner": {"tree_binary_sha256": BINARY, "modes": ["plain"], "config_copy_sha256": {"plain": "c" * 64},
                       "shared_runner_json_sha256": "d" * 64, "deployed_binary_sha256": "e" * 64,
                       "image": "hfdev-forge-runner@sha256:" + "f" * 64},
        }
        record.update(overrides)
        return record

    def episode(self, raw, episode_id, invocation, passed, attempts, rows, partition, split, status="completed"):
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
        (directory / "verification.json").write_text(json.dumps({"verdict": verdict, "receipt": "receipt-" + run_id,
                                                                 "operation_id": "op-" + run_id, "reasons": []}))
        (directory / "unknown-actions.json").write_text("[]")
        if profile == "E3":
            _jsonl(directory / "reviewer" / "transcript.jsonl", [{"kind": "response", "call_id": run_id + ":review:1:1",
                                                                  "usage": {"input": 50, "output": 20}}])
            _jsonl(directory / "reviewer" / "reviewer.jsonl", [{"kind": "invocation", "invocation": 1, "tool_calls": 1}])
        host = {"episode_id": episode_id, "session_id": run_id, "status": status, "cause": None if status == "completed" else "model error",
                "terminal": "finish" if status == "completed" else "error", "released": {"workspace_id": "w" + run_id[-12:], "epoch": 1}}
        (directory / "host-result.json").write_text(json.dumps(host))
        workspace = "ws-" + run_id[-12:]
        attempts.extend([
            {"event": "prepare", "episode_id": episode_id, "trial_id": episode_id, "workspace_id": workspace, "tenant": "coding-ablation",
             "run_id": run_id, "invocation": invocation, "ts": "t"},
            {"event": "start", "episode_id": episode_id, "attempt": 1, "invocation": invocation, "ts": "t0", "pid": 1},
            {"event": "host_exit", "episode_id": episode_id, "kind": "exit", "code": 0, "wall_s": 61.5, "invocation": invocation, "ts": "t1"},
            {"event": "released", "episode_id": episode_id, "trial_id": episode_id, "workspace_id": workspace, "epoch": 1,
             "invocation": invocation, "ts": "t2", "by": "driver"},
        ])
        status_, cause, terminal = check_runs.driver_outcome("exit", 0, host)
        row = {"episode_id": episode_id, "task": task, "profile": profile, "split": split, "partition": partition,
               "status": status_, "cause": cause, "terminal": terminal, "session_id": run_id,
               "episode_dir": f"episodes/{task}/{profile}", "profile_sha256": shas[profile], "invocation": invocation,
               "started_at": "t0", "ended_at": "t2", "wall_s": 61.5, "host_status": status}
        row.update({key: value for key, value in check_runs.score_episode(directory).items()})
        rows.append(row)

    def raw(self, name, episode_ids, population, partition, passed=lambda episode: True, record_overrides=None):
        raw = self.eval / name
        raw.mkdir(parents=True)
        invocation = "inv-" + name
        attempts, rows = [], []
        for episode_id in episode_ids:
            task = episode_id.split("/")[0]
            row_partition = None if population == "dry-run" else check_runs.task_partition(task)
            split = "dev" if population == "dry-run" else "heldout"
            self.episode(raw, episode_id, invocation, passed(episode_id), attempts, rows, row_partition, split)
        _jsonl(raw / "attempts.jsonl", attempts)
        _jsonl(raw / "rows.jsonl", rows)
        (raw / "run.json").write_text(json.dumps([self.record(invocation, population, partition, **(record_overrides or {}))]))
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


if __name__ == "__main__":
    unittest.main()
