"""Coding-ablation driver: admission, the study-runner cycle, release before the row, resume.

The driver runs as a child in its own process group (StudySession.begin requires
it, and one test SIGKILLs it). The deployment, journal, marker, pool lock and
runner.sh are the temporary stand-ins of bench/write-staleness/tests/test_study_runner.py;
the episode host is a small script. Nothing here touches the shared runner,
Docker, vLLM or the Forge task material.
"""
import contextlib
import hashlib
import importlib.util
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
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
for extra in (REPO / "bench" / "write-staleness", REPO / "bench" / "write-staleness" / "tests"):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

from test_study_runner import World, close_inherited_flocks  # noqa: E402

PY = sys.executable


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


driver = _load("coding_ablation_driver_under_test", REPO / "bench" / "coding" / "run_forge_tasks.py")
check_runs = driver.CHECKS


def setUpModule():
    close_inherited_flocks()


HOST = r"""
import json, os, sys, time
from pathlib import Path

spec = json.loads(Path(sys.argv[sys.argv.index("--spec") + 1]).read_text(encoding="utf-8"))
directory = Path(spec["episode_dir"])
episode = spec["episode_id"]
with (directory / "host-invocations.txt").open("a", encoding="utf-8") as handle:
    handle.write(episode + "\n")
if os.environ.get("KILL_EPISODE") == episode:
    time.sleep(300)
    raise SystemExit(0)
run = spec["run_id"]
if spec["profile"] == "E3" and os.environ.get("E3_SLEEP"):
    time.sleep(float(os.environ["E3_SLEEP"]))

def jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

jsonl(directory / "transcript.jsonl", [
    {"kind": "request", "call_id": run + ":1", "run_id": run},
    {"kind": "response", "call_id": run + ":1", "usage": {"input": 30, "output": 4}},
])
(directory / "checkpoint-usage.json").write_text(json.dumps({"used": {"modelCalls": 1, "toolCalls": 2}}))
verdict = "failed" if spec["profile"] == "E0" else "passed"
receipt = json.dumps({"kind": "operation_receipt", "runId": run, "tenantId": "coding-ablation", "sha256": "1" * 64})
(directory / "verification.json").write_text(json.dumps({"verdict": verdict, "receipt": receipt, "operation_id": "op-" + run, "reasons": []}))
(directory / "unknown-actions.json").write_text("[]")
if spec["profile"] == "E3":
    jsonl(directory / "reviewer" / "transcript.jsonl", [{"kind": "response", "call_id": run + ":review:1:1", "usage": {"input": 9, "output": 3}}])
    jsonl(directory / "reviewer" / "reviewer.jsonl", [{"kind": "invocation", "invocation": 1, "tool_calls": 1}])
released = {"workspace_id": spec["forge"]["workspace_id"], "epoch": 1}
result = {"episode_id": episode, "session_id": run, "status": "completed", "cause": None, "terminal": "finish",
          "released": released, "reviewer": None, "started_at": "s", "ended_at": "e", "wall_s": 0.1}
tmp = directory / "host-result.json.tmp"
tmp.write_text(json.dumps(result), encoding="utf-8")
os.replace(tmp, directory / "host-result.json")
"""

