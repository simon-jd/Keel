#!/usr/bin/env python3
"""Episode driver for the coding-ablation study (Forge tasks x E0-E3).

Run as ``/usr/bin/python3 -IB bench/coding/run_forge_tasks.py --split dev|heldout
--profile E0[,E1...] --partition 1|2 --out <dir>`` inside
``scripts/gpu_run.py --local-only --serve-model qwen3-14b-awq`` (GPU lock outside,
pool lock inside, per batch). The same ``--out`` resumes: an episode with a
terminal row is never started again, an episode started by a crashed invocation
is closed as an ``ERROR`` row once its workspace is released.

The shared runner is replaced and restored through the study-runner protocol of
phase-b5.md section 4.1, implemented once in bench/write-staleness/study_runner.py
(mode ``plain``). Generic driver helpers are reused from
bench/write-staleness/run_trials.py. Neither file is changed by this study.

The driver never reads held-out task material into the repository or into the
logs it publishes: the episode host reads the task's public Forge manifest entry
and the evaluator reads the trusted tests, both into the raw output directory.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import subprocess
import sys
import time
import traceback
import uuid
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
WRITE_STALENESS = REPO / "bench" / "write-staleness"
DESKTOP = Path.home() / "Desktop"
DATA_ROOT = Path(os.environ.get("HOLDFAST_DATA_ROOT", DESKTOP / "holdfast-data"))
EVAL_ROOT = DATA_ROOT / "eval" / "coding-ablation"
PRIVATE_TESTS = DATA_ROOT / "forge-private" / "tests"
FORGE_MANIFEST = Path(os.environ.get("HOLDFAST_FORGE_ROOT", DESKTOP / "mini claude code" / "forge")) / "evals" / "manifest.json"
PROFILE_DIR = REPO / "bench" / "coding" / "profiles"
FROZEN_CODE = REPO / "docs" / "evidence" / "coding-ablation" / "frozen-code.txt"
TENANT = "coding-ablation"
DATABASE_PREFIX = "hfdev-b3-3d-code-"
# One fixed timeout for every episode of every profile, recorded in run.json and preregistered by
# B3.3p (review r1 R1-2). phase-b5.md section 3 projects at most ~23 min for an E3 episode. An episode
# starts only when the batch still has this much time plus the host's SIGTERM grace and cleanup left,
# so the batch limit never shortens an episode.
EPISODE_TIMEOUT_S = 1800.0


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(name, None)
        raise
    return module


RT = _load(WRITE_STALENESS / "run_trials.py", "coding_ablation_run_trials")
STUDY = RT._modules()[1]
CHECKS = _load(HERE / "check_runs.py", "coding_ablation_check_runs")
Refusal = RT.Refusal
SetupDeadline = RT.SetupDeadline
WorkspaceUnreleased = RT.WorkspaceUnreleased
setup_until = RT.setup_until


class Options:
    """Stand-ins for tests. ``None`` selects the real path, command or file."""

    def __init__(self):
        self.host_command = None
        self.recover = None
        self.paths = None
        self.build_runner = None
        self.release_fn = None
        self.uptime = None
        self.containers = None
        self.host_measuring = None
        self.a5_exclusive = None
        self.frozen_script = None
        self.model_info = None
        self.out_roots = None
        self.trial_timeout_s = EPISODE_TIMEOUT_S
        # Deployed runner binary the held-out partitions require. None reads check_runs.py.
        self.measurement_deployed_sha256 = None
        self.host_term_grace_s = 30.0
        self.readiness_s = 30.0
        self.stop_term_s = 10.0
        self.host_env = None
        self.git_sha = None
        self.image = None
        self.forge_manifest = None
        # Pinned manifest sha256. None reads runner/configs/forge-fixtures.json.
        self.forge_manifest_sha256 = None
        self.private_tests = None
        self.database_stop = None
        self.list_code_containers = None


class Episode:
    def __init__(self, task, profile, split):
        self.task = task
        self.profile = profile
        self.split = split
        self.episode_id = f"{task}/{profile}"


def _population(args):
    return "dry-run" if args.split == "dev" else "registered"


def episode_window(options, batch_s):
    """(timeout, grace, cleanup, need): need = the batch time one episode may use from its start."""
    timeout = float(options.trial_timeout_s)
    grace = min(options.host_term_grace_s, batch_s * 0.1)
    cleanup = min(45.0, batch_s * 0.15)
    return timeout, grace, cleanup, timeout + grace + cleanup


def public_argv(argv):
    """argv as published: paths in this checkout repository-relative, other paths under HOME as ~/..."""
    home = Path.home().resolve()
    repo = REPO.resolve()
    published = []
    for arg in argv:
        text = str(arg)
        prefix, value = "", text
        if text.startswith("--") and "=" in text:
            prefix, value = text.split("=", 1)
            prefix += "="
        if value.startswith("/"):
            path = Path(value).resolve()
            for base, shown in ((repo, None), (home, "~")):
                try:
                    relative = path.relative_to(base).as_posix()
                except ValueError:
                    continue
                value = relative if shown is None else f"{shown}/{relative}"
                break
        published.append(prefix + value)
    return published


def _fixtures():
    return json.loads((REPO / "runner" / "configs" / "forge-fixtures.json").read_text(encoding="utf-8"))


def _parsed_only(args):
    if not args.only:
        return None
    found = [part.strip() for part in args.only.split(",") if part.strip()]
    if not found:
        raise Refusal("empty --only")
    seen = []
    for task in found:
        if task in seen:
            raise Refusal(f"duplicate task in --only: {task}")
        seen.append(task)
    return found


def _profiles_requested(args):
    names = [part.strip() for part in str(args.profile).split(",") if part.strip()]
    bad = [name for name in names if name not in CHECKS.PROFILES]
    if not names or bad or len(set(names)) != len(names):
        raise Refusal(f"unknown or repeated profile: {args.profile}")
    return names


def select_episodes(args):
    """Episodes of this invocation, in task order then profile order."""
    profiles = _profiles_requested(args)
    only = _parsed_only(args)
    splits = {task["task_id"]: task.get("split") for task in _fixtures()["tasks"]}
    if args.split == "dev":
        if args.partition != "all":
            raise Refusal("a dev dry run uses --partition all")
        tasks = list(CHECKS.DRY_TASKS)
        for task in only or []:
            refusal = CHECKS.dry_run_refusal(task)
            if refusal:
                raise Refusal(refusal)
    else:
        if args.partition not in ("1", "2"):
            raise Refusal("a held-out run names --partition 1 or 2")
        if args.scripted_model:
            raise Refusal("scripted model refused with --split heldout")
        tasks = list(CHECKS.registered_tasks(args.partition))
        for task in only or []:
            if task not in tasks:
                raise Refusal(f"task {task} is not in partition {args.partition}")
    if only is not None:
        tasks = [task for task in tasks if task in only]
    for task in tasks:
        if splits.get(task) != args.split:
            raise Refusal(f"task {task} is not a {args.split} task in forge-fixtures.json")
    return [Episode(task, profile, args.split) for task in tasks for profile in profiles]


def _profile_shas():
    found = {}
    for name in CHECKS.PROFILES:
        path = PROFILE_DIR / f"{name}.json"
        if not path.is_file():
            raise Refusal(f"profile missing: {path}")
        found[name] = STUDY.sha256_file(path)
    return found


def _reviewer_block():
    block = CHECKS.reviewer_block(REPO)
    if block is None:
        raise Refusal("E3.json has no reviewer block")
    return block


def _forge_manifest(options):
    path = Path(options.forge_manifest) if options.forge_manifest else FORGE_MANIFEST
    pinned = options.forge_manifest_sha256 or CHECKS.forge_manifest_sha256(REPO)
    if not path.is_file():
        raise Refusal(f"forge manifest missing: {path}")
    digest = STUDY.sha256_file(path)
    if digest != pinned:
        raise Refusal(f"forge manifest sha256 {digest} != pinned {pinned}")
    return path, digest


def episodes_to_start(episode_ids, rows, attempts, invocation=None):
    """Ids without a terminal row, once each. A start by ``invocation`` also blocks a second start."""
    done = {row.get("episode_id") for row in rows if isinstance(row, dict) and row.get("episode_id")}
    if invocation is not None:
        for record in attempts:
            if (isinstance(record, dict) and record.get("event") == "start"
                    and record.get("invocation") == invocation and record.get("episode_id")):
                done.add(record["episode_id"])
    pending, seen = [], set()
    for episode in episode_ids:
        if episode in done or episode in seen:
            continue
        seen.add(episode)
        pending.append(episode)
    return pending


def unreleased(attempts):
    released = {record.get("workspace_id") for record in attempts if record.get("event") == "released"}
    return [record for record in attempts if record.get("event") == "prepare" and record.get("workspace_id") not in released]


def _reconcile_unreleased(out, db_path, invocation):
    """Append reconcile releases, or refuse while a prepared workspace is still open."""
    open_rows = unreleased(RT._read_jsonl(out / "attempts.jsonl"))
    resolved = []
    for record in open_rows:
        state = RT._db_workspace(db_path, record.get("workspace_id"))
        if state["open"]:
            raise Refusal(f"unreleased workspace {record.get('workspace_id')} after recover for {record.get('episode_id')}")
        resolved.append((record, state))
    for record, state in resolved:
        STUDY.append_jsonl(out / "attempts.jsonl", {
            "event": "released", "episode_id": record.get("episode_id"), "trial_id": record.get("episode_id"),
            "workspace_id": record.get("workspace_id"), "epoch": state["epoch"], "invocation": invocation,
            "ts": STUDY.utc_now(), "by": "reconcile", "db_state": state["db_state"],
        })


def code_database_name(workspace_id):
    slug = "".join(char for char in str(workspace_id).lower() if char.isalnum())[:12]
    if len(slug) != 12:
        raise ValueError(f"cannot derive a database name from {workspace_id!r}")
    return DATABASE_PREFIX + slug


def _valid_database(name):
    return isinstance(name, str) and name.startswith(DATABASE_PREFIX) and len(name) == len(DATABASE_PREFIX) + 12 \
        and name[len(DATABASE_PREFIX):].isalnum() and name[len(DATABASE_PREFIX):] == name[len(DATABASE_PREFIX):].lower()


def _stop_code_database(options, name, log_path):
    """Stop one episode Postgres container. Idempotent. A failure is logged, never raised."""
    try:
        if not _valid_database(name):
            raise ValueError(f"refusing to stop {name!r}")
        if options.database_stop is not None:
            options.database_stop(name)
            return
        stack = _load(REPO / "bench" / "saas-long" / "stack.py", "coding_ablation_stack")
        stack.Database(name).stop()
    except SetupDeadline:
        raise
    except Exception as exc:
        message = f"database stop failed: {name}: {exc}\n"
        print(message, file=sys.stderr, end="", flush=True)
        if log_path is not None:
            try:
                with open(log_path, "ab") as handle:
                    handle.write(message.encode())
            except OSError:
                pass


def _list_code_containers(options):
    if options.list_code_containers is not None:
        return [str(name) for name in options.list_code_containers()]
    completed = subprocess.run(
        ["docker", "ps", "-a", "--filter", f"name=^/{DATABASE_PREFIX}", "--filter", "label=project=holdfast",
         "--format", "{{.Names}}"], check=False, capture_output=True, text=True)
    return [line.strip() for line in (completed.stdout or "").splitlines() if line.strip().startswith(DATABASE_PREFIX)]


def _stop_leftover_databases(options, checks):
    names = [name for name in _list_code_containers(options) if _valid_database(name)]
    for index, name in enumerate(names):
        try:
            _stop_code_database(options, name, None)
        except SetupDeadline:
            checks["pending_database_stops"] = names[index:]
            raise


def _admit(args, options, out, checks, invocation, setup_deadline):
    """Admission. Locks taken here are closed again if this raises."""
    lock_fd = None
    driver_fd = None
    try:
        _parsed_only(args)
        if args.scripted_model and args.split == "heldout":
            raise Refusal("scripted model refused with --split heldout")
        marker = RT._active_marker(options, checks)
        if marker:
            raise Refusal(f"{marker} is active")
        with setup_until(setup_deadline):
            checks["uptime"] = RT._uptime(options)
            checks["containers"] = RT._containers(options)
            script = options.frozen_script or (REPO / "bench" / "frozen-code-b.sh")
            code, stdout = RT._run_frozen(script, REPO)
        checks["frozen_code"] = "clean" if code == 0 else "dirty"
        checks["frozen_code_sha256"] = CHECKS.sha256_bytes(stdout)
        expected_path = Path(args.frozen_code) if args.frozen_code else (FROZEN_CODE if args.split == "heldout" else None)
        if expected_path is not None:
            if not expected_path.is_file():
                checks["frozen_code_match"] = False
                raise Refusal(f"frozen code listing missing: {expected_path}")
            checks["frozen_code_match"] = stdout == expected_path.read_bytes()
            if not checks["frozen_code_match"]:
                raise Refusal("frozen-code output differs from the study's frozen-code.txt")
        else:
            checks["frozen_code_match"] = None
        if code != 0:
            raise Refusal(f"frozen-code-b.sh exited {code}")
        episodes = select_episodes(args)
        manifest_path, manifest_sha = _forge_manifest(options)
        checks["forge_manifest_sha256"] = manifest_sha
        paths = options.paths if options.paths is not None else STUDY.StudyPaths()
        recover = options.recover if options.recover is not None else STUDY.recover
        if paths.marker.exists():
            recover_code = int(recover(paths))
        else:
            with setup_until(setup_deadline):
                recover_code = int(recover(paths))
        checks["recover"] = recover_code
        if recover_code != 0:
            raise Refusal(f"recover exited {recover_code}")
        pool = STUDY._load_pool_lock()
        lock_fd = pool.acquire(Path(paths.pool_lock), os.environ.get("HOLDFAST_POOL_FD"))
        if Path(paths.marker).exists():
            checks["marker"] = "present"
            raise Refusal("study marker present after taking pool.lock")
        checks["marker"] = "absent"
        driver_fd = RT._lock_driver(out)
        with setup_until(setup_deadline):
            running = STUDY.runner_status_running(paths)
        checks["runner_status"] = "running" if running else "stopped"
        if not running:
            raise Refusal("runner.sh status is not running")
        leases = STUDY.read_leases(paths.runner_db)
        free = RT._free_slots(paths.runner_json, leases)
        checks["free_slots"] = free
        if not any(slot != "slot-001" for slot in free):
            raise Refusal("no free pool slot besides slot-001")
        _reconcile_unreleased(out, paths.runner_db, invocation)
        checks["lease_set"] = leases
        if args.split == "heldout":
            # phase-b5.md section 4.1: measurement packages need the recorded deployed binary and only slot-001.
            deployed = STUDY.sha256_file(paths.deployed_binary)
            want = options.measurement_deployed_sha256 or CHECKS.MEASUREMENT_DEPLOYED_SHA256
            checks["deployed_binary_sha256"] = deployed
            if deployed != want:
                raise Refusal(f"deployed runner binary {deployed} != {want}")
            if sorted(str(lease[0]) for lease in leases) != CHECKS.MEASUREMENT_LEASE_SLOTS:
                raise Refusal(f"unreleased lease set {leases} is not only slot-001")
        baseline = out / "lease-baseline.json"
        # The cross-directory baseline only ties the registered partitions together. A dry run (and the real
        # SIGKILL test, which runs --split dev) uses its own --out baseline only (review r1 R1-8).
        shared = (paths.marker.parent / "coding-ablation" / "registered" / "lease-baseline.json"
                  if args.split == "heldout" else None)
        for path in (baseline, shared):
            if path is not None and path.is_file() and json.loads(path.read_text()) != leases:
                checks["leases"] = "differ"
                raise Refusal("lease set differs from lease-baseline.json")
        checks["leases"] = "match" if (shared or baseline).exists() else "recorded"
        for path in (shared, baseline):
            if path is not None and not path.exists():
                path.parent.mkdir(parents=True, exist_ok=True)
                STUDY.atomic_write(path, (json.dumps(leases) + "\n").encode())
        with setup_until(setup_deadline):
            _stop_leftover_databases(options, checks)
        return episodes, manifest_path, manifest_sha, code == 0, lock_fd, driver_fd, paths
    except Exception:
        RT._close_quiet(driver_fd)
        RT._close_quiet(lock_fd)
        raise


def _host_command(options):
    if options.host_command:
        return list(options.host_command)
    return [str(REPO / "node_modules" / ".bin" / "tsx"), str(REPO / "workloads" / "coding" / "study" / "forgeTask.ts")]


def _model_block(args, route):
    script = str(Path(args.scripted_model).resolve()) if args.scripted_model else None
    return {
        "kind": "scripted" if script else "served",
        "route": route,
        "base_url": os.environ.get("OPENAI_BASE_URL", RT.SERVED_BASE),
        "model": "keel-local",
        "token_file": os.environ.get("HOLDFAST_VLLM_TOKEN_FILE") or None,
        "temperature": 0,
        "seed": 0,
        "script": script,
    }


def _gate(args):
    if args.gate_file is None and args.gate_before is None:
        return None
    if not args.gate_file or not args.gate_before or not args.scripted_model:
        raise Refusal("--gate-file and --gate-before need each other and --scripted-model")
    return {"file": str(Path(args.gate_file).resolve()), "before": str(args.gate_before)}


def _write_spec(episode, args, options, profiles, episode_dir, run_id, workspace_id, route, paths, manifest_path, manifest_sha):
    private = Path(options.private_tests) if options.private_tests else PRIVATE_TESTS
    spec = {
        "episode_id": episode.episode_id,
        "task": episode.task,
        "profile": episode.profile,
        "split": episode.split,
        "run_id": run_id,
        "episode_dir": str(episode_dir.resolve()),
        "profile_path": str((PROFILE_DIR / f"{episode.profile}.json").resolve()),
        "profile_sha256": profiles[episode.profile],
        "model": _model_block(args, route),
        "budget": dict(CHECKS.BUDGET),
        "forge": {
            "task_id": episode.task,
            "workspace_id": workspace_id,
            "tenant": TENANT,
            "socket": str(STUDY.socket_of(paths)),
            "runner_json": str(paths.runner_json),
            "fixtures": str((REPO / "runner" / "configs" / "forge-fixtures.json").resolve()),
            "private_tests": str(private / episode.task),
            "manifest": str(Path(manifest_path).resolve()),
            "manifest_sha256": manifest_sha,
            "database_name": code_database_name(workspace_id),
        },
        "gate": _gate(args),
    }
    STUDY.atomic_write(episode_dir / "episode-spec.json", (json.dumps(spec, indent=2) + "\n").encode())
    return spec


def _row(episode, partition, profiles, invocation, status, cause, terminal, session_id, scored, wall_s, host_status, started_at, ended_at):
    row = {
        "episode_id": episode.episode_id,
        "task": episode.task,
        "profile": episode.profile,
        "split": episode.split,
        "partition": partition,
        "status": status,
        "cause": cause,
        "terminal": terminal,
        "session_id": session_id,
        "episode_dir": f"episodes/{episode.task}/{episode.profile}",
        "profile_sha256": profiles[episode.profile],
        "invocation": invocation,
        "started_at": started_at,
        "ended_at": ended_at,
        "wall_s": wall_s,
        "host_status": host_status,
    }
    row.update({key: scored[key] for key in CHECKS.SCORED_KEYS})
    return row


def _append_row(out, rows, row):
    STUDY.append_jsonl(out / "rows.jsonl", row)
    rows.append(row)


def _partition(args, episode):
    return CHECKS.task_partition(episode.task) if args.split == "heldout" else None


def _run_episode(episode, args, options, out, paths, profiles, invocation, attempts, rows, route, timeout, grace, manifest):
    episode_dir = out / "episodes" / episode.task / episode.profile
    episode_dir.mkdir(parents=True, exist_ok=True)
    run_id = str(uuid.uuid4())
    workspace_id = uuid.uuid4().hex
    _write_spec(episode, args, options, profiles, episode_dir, run_id, workspace_id, route, paths, *manifest)
    prepare = {"event": "prepare", "episode_id": episode.episode_id, "trial_id": episode.episode_id,
               "workspace_id": workspace_id, "tenant": TENANT, "run_id": run_id, "invocation": invocation, "ts": STUDY.utc_now()}
    STUDY.append_jsonl(out / "attempts.jsonl", prepare)
    attempts.append(prepare)
    attempt = 1 + sum(1 for record in attempts if record.get("event") == "start" and record.get("episode_id") == episode.episode_id)
    start = {"event": "start", "episode_id": episode.episode_id, "attempt": attempt, "invocation": invocation,
             "ts": STUDY.utc_now(), "pid": os.getpid()}
    STUDY.append_jsonl(out / "attempts.jsonl", start)
    attempts.append(start)
    began = time.monotonic()
    kind, code = RT._run_host(_host_command(options), episode_dir / "episode-spec.json", episode_dir / "host.log",
                              timeout, RT._host_env(options), grace)
    observation = {"event": "host_exit", "episode_id": episode.episode_id, "kind": kind, "code": code,
                   "wall_s": time.monotonic() - began, "invocation": invocation, "ts": STUDY.utc_now()}
    STUDY.append_jsonl(out / "attempts.jsonl", observation)
    attempts.append(observation)
    _stop_code_database(options, code_database_name(workspace_id), episode_dir / "host.log")
    result = RT._load_optional_json(episode_dir / "host-result.json")
    epoch = RT._ensure_released(options, paths, result, workspace_id, TENANT, run_id)
    released = {"event": "released", "episode_id": episode.episode_id, "trial_id": episode.episode_id,
                "workspace_id": workspace_id, "epoch": epoch, "invocation": invocation, "ts": STUDY.utc_now(), "by": "driver"}
    STUDY.append_jsonl(out / "attempts.jsonl", released)
    attempts.append(released)
    status, cause, terminal = CHECKS.driver_outcome(kind, code, result)
    host_status = result.get("status") if isinstance(result, dict) and result.get("status") in CHECKS.STATUSES else None
    row = _row(episode, _partition(args, episode), profiles, invocation, status, cause, terminal, run_id,
               CHECKS.score_episode(episode_dir), observation["wall_s"], host_status, start["ts"], STUDY.utc_now())
    _append_row(out, rows, row)


def _close_unfinished(out, invocation, attempts, rows, records):
    done = {row.get("episode_id") for row in rows}
    seen, known = [], set()
    for record in attempts:
        if record.get("event") == "start" and record.get("episode_id") not in known:
            known.add(record["episode_id"])
            seen.append(record)
    for start in seen:
        episode_id = start["episode_id"]
        if episode_id in done:
            continue
        parsed = CHECKS.parse_episode(episode_id)
        if parsed is None:
            raise Refusal(f"attempts.jsonl names an invalid episode {episode_id!r}")
        task, profile = parsed
        execution = records.get(start.get("invocation"), {})
        split = execution.get("split") or ("dev" if task in CHECKS.DRY_TASKS else "heldout")
        episode = Episode(task, profile, split)
        episode_dir = out / "episodes" / task / profile
        episode_dir.mkdir(parents=True, exist_ok=True)
        now = STUDY.utc_now()
        STUDY.append_jsonl(out / "attempts.jsonl", {"event": "deviation", "kind": "closed_unfinished",
                                                    "episode_id": episode_id, "detail": CHECKS.CLOSED_CAUSE,
                                                    "invocation": invocation, "ts": now})
        spec = RT._load_optional_json(episode_dir / "episode-spec.json") or {}
        observation = CHECKS.host_exit_of(attempts, episode_id, start.get("invocation"))
        host = RT._load_optional_json(episode_dir / "host-result.json")
        host_status = host.get("status") if isinstance(host, dict) and host.get("status") in CHECKS.STATUSES else None
        partition = CHECKS.task_partition(task) if split == "heldout" else None
        profiles = execution.get("profile_sha256") or {}
        row = _row(episode, partition, {profile: profiles.get(profile)}, start.get("invocation"), "error", CHECKS.CLOSED_CAUSE,
                   "closed_unfinished", spec.get("run_id"), CHECKS.score_episode(episode_dir),
                   observation.get("wall_s") if observation else None, host_status, start.get("ts", now), now)
        _append_row(out, rows, row)


def _note(out, invocation, kind, detail):
    STUDY.append_jsonl(out / "attempts.jsonl", {"event": "deviation", "kind": kind, "detail": detail,
                                                "invocation": invocation, "ts": STUDY.utc_now()})


def _run_pending(pending, args, options, state, paths, profiles, invocation, attempts, rows, route, batch_s, started, manifest, on_first):
    deadline = started + batch_s
    timeout, grace, cleanup, need = episode_window(options, batch_s)
    for episode in pending:
        if deadline - time.monotonic() < need:
            _note(state.out, invocation, "batch_limit",
                  f"less than one full episode window ({need:.1f} s = timeout {timeout:.1f} + grace {grace:.1f} + cleanup "
                  f"{cleanup:.1f}) left in the batch; remaining episodes were not started")
            return
        rows_now = RT._read_jsonl(state.out / "rows.jsonl")
        attempts_now = RT._read_jsonl(state.out / "attempts.jsonl")
        if episode.episode_id not in episodes_to_start([episode.episode_id], rows_now, attempts_now, invocation):
            continue
        marker = RT._active_marker(options, {})
        if marker:
            _note(state.out, invocation, "batch_yield", marker)
            return
        on_first()
        if deadline - time.monotonic() < need:
            _note(state.out, invocation, "batch_limit",
                  f"less than one full episode window ({need:.1f} s) left after starting the runner; remaining episodes were not started")
            return
        _run_episode(episode, args, options, state.out, paths, profiles, invocation, attempts, rows, route, timeout, grace, manifest)


def _execute(args, stored_argv, options, state, started):
    out = Path(args.out)
    roots = [EVAL_ROOT, *(options.out_roots or [])]
    if not any(RT._within(out, root) for root in roots):
        print("refusing --out outside ~/Desktop/holdfast-data/eval/coding-ablation", file=sys.stderr)
        state.exit_code = 2
        return
    out.mkdir(parents=True, exist_ok=True)
    state.out = out
    state.summary = args.summary
    state.partition = args.partition
    state.population = _population(args)
    try:
        RT._read_jsonl(out / "attempts.jsonl", recover_tail=True)
        RT._read_jsonl(out / "rows.jsonl", recover_tail=True)
    except Refusal as exc:
        print(exc.reason, file=sys.stderr)
        state.exit_code = 2
        return
    invocation = uuid.uuid4().hex
    state.invocation = invocation
    setup_deadline = started + args.batch_seconds - min(45.0, args.batch_seconds * 0.15)
    checks = {}
    reason = None
    try:
        episodes, manifest_path, manifest_sha, frozen_clean, lock_fd, driver_fd, paths = _admit(
            args, options, out, checks, invocation, setup_deadline)
    except SetupDeadline:
        STUDY.append_jsonl(out / "admissions.jsonl", {"invocation": invocation, "ts": STUDY.utc_now(), "ok": False,
                                                       "checks": checks, "reason": "batch limit during preparation"})
        raise
    except Refusal as exc:
        reason = exc.reason
    except Exception as exc:
        reason = f"{type(exc).__name__}: {exc}"
    if reason is not None:
        STUDY.append_jsonl(out / "admissions.jsonl", {"invocation": invocation, "ts": STUDY.utc_now(), "ok": False,
                                                       "checks": checks, "reason": reason})
        print(reason, file=sys.stderr)
        state.exit_code = 2
        return
    state.lock_fd = lock_fd
    state.driver_fd = driver_fd
    STUDY.append_jsonl(out / "admissions.jsonl", {"invocation": invocation, "ts": STUDY.utc_now(), "ok": True, "checks": checks})
    route = "scripted" if args.scripted_model else CHECKS.ROUTE
    with setup_until(setup_deadline):
        revision, vllm_version = RT._model_facts(REPO, route, options)
        git_sha = RT._git_sha(REPO, options)
    profiles = _profile_shas()
    records = RT._read_runs(out / "run.json")
    attempts = RT._read_jsonl(out / "attempts.jsonl")
    restart = bool(records or attempts)
    record = {
        "invocation": invocation,
        "started_at": STUDY.utc_now(),
        "ended_at": None,
        "git_sha": git_sha,
        "argv": public_argv(stored_argv),
        "split": args.split,
        "partition": args.partition,
        "population": _population(args),
        "profiles_requested": _profiles_requested(args),
        "profile_sha256": profiles,
        "route": route,
        "model_revision": revision,
        "vllm_version": vllm_version,
        "vllm_version_source": "supplied" if (options.model_info or {}).get("vllm_version") else "local vLLM distribution METADATA",
        "sampling": dict(CHECKS.SAMPLING),
        "budget": dict(CHECKS.BUDGET),
        "reviewer": _reviewer_block(),
        "forge_manifest_sha256": manifest_sha,
        "frozen_code_sha256": checks["frozen_code_sha256"],
        "frozen_code_clean": frozen_clean,
        "checker_sha256": CHECKS.checker_sha256(),
        "episode_timeout_s": float(options.trial_timeout_s),
        "host_load": {"uptime": checks.get("uptime"), "containers": checks.get("containers")},
        "runner": None,
    }
    with setup_until(setup_deadline):
        if options.build_runner is not None:
            binary, digest = options.build_runner(REPO, out / "runner")
        else:
            binary, digest = STUDY.build_tree_runner(REPO, out / "runner")
    record["runner"] = {
        "tree_binary_sha256": digest,
        "modes": [],
        "config_copy_sha256": {},
        "shared_runner_json_sha256": STUDY.sha256_file(paths.runner_json),
        "deployed_binary_sha256": STUDY.sha256_file(paths.deployed_binary),
        "unreleased_leases": checks.get("lease_set"),
        "image": options.image or _fixtures()["image"]["reference"],
    }
    records.append(record)
    state.record = record
    state.records = records
    RT._write_runs(out / "run.json", records)
    if restart:
        _note(out, invocation, "restart", "driver restarted on the same output directory")
    rows = RT._read_jsonl(out / "rows.jsonl")
    _close_unfinished(out, invocation, attempts, rows, {r["invocation"]: r for r in records})
    by_id = {episode.episode_id: episode for episode in episodes}
    pending = [by_id[episode] for episode in episodes_to_start(list(by_id), rows, attempts, invocation)]
    if not pending:
        state.exit_code = 0
        return
    if time.monotonic() >= setup_deadline:
        _note(out, invocation, "batch_limit", "batch-seconds elapsed; remaining episodes were not started")
        state.exit_code = 0
        return
    session = STUDY.StudySession(paths, readiness_s=options.readiness_s, stop_term_s=options.stop_term_s)
    state.session = session
    try:
        with setup_until(setup_deadline):
            session.begin(out, binary, state.lock_fd)
    except Exception:
        if session._lock_fd is not None:
            state.begun = True
        raise
    state.begun = True
    current = {"started": False}

    def on_first():
        if current["started"]:
            return
        with setup_until(setup_deadline):
            session.start("plain")
        record["runner"]["modes"].append("plain")
        record["runner"]["config_copy_sha256"]["plain"] = STUDY.sha256_file(out / "runner" / "runner.plain.json")
        RT._write_runs(out / "run.json", records)
        current["started"] = True

    _run_pending(pending, args, options, state, paths, profiles, invocation, attempts, rows, route,
                 args.batch_seconds, started, (manifest_path, manifest_sha), on_first)
    state.exit_code = 0


class _State:
    def __init__(self):
        self.exit_code = 1
        self.lock_fd = None
        self.driver_fd = None
        self.record = None
        self.records = []
        self.session = None
        self.begun = False
        self.out = None
        self.summary = None
        self.partition = None
        self.population = None
        self.invocation = None
        self.cleaned = False
        self.unreleased = False


def _cleanup(state):
    if state.cleaned:
        return
    state.cleaned = True
    if state.begun and state.session is not None:
        try:
            if state.unreleased:
                state.session.stop_runner()
            else:
                state.session.finish()
        except Exception:
            traceback.print_exc()
            state.exit_code = 1
        state.begun = False
    try:
        if state.record is not None:
            state.record["ended_at"] = STUDY.utc_now()
            RT._write_runs(state.out / "run.json", state.records)
        if state.exit_code == 0 and state.summary and state.out is not None:
            CHECKS.summarize(state.partition, state.population, [str(state.out)], out=state.summary)
    finally:
        RT._close_quiet(state.driver_fd)
        RT._close_quiet(state.lock_fd)
        state.driver_fd = state.lock_fd = None


def _workspaces_unreleased(state):
    """True when a prepare has no released record. An unreadable log fails closed."""
    if state.out is None:
        return False
    path = Path(state.out) / "attempts.jsonl"
    if not path.is_file():
        return False
    try:
        records = RT._read_jsonl(path)
    except (OSError, ValueError, Refusal) as exc:
        print(f"attempts.jsonl unreadable ({path}): {exc}", file=sys.stderr)
        return True
    return bool(unreleased(records))


def _drive(args, stored_argv, options, started):
    state = _State()
    try:
        try:
            _execute(args, stored_argv, options, state, started)
        except SetupDeadline:
            if state.driver_fd is None and state.out is not None:
                state.driver_fd = RT._lock_driver(state.out)
            if state.out is not None:
                _note(state.out, state.invocation, "batch_limit", "batch limit during preparation")
            state.exit_code = 0
        except WorkspaceUnreleased as exc:
            print(str(exc), file=sys.stderr)
            state.exit_code = 1
            state.unreleased = True
        except Exception:
            traceback.print_exc()
            state.exit_code = 1
            if _workspaces_unreleased(state):
                state.unreleased = True
        except KeyboardInterrupt:
            state.exit_code = 1
            if _workspaces_unreleased(state):
                state.unreleased = True
            raise
    finally:
        _cleanup(state)
    return state.exit_code


def _parser():
    parser = argparse.ArgumentParser(prog="run_forge_tasks.py",
                                     description="Run coding-ablation episodes into an output directory. The same --out resumes.")
    parser.add_argument("--split", required=True, choices=("dev", "heldout"))
    parser.add_argument("--profile", required=True, help="E0, E1, E2, E3 or a comma-separated list")
    parser.add_argument("--partition", default="all", choices=("1", "2", "all"))
    parser.add_argument("--out", required=True)
    parser.add_argument("--only", default=None, help="Comma-separated task ids")
    parser.add_argument("--frozen-code", default=None, help="Expected bench/frozen-code-b.sh output (held-out default: the study's frozen-code.txt)")
    parser.add_argument("--batch-seconds", type=float, default=3500)
    parser.add_argument("--scripted-model", default=None, help="Test-only scripted model file (dev split only)")
    parser.add_argument("--gate-file", default=None, help="With --scripted-model, a file the host waits for")
    parser.add_argument("--gate-before", default=None, help="Scripted turn point that waits for --gate-file")
    parser.add_argument("--summary", default=None, help="Write summary.json here when the invocation ends cleanly")
    return parser


def main(argv=None, options=None):
    started = time.monotonic()
    options = options or Options()
    parser = _parser()
    args = parser.parse_args(argv)
    if not 0 < args.batch_seconds <= 3500:
        parser.error("--batch-seconds must be positive and at most 3500")
    need = episode_window(options, args.batch_seconds)[3]
    if args.batch_seconds < need:
        parser.error(f"--batch-seconds {args.batch_seconds:g} is shorter than one episode window ({need:.1f} s)")
    return _drive(args, sys.argv if argv is None else argv, options, started)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:
        sys.exit(0)
    except KeyboardInterrupt:
        sys.exit(130)