HARNESS = r"""
import importlib.util, json, sys
from pathlib import Path

root = Path(sys.argv[1])
cfg = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
spec = importlib.util.spec_from_file_location("run_forge_tasks_child", root / "bench" / "coding" / "run_forge_tasks.py")
driver = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = driver
spec.loader.exec_module(driver)
study = driver.STUDY
opts = driver.Options()
opts.host_command = [sys.executable, cfg["host"]]
opts.recover = None if cfg.get("recover") == "real" else (lambda paths: 0)
opts.out_roots = [cfg["out_root"]]
opts.frozen_script = Path(cfg["frozen_script"])
opts.model_info = {"revision": "rev-test", "vllm_version": "vllm-test"}
opts.host_measuring = Path(cfg["host_measuring"])
opts.a5_exclusive = Path(cfg["a5_exclusive"])
opts.uptime = lambda: "10.0 20.0"
opts.containers = lambda: 0
opts.readiness_s = 5
opts.stop_term_s = 3
opts.trial_timeout_s = cfg.get("trial_timeout_s", 30)
opts.forge_manifest = cfg["manifest"]
opts.forge_manifest_sha256 = cfg["manifest_sha256"]
opts.private_tests = cfg["private_tests"]
opts.database_stop = lambda name: None
opts.list_code_containers = lambda: []
item = cfg["paths"]
opts.paths = study.StudyPaths(deploy=item["deploy"], runner_json=item["runner_json"], runner_db=item["runner_db"],
                              deployed_binary=item["deployed_binary"], pool_lock=item["pool_lock"], marker=item["marker"],
                              runner_sh=item["runner_sh"], socket=item["socket"], use_rootlesskit=False)
binary = Path(cfg["build_binary"])
if cfg.get("measurement_deployed_sha256"):
    opts.measurement_deployed_sha256 = cfg["measurement_deployed_sha256"]

def build_runner(tree, out_dir):
    # Like study_runner.build_tree_runner: the binary lands in <out>/runner/holdfast-runner.
    import shutil
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    shutil.copyfile(binary, Path(out_dir) / "holdfast-runner")
    return binary, study.sha256_file(binary)

opts.build_runner = build_runner
opts.release_fn = lambda workspace: {"epoch": int(workspace.get("epoch") or 1)}
raise SystemExit(driver.main(cfg["argv"], opts))
"""


def _jsonl(path):
    path = Path(path)
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _arm_pool(world):
    doc = json.loads(world.config_path.read_text(encoding="utf-8"))
    doc["volume_slots"] = [{"id": "slot-001"}, {"id": "slot-002"}, {"id": "slot-003"}]
    world.config_path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
    world._config_bytes = world.config_path.read_bytes()
    world._config_mtime = world.config_path.stat().st_mtime_ns
    (world.state / "running").write_bytes(b"running\n")


def _paths(world):
    return {"deploy": str(world.deploy), "runner_json": str(world.config_path), "runner_db": str(world.db_path),
            "deployed_binary": str(world.binary), "pool_lock": str(world.lock_path), "marker": str(world.marker_path),
            "runner_sh": str(world.runner_sh), "socket": str(world.socket_path)}


def _reap_socket(path):
    peer = driver.STUDY.socket_peer(path)
    if peer:
        try:
            os.kill(peer, signal.SIGKILL)
        except ProcessLookupError:
            pass


def _wait(predicate, timeout):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


class _Case(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="hf-b33d-driver-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = self.tmp / "home"
        self.out_root = self.home / "Desktop" / "holdfast-data" / "eval" / "coding-ablation"
        self.out_root.mkdir(parents=True)
        self.host = self.tmp / "host.py"
        self.host.write_text(HOST, encoding="utf-8")
        self.harness = self.tmp / "harness.py"
        self.harness.write_text(HARNESS, encoding="utf-8")
        self.frozen = self.tmp / "frozen.sh"
        self.frozen.write_text("#!/bin/sh\nprintf 'frozen-listing\\n'\nexit 0\n", encoding="utf-8")
        self.frozen.chmod(0o755)
        self.manifest = self.tmp / "manifest.json"
        self.manifest.write_text('{"tasks": []}\n', encoding="utf-8")
        self.manifest_sha = hashlib.sha256(self.manifest.read_bytes()).hexdigest()
        self.measuring = self.tmp / "HOST-MEASURING"
        self.exclusive = self.tmp / "A5-EXCLUSIVE"

    def options(self, **overrides):
        opts = driver.Options()
        opts.host_command = [PY, str(self.host)]
        opts.recover = lambda paths: 0
        opts.out_roots = [str(self.tmp)]
        opts.frozen_script = self.frozen
        opts.model_info = {"revision": "rev-test", "vllm_version": "vllm-test"}
        opts.host_measuring = self.measuring
        opts.a5_exclusive = self.exclusive
        opts.uptime = lambda: "1.0"
        opts.containers = lambda: 0
        opts.forge_manifest = self.manifest
        opts.forge_manifest_sha256 = self.manifest_sha
        opts.database_stop = lambda name: None
        opts.list_code_containers = lambda: []
        for key, value in overrides.items():
            setattr(opts, key, value)
        return opts

    def spawn(self, world, argv, recover=None, env_extra=None, trial_timeout_s=30, measurement_deployed_sha256=None):
        cfg = {"argv": argv, "host": str(self.host), "out_root": str(self.tmp), "frozen_script": str(self.frozen),
               "host_measuring": str(self.measuring), "a5_exclusive": str(self.exclusive), "manifest": str(self.manifest),
               "manifest_sha256": self.manifest_sha, "private_tests": str(self.tmp / "private"), "paths": _paths(world),
               "build_binary": str(world.listener), "trial_timeout_s": trial_timeout_s,
               "measurement_deployed_sha256": measurement_deployed_sha256}
        if recover:
            cfg["recover"] = recover
        cfg_path = self.tmp / f"cfg-{time.monotonic_ns()}.json"
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
        env = os.environ.copy()
        env.pop("HOLDFAST_POOL_FD", None)
        env.update(env_extra or {})
        log_path = self.tmp / f"driver-{cfg_path.stem}.log"
        log = open(log_path, "wb")
        proc = subprocess.Popen([PY, str(self.harness), str(REPO), str(cfg_path)], start_new_session=True,
                                stdout=log, stderr=subprocess.STDOUT, env=env, cwd=str(REPO))
        proc.log_path, proc.log_handle, proc.socket_path = log_path, log, world.socket_path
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
        _reap_socket(proc.socket_path)
        if not proc.log_handle.closed:
            proc.log_handle.close()

    def tail(self, proc):
        return proc.log_path.read_text(encoding="utf-8", errors="replace")[-4000:]

    def run_child(self, world, argv, **kwargs):
        proc = self.spawn(world, argv, **kwargs)
        try:
            proc.wait(timeout=60)
        finally:
            self.stop(proc)
        self.assertEqual(proc.returncode, 0, self.tail(proc))
        return proc

    def check_root(self):
        root = self.tmp / "root"
        if not root.exists():
            (root / "bench" / "coding").mkdir(parents=True)
            shutil.copytree(REPO / "bench" / "coding" / "profiles", root / "bench" / "coding" / "profiles")
            (root / "runner" / "configs").mkdir(parents=True)
            fixtures = json.loads((REPO / "runner" / "configs" / "forge-fixtures.json").read_text(encoding="utf-8"))
            fixtures["forge"]["manifest_sha256"] = self.manifest_sha
            (root / "runner" / "configs" / "forge-fixtures.json").write_text(json.dumps(fixtures), encoding="utf-8")
        return root

    def checker(self, raw):
        root = self.check_root()
        old = os.environ.get("HOME")
        os.environ["HOME"] = str(self.home)
        try:
            summary = check_runs.summarize("all", "dry-run", [raw], out=check_runs.summary_path(root, "all", "dry-run"))
            with contextlib.redirect_stdout(io.StringIO()):
                problems = check_runs.check_runs(root, "all", "dry-run")
            # These runs use E0 and E3 only; the checker's coverage rule (all 8 dry-run episodes) is
            # tested in test_coding_ablation_checker.py, every other check applies here.
            problems = [problem for problem in problems if not problem.startswith("dry-run population ")]
        finally:
            if old is None:
                os.environ.pop("HOME", None)
            else:
                os.environ["HOME"] = old
        return summary, problems


DEV_ARGV = ["--split", "dev", "--profile", "E0,E3", "--partition", "all"]


class CycleTests(_Case):
    def test_episodes_release_before_rows_and_restore_the_shared_runner(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.out_root / "dry"
        self.run_child(world, DEV_ARGV + ["--out", str(out)])
        attempts = _jsonl(out / "attempts.jsonl")
        sequence = [(row["event"], row["episode_id"]) for row in attempts if row["event"] in ("prepare", "start", "released")]
        episodes = ["window-admission/E0", "window-admission/E3", "retry-header/E0", "retry-header/E3"]
        self.assertEqual(sequence, [(event, episode) for episode in episodes for event in ("prepare", "start", "released")])
        self.assertTrue(all(row["by"] == "driver" for row in attempts if row["event"] == "released"))
        rows = _jsonl(out / "rows.jsonl")
        self.assertEqual([row["episode_id"] for row in rows], episodes)
        self.assertEqual([row["verified"] for row in rows], ["failed", "passed", "failed", "passed"])
        self.assertEqual(rows[1]["model_calls"], {"root": 1, "compaction": 0, "reviewer": 1, "total": 2})
        self.assertEqual(rows[1]["tool_calls"], {"root": 2, "reviewer": 1, "total": 3})
        self.assertTrue(all(row["partition"] is None and row["split"] == "dev" and row["status"] == "completed" for row in rows))
        self.assertFalse(world.marker_path.exists())
        self.assertIn("cmd:stop", world.log_text())
        self.assertIn("cmd:start", world.log_text())
        self.assertTrue((world.state / "running").is_file())
        record, = json.loads((out / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(record["runner"]["modes"], ["plain"])
        self.assertEqual(record["runner"]["config_copy_sha256"]["plain"], check_runs.sha256_file(out / "runner" / "runner.plain.json"))
        self.assertEqual(record["route"], "qwen3-14b-awq")
        self.assertEqual(record["population"], "dry-run")
        self.assertEqual(record["reviewer"], check_runs.reviewer_block(REPO))
        self.assertEqual(record["frozen_code_sha256"], hashlib.sha256(b"frozen-listing\n").hexdigest())
        self.assertEqual(json.loads((out / "lease-baseline.json").read_text()), [["slot-001", "baseline-ws"]])
        # Review r1 R1-8: a dev run never reads or writes a lease baseline outside its --out.
        self.assertEqual(list((world.marker_path.parent / "coding-ablation").glob("**/lease-baseline.json"))
                         if (world.marker_path.parent / "coding-ablation").exists() else [], [])
        self.assertEqual(record["episode_timeout_s"], 30.0)
        self.assertEqual(record["runner"]["unreleased_leases"], [["slot-001", "baseline-ws"]])
        self.assertEqual(record["argv"], driver.public_argv(DEV_ARGV + ["--out", str(out)]))
        spec = json.loads((out / "episodes" / "window-admission" / "E3" / "episode-spec.json").read_text())
        self.assertEqual((spec["profile"], spec["split"], spec["model"]["route"]), ("E3", "dev", "qwen3-14b-awq"))
        self.assertTrue(spec["forge"]["database_name"].startswith("hfdev-b3-3d-code-"))
        self.assertEqual(spec["forge"]["private_tests"], str(self.tmp / "private" / "window-admission"))
        summary, problems = self.checker(out)
        self.assertEqual(problems, [])
        self.assertEqual(summary["profiles"]["E3"]["passed"], 2)
        self.assertEqual(summary["profiles"]["E0"]["passed"], 0)
        # A rerun on the same --out starts nothing and records a no-op invocation.
        self.run_child(world, DEV_ARGV + ["--out", str(out)])
        self.assertEqual(len([row for row in _jsonl(out / "attempts.jsonl") if row["event"] == "start"]), 4)
        first, noop = json.loads((out / "run.json").read_text(encoding="utf-8"))
        self.assertEqual(noop["runner"]["modes"], [])
        self.assertEqual(noop["runner"]["tree_binary_sha256"], first["runner"]["tree_binary_sha256"])
        self.assertEqual(self.checker(out)[1], [])

    def test_sigkill_during_an_episode_then_recover_and_resume(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.out_root / "killed"
        killed = "window-admission/E3"
        argv = DEV_ARGV + ["--out", str(out)]
        proc = self.spawn(world, argv, env_extra={"KILL_EPISODE": killed}, trial_timeout_s=600)
        try:
            invoked = out / "episodes" / "window-admission" / "E3" / "host-invocations.txt"
            # The host appends its episode id before it sleeps: the episode is running in a host.
            self.assertTrue(_wait(invoked.is_file, 40), self.tail(proc))
            self.assertTrue(any(row.get("event") == "start" and row.get("episode_id") == killed
                                for row in _jsonl(out / "attempts.jsonl")))
            self.assertIsNone(proc.poll(), self.tail(proc))
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=10)
        finally:
            self.stop(proc)
        self.assertTrue(world.marker_path.exists())
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = driver.STUDY.recover(world.paths, bound_s=2, readiness_s=5, stop_term_s=3)
        self.assertEqual(code, 0, buf.getvalue())
        self.assertFalse(world.marker_path.exists())
        self.assertTrue((world.state / "running").is_file())
        self.run_child(world, argv, recover="real", trial_timeout_s=600)
        attempts = _jsonl(out / "attempts.jsonl")
        starts = [row["episode_id"] for row in attempts if row["event"] == "start"]
        self.assertEqual(sorted(starts), sorted(["window-admission/E0", killed, "retry-header/E0", "retry-header/E3"]))
        reconciled = [row for row in attempts if row["event"] == "released" and row.get("by") == "reconcile"]
        self.assertEqual([(row["episode_id"], row["db_state"]) for row in reconciled], [(killed, "absent")])
        rows = {row["episode_id"]: row for row in _jsonl(out / "rows.jsonl")}
        self.assertEqual(len(rows), 4)
        self.assertEqual((rows[killed]["status"], rows[killed]["terminal"]), ("error", "closed_unfinished"))
        self.assertEqual(rows[killed]["verified"], "unverified")
        self.assertTrue(all(rows[e]["status"] == "completed" for e in rows if e != killed))
        self.assertEqual((out / "episodes" / "window-admission" / "E3" / "host-invocations.txt").read_text().splitlines(), [killed])
        self.assertTrue(any(row.get("kind") == "restart" for row in attempts if row["event"] == "deviation"))
        self.assertFalse(world.marker_path.exists())
        summary, problems = self.checker(out)
        self.assertEqual(problems, [])
        self.assertEqual(summary["retried"], [])
        self.assertEqual(summary["profiles"]["E3"]["errors"], 1)

    def test_open_prepare_still_leased_refuses_the_batch(self):
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.out_root / "leased"
        out.mkdir()
        (out / "run.json").write_text("[]\n")
        (out / "attempts.jsonl").write_text(json.dumps({"event": "prepare", "episode_id": "retry-header/E1", "trial_id": "retry-header/E1",
                                                        "workspace_id": "still-open", "tenant": "coding-ablation", "run_id": "r",
                                                        "invocation": "old", "ts": "t"}) + "\n")
        world.add_workspace("slot-002", "still-open", tenant="coding-ablation", run_id="r")
        proc = self.spawn(world, DEV_ARGV + ["--out", str(out)])
        try:
            proc.wait(timeout=30)
        finally:
            self.stop(proc)
        self.assertEqual(proc.returncode, 2, self.tail(proc))
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertIn("unreleased workspace still-open", admission["reason"])
        self.assertFalse(world.marker_path.exists())
        self.assertNotIn("cmd:stop", world.log_text())

    def test_batch_never_shortens_an_episode(self):
        # Review r1 R1-2: E3 episodes take 14 s, the fixed timeout is 16 s and a batch is 40 s. The
        # second E3 episode would only get a shortened timeout, so it is not started in that batch.
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        out = self.out_root / "window"
        argv = ["--split", "dev", "--profile", "E3", "--partition", "all", "--out", str(out), "--batch-seconds", "40"]
        self.run_child(world, argv, env_extra={"E3_SLEEP": "14"}, trial_timeout_s=16)
        rows = _jsonl(out / "rows.jsonl")
        self.assertEqual([(row["episode_id"], row["status"]) for row in rows], [("window-admission/E3", "completed")])
        limits = [row for row in _jsonl(out / "attempts.jsonl") if row.get("event") == "deviation" and row.get("kind") == "batch_limit"]
        self.assertEqual(len(limits), 1)
        self.assertIn("less than one full episode window", limits[0]["detail"])
        self.assertEqual(json.loads((out / "run.json").read_text())[0]["episode_timeout_s"], 16.0)
        self.run_child(world, argv, env_extra={"E3_SLEEP": "14"}, trial_timeout_s=16)
        rows = _jsonl(out / "rows.jsonl")
        self.assertEqual([(row["episode_id"], row["status"], row["terminal"]) for row in rows],
                         [("window-admission/E3", "completed", "finish"), ("retry-header/E3", "completed", "finish")])
        self.assertFalse(any("timed out" in str(row["cause"]) for row in rows))

    def test_held_out_admission_requires_the_measurement_runner_identity(self):
        # Review r1 R1-6 (phase-b5.md section 4.1): deployed binary eb9c79a8... and only slot-001 leased.
        world = World()
        self.addCleanup(world.close)
        _arm_pool(world)
        listing = self.tmp / "frozen-code.txt"
        listing.write_bytes(b"frozen-listing\n")
        argv = ["--split", "heldout", "--profile", "E0", "--partition", "1", "--frozen-code", str(listing)]

        def refused(out, **kwargs):
            proc = self.spawn(world, argv + ["--out", str(out)], **kwargs)
            try:
                proc.wait(timeout=30)
            finally:
                self.stop(proc)
            self.assertEqual(proc.returncode, 2, self.tail(proc))
            return _jsonl(out / "admissions.jsonl")[-1]["reason"]

        self.assertIn("deployed runner binary", refused(self.out_root / "h1"))
        deployed = check_runs.sha256_file(world.binary)
        world.add_workspace("slot-002", "other-ws", tenant="other", run_id="r")
        self.assertIn("is not only slot-001", refused(self.out_root / "h2", measurement_deployed_sha256=deployed))
        self.assertNotIn("cmd:stop", world.log_text())
        self.assertFalse(world.marker_path.exists())



class AdmissionTests(_Case):
    def refused(self, argv, **overrides):
        out = self.tmp / f"out-{time.monotonic_ns()}"
        with contextlib.redirect_stderr(io.StringIO()):
            code = driver.main(argv + ["--out", str(out)], self.options(**overrides))
        self.assertEqual(code, 2)
        admission = _jsonl(out / "admissions.jsonl")[-1]
        self.assertFalse(admission["ok"])
        self.assertFalse((out / "attempts.jsonl").exists())
        return admission["reason"]

    def test_scripted_model_is_refused_for_held_out_tasks(self):
        reason = self.refused(["--split", "heldout", "--profile", "E0", "--partition", "1", "--scripted-model", str(self.tmp / "s.json")])
        self.assertIn("scripted model refused", reason)

    def test_dev_run_refuses_held_out_and_registered_write_staleness_tasks(self):
        self.assertIn("held-out task subscriber-acks", self.refused(DEV_ARGV + ["--only", "subscriber-acks"]))
        self.assertIn("registered write-staleness task lease-fence", self.refused(DEV_ARGV + ["--only", "lease-fence"]))

    def test_held_out_run_needs_the_study_frozen_code_listing(self):
        missing = self.tmp / "absent-frozen-code.txt"
        reason = self.refused(["--split", "heldout", "--profile", "E1", "--partition", "2", "--frozen-code", str(missing)])
        self.assertIn("frozen code listing missing", reason)
        listing = self.tmp / "frozen-code.txt"
        listing.write_bytes(b"other listing\n")
        reason = self.refused(["--split", "heldout", "--profile", "E1", "--partition", "2", "--frozen-code", str(listing)])
        self.assertIn("differs", reason)

    def test_dirty_frozen_code_listing_and_active_markers_refuse(self):
        dirty = self.tmp / "dirty.sh"
        dirty.write_text("#!/bin/sh\nprintf 'x\\n'\nexit 1\n")
        dirty.chmod(0o755)
        self.assertIn("frozen-code-b.sh exited 1", self.refused(DEV_ARGV, frozen_script=dirty))
        self.exclusive.write_text("wp=A5.2b2\n")
        self.assertIn("A5-EXCLUSIVE is active", self.refused(DEV_ARGV))

    def test_forge_manifest_must_match_the_pinned_sha256(self):
        self.assertIn("forge manifest sha256", self.refused(DEV_ARGV, forge_manifest_sha256="0" * 64))

    def test_batch_shorter_than_one_episode_window_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            driver.main(DEV_ARGV + ["--out", str(self.tmp / "short"), "--batch-seconds", "20"], self.options(trial_timeout_s=16))
        self.assertEqual(raised.exception.code, 2)
        self.assertFalse((self.tmp / "short").exists())

    def test_published_argv(self):
        home = Path.home()
        argv = ["bench/coding/run_forge_tasks.py", "--out", str(home / "Desktop" / "holdfast-data" / "eval" / "coding-ablation" / "x"),
                "--summary", str(REPO / "docs" / "evidence" / "coding-ablation" / "dry-runs" / "summary.json"),
                f"--frozen-code={REPO / 'docs' / 'evidence' / 'coding-ablation' / 'frozen-code.txt'}", "--profile", "E0"]
        published = driver.public_argv(argv)
        self.assertEqual(published[2], "~/Desktop/holdfast-data/eval/coding-ablation/x")
        self.assertEqual(published[4], "docs/evidence/coding-ablation/dry-runs/summary.json")
        self.assertEqual(published[5], "--frozen-code=docs/evidence/coding-ablation/frozen-code.txt")
        self.assertEqual(published[6:], ["--profile", "E0"])

    def test_out_outside_the_study_directory_is_refused(self):
        opts = self.options(out_roots=[])
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(driver.main(DEV_ARGV + ["--out", str(self.tmp / "elsewhere")], opts), 2)
        self.assertFalse((self.tmp / "elsewhere").exists())


class SelectionTests(unittest.TestCase):
    def args(self, *argv):
        return driver._parser().parse_args(list(argv) + ["--out", "/tmp/x"])

    def test_partitions_follow_the_fixture_order(self):
        first = driver.select_episodes(self.args("--split", "heldout", "--profile", "E0", "--partition", "1"))
        self.assertEqual([e.task for e in first], list(check_runs.PARTITION_1))
        second = driver.select_episodes(self.args("--split", "heldout", "--profile", "E0,E1,E2,E3", "--partition", "2"))
        self.assertEqual(len(second), 40)
        self.assertEqual(second[0].episode_id, "terminal-usage/E0")
        self.assertEqual(second[-1].episode_id, "redirect-cycle/E3")
        fixtures = json.loads((REPO / "runner" / "configs" / "forge-fixtures.json").read_text())
        heldout = [task["task_id"] for task in fixtures["tasks"] if task["split"] == "heldout"]
        self.assertEqual(heldout, list(check_runs.PARTITION_1 + check_runs.PARTITION_2))

    def test_dev_split_is_the_two_dry_run_tasks(self):
        episodes = driver.select_episodes(self.args("--split", "dev", "--profile", "E2"))
        self.assertEqual([e.episode_id for e in episodes], ["window-admission/E2", "retry-header/E2"])
        with self.assertRaises(driver.Refusal):
            driver.select_episodes(self.args("--split", "dev", "--profile", "E2", "--partition", "1"))
        with self.assertRaises(driver.Refusal):
            driver.select_episodes(self.args("--split", "heldout", "--profile", "E2", "--partition", "all"))
        with self.assertRaises(driver.Refusal):
            driver.select_episodes(self.args("--split", "dev", "--profile", "E4"))
        with self.assertRaises(driver.Refusal):
            driver.select_episodes(self.args("--split", "dev", "--profile", "E1,E1"))

    def test_resume_skips_terminal_ids_and_this_invocations_starts(self):
        rows = [{"episode_id": "a/E0"}]
        attempts = [{"event": "start", "episode_id": "b/E0", "invocation": "inv"}, {"event": "start", "episode_id": "c/E0", "invocation": "old"}]
        self.assertEqual(driver.episodes_to_start(["a/E0", "b/E0", "c/E0", "c/E0"], rows, attempts, "inv"), ["c/E0"])

    def test_database_names(self):
        self.assertEqual(driver.code_database_name("0123456789abcdef"), "hfdev-b3-3d-code-0123456789ab")
        with self.assertRaises(ValueError):
            driver.code_database_name("short")


if __name__ == "__main__":
    unittest.main()
