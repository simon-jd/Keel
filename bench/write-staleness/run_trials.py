#!/usr/bin/env python3
"""Trial driver for the write-staleness study.

Run as ``/usr/bin/python3 -IB bench/write-staleness/run_trials.py`` inside
``scripts/gpu_run.py --local-only --serve-model <route>``. Coding batches call
``StudySession.begin``, which refuses unless this process already leads its own
process group (as ``gpu_run.py`` does with ``start_new_session=True``). This
process never calls ``setsid`` or ``setpgid``. Trial hosts stay in this group.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import importlib.util
import json
import os
import re
import signal
import subprocess
import sys
import time
import traceback
import uuid
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
DESKTOP = Path.home() / "Desktop"
DATA_ROOT = Path(os.environ.get("HOLDFAST_DATA_ROOT", DESKTOP / "holdfast-data"))
RUN_ROOT = Path(os.environ.get("HOLDFAST_RUN_ROOT", DESKTOP / "holdfast-run"))
EVAL_ROOT = DATA_ROOT / "eval/write-staleness"
HOST_MEASURING = Path(os.environ.get("FLEETRELAY_RUN_ROOT", DESKTOP / "fleetrelay-java-run")) / "codex/HOST-MEASURING"
A5_EXCLUSIVE = RUN_ROOT / "codex/A5-EXCLUSIVE"
PRIVATE_TESTS = DATA_ROOT / "forge-private/tests"
BUDGET = {"model_calls": 60, "tool_calls": 120}
SAMPLING = {"temperature": 0, "seed": 0}
SERVED_BASE = "http://127.0.0.1:18000/v1"
# One fixed timeout for every trial of a study (B5.2df; preregistered by B5.2p as trial_timeout_s). A trial starts
# only while a full window (timeout + grace + cleanup) is left in the batch, so no trial runs with a shortened timeout.
TRIAL_TIMEOUT_S = 1800.0
_CODE_DATABASE = re.compile(r"^hfdev-b5-2d-code-[a-z0-9]{12}$")

_CHECKS = None
_STUDY = None


class Options:
    """Stand-ins for tests. ``None`` selects the real path, command, or file."""

    def __init__(self):
        self.host_commands = None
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
        self.database_factory = None
        self.out_roots = None
        self.trial_timeout_s = TRIAL_TIMEOUT_S
        self.host_term_grace_s = 30.0
        self.readiness_s = 30.0
        self.stop_term_s = 10.0
        self.host_env = None
        self.git_sha = None
        self.image = None
        # None calls bench/saas-long/stack.py Database.stop and `docker ps`. Tests inject stand-ins.
        self.database_stop = None
        self.list_code_containers = None


class Refusal(Exception):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


class SetupDeadline(Exception):
    """The preparation phase exhausted its budget before starting a trial."""


@contextmanager
def setup_until(deadline):
    def expired(_signum, _frame):
        raise SetupDeadline()

    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise SetupDeadline()
    previous = signal.signal(signal.SIGALRM, expired)
    try:
        signal.setitimer(signal.ITIMER_REAL, remaining)
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


class WorkspaceUnreleased(Exception):
    """The coding workspace is still leased. The marker stays for recover."""


class Trial:
    def __init__(self, trial_id, task, arm, timing, meta, suffix):
        self.trial_id = trial_id
        self.task = task
        self.arm = arm
        self.timing = timing
        self.meta = meta
        self.suffix = suffix


def _load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    # dataclasses consult sys.modules while the class body runs.
    sys.modules[name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(name, None)
        raise
    return module


def _modules():
    global _CHECKS, _STUDY
    if _CHECKS is None or _STUDY is None:
        checks = _load(HERE / "check_runs.py", "write_staleness_check_runs")
        study = _load(HERE / "study_runner.py", "write_staleness_study_runner")
        _CHECKS = checks
        _STUDY = study
    return _CHECKS, _STUDY


def _within(path, root):
    try:
        Path(path).resolve().relative_to(Path(root).resolve())
    except ValueError:
        return False
    return True


def _out_allowed(path, extra):
    if _within(path, EVAL_ROOT):
        return True
    for root in extra or []:
        if _within(path, root):
            return True
    return False


def _read_jsonl(path, *, recover_tail=False, locked=False):
    try:
        return _modules()[1].read_journal(path, recover_tail=recover_tail, locked=locked)
    except ValueError as exc:
        raise Refusal(str(exc)) from exc


def _read_runs(path):
    path = Path(path)
    if not path.is_file():
        return []
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, list):
        raise Refusal("run.json is not an array")
    return data


def _write_runs(path, records):
    _STUDY.atomic_write(path, (json.dumps(records, indent=2) + "\n").encode())


def _sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _split_names(text, allowed, label):
    items = [part.strip() for part in str(text).split(",") if part.strip()]
    bad = [item for item in items if item not in allowed]
    if not items or bad:
        raise Refusal(f"unknown {label}: {','.join(bad) if bad else text}")
    return items


def _git_sha(repo, options):
    if options.git_sha:
        return options.git_sha
    with subprocess.Popen(["git", "-C", str(repo), "rev-parse", "HEAD"],
                          start_new_session=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as proc:
        try:
            stdout, stderr = proc.communicate()
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
            raise
    if proc.returncode != 0:
        raise RuntimeError((stderr or stdout or "git rev-parse HEAD failed").strip())
    return stdout.strip()


def _model_facts(repo, route, options):
    info = options.model_info or {}
    if route == "scripted":
        revision = "scripted"
    elif info.get("revision"):
        revision = info["revision"]
    else:
        models = _load(repo / "services" / "bench-adapters" / "local_models.py", "holdfast_local_models")
        revision = models.MODELS[route]["revision"]
    if info.get("vllm_version"):
        version = info["vllm_version"]
    else:
        version = _vllm_version(repo)
    return revision, version


def _vllm_version(repo):
    lib = repo / ".tools" / "vllm-venv" / "lib"
    if lib.is_dir():
        for meta in sorted(lib.glob("python*/site-packages/vllm-*.dist-info/METADATA")):
            for line in meta.read_text(encoding="utf-8", errors="replace").splitlines():
                if line.startswith("Version:"):
                    return line.split(":", 1)[1].strip()
    return "unknown"


def _image_reference(repo, options):
    if options.image:
        return options.image
    doc = json.loads((repo / "runner" / "configs" / "forge-fixtures.json").read_text(encoding="utf-8"))
    return doc["image"]["reference"]


def _profiles(repo):
    found = {}
    for arm in ("W0", "W1", "W2", "W3"):
        path = repo / "harness" / "profiles" / f"{arm}.json"
        if not path.is_file():
            raise Refusal(f"profile missing: {path}")
        found[arm] = _STUDY.sha256_file(path)
    return found


def _gate(path):
    """Return (label, active). Absent or an until= stamp in the past is not active."""
    if path is None:
        return "absent", False
    path = Path(path)
    if not path.is_file():
        return "absent", False
    until = None
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("until="):
            until = line.split("=", 1)[1].strip()
            break
    if not until:
        return "active", True
    text = until[:-1] + "+00:00" if until.endswith("Z") else until
    try:
        moment = datetime.fromisoformat(text)
    except ValueError:
        return "active", True
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    if moment <= datetime.now(timezone.utc):
        return "expired", False
    return "active", True


def _uptime(options):
    if options.uptime is not None:
        return str(options.uptime())
    return subprocess.check_output(["uptime"], text=True).strip()


def _containers(options):
    if options.containers is not None:
        return int(options.containers())
    try:
        proc = subprocess.run(
            ["docker", "ps", "-q"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return 0
    if proc.returncode != 0:
        return 0
    return sum(1 for line in proc.stdout.splitlines() if line.strip())


def _run_frozen(script, repo):
    proc = subprocess.run(
        ["bash", str(script)],
        cwd=str(repo),
        capture_output=True,
        check=False,
    )
    return proc.returncode, proc.stdout or b""


def _load_saas_tasks(tasks_dir):
    path = Path(tasks_dir) / "tasks.jsonl"
    if not path.is_file():
        raise Refusal(f"tasks.jsonl missing in {tasks_dir}")
    found = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        found[obj["id"]] = obj
    return found


def _parsed_only(args):
    """Trial ids from --only, or None when the flag is absent.

    A repeated id is refused before admission. The message names the id.
    """
    if not args.only:
        return None
    found = [part.strip() for part in args.only.split(",") if part.strip()]
    if not found:
        raise Refusal("empty --only")
    seen = []
    for trial_id in found:
        if trial_id in seen:
            raise Refusal(f"duplicate trial id in --only: {trial_id}")
        seen.append(trial_id)
    return found


def trials_to_start(trial_ids, rows, attempts, invocation=None):
    """Ids that do not already have a terminal row, listed once.

    A start recorded by ``invocation`` also blocks a second start, so a
    duplicate that is already in attempts.jsonl is not started again before
    its row exists. Starts from another invocation do not, by themselves.
    """
    done = set()
    for row in rows:
        if isinstance(row, dict) and row.get("trial_id"):
            done.add(row["trial_id"])
    if invocation is not None:
        for row in attempts:
            if (
                isinstance(row, dict)
                and row.get("event") == "start"
                and row.get("invocation") == invocation
                and row.get("trial_id")
            ):
                done.add(row["trial_id"])
    pending = []
    seen = set()
    for trial_id in trial_ids:
        if trial_id in done or trial_id in seen:
            continue
        seen.add(trial_id)
        pending.append(trial_id)
    return pending


def _select_trials(args):
    checks, _study = _modules()
    arms = _split_names(args.arms, checks.ARMS, "arm")
    timings = _split_names(args.timings, checks.TIMINGS, "timing")
    only = _parsed_only(args)
    tasks_path = Path(args.tasks)
    if args.scenario == "saas":
        if args.partition != "all":
            raise Refusal("SaaS partition must be all")
        manifest_file = tasks_path / "MANIFEST.sha256"
        if not manifest_file.is_file():
            raise Refusal(f"MANIFEST.sha256 missing in {tasks_path}")
        digest = _study.sha256_file(manifest_file)
        if args.population == "dry-run":
            if digest == checks.SAAS_REGISTERED_MANIFEST:
                raise Refusal(f"dry-run refuses registered SaaS manifest {digest}")
            if digest != checks.SAAS_DEV_MANIFEST:
                raise Refusal(f"dry-run refuses SaaS manifest {digest}")
        elif digest != checks.SAAS_REGISTERED_MANIFEST:
            raise Refusal(
                f"registered SaaS manifest {digest} != {checks.SAAS_REGISTERED_MANIFEST}"
            )
        for entry in manifest_file.read_text(encoding="utf-8").splitlines():
            expected, relative = entry.split("  ", 1)
            path = tasks_path / relative
            if not path.is_file() or _study.sha256_file(path) != expected:
                raise Refusal(f"manifest content mismatch: {relative}")
        metas = _load_saas_tasks(tasks_path)
        task_ids = [task for task in checks.SAAS_TASKS if task in metas]
        suffix = None
        manifest = digest
    else:
        if not tasks_path.is_file():
            raise Refusal(f"coding manifest missing: {tasks_path}")
        document = json.loads(tasks_path.read_text(encoding="utf-8"))
        metas = {item["task_id"]: item for item in document["tasks"]}
        suffix = document.get("suffix", "")
        manifest = _study.sha256_file(tasks_path)
        if args.population == "dry-run":
            if args.partition != "all":
                names = checks.CODING_PARTITION_1 if args.partition == "1" else checks.CODING_PARTITION_2
                raise Refusal(f"dry-run refuses registered coding task {names[0]}")
            task_ids = list(checks.CODING_DRY_TASKS)
        else:
            task_ids = checks.registered_tasks("coding", args.partition)
        for task in task_ids:
            meta = metas.get(task)
            if meta is None or meta.get("population") != args.population:
                raise Refusal(f"coding task {task} is not in the {args.population} manifest")
    grid = [f"{task}/{arm}/{timing}" for task in task_ids for arm in arms for timing in timings]
    if only is None:
        chosen = grid
    else:
        registered = set(checks.CODING_PARTITION_1) | set(checks.CODING_PARTITION_2)
        for trial_id in only:
            if trial_id in grid:
                continue
            task = trial_id.split("/", 1)[0]
            if args.population == "dry-run" and task in registered:
                raise Refusal(f"dry-run refuses registered coding task {task}")
            raise Refusal(f"unknown trial id {trial_id}")
        chosen = only
    trials = []
    for trial_id in chosen:
        task, arm, timing = trial_id.split("/")
        trials.append(Trial(trial_id, task, arm, timing, metas[task], suffix))
    return trials, manifest


def _unreleased(attempts):
    released = {
        (row.get("trial_id"), row.get("workspace_id"))
        for row in attempts
        if row.get("event") == "released"
    }
    open_rows = []
    for row in attempts:
        if row.get("event") != "prepare":
            continue
        key = (row.get("trial_id"), row.get("workspace_id"))
        if key not in released:
            open_rows.append(row)
    return open_rows


def _close_quiet(fd):
    if fd is None:
        return
    try:
        os.close(fd)
    except OSError:
        pass


def _lock_driver(out):
    """Hold <out>/driver.lock until the invocation ends. The file stays."""
    path = Path(out) / "driver.lock"
    fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for name in ("attempts.jsonl", "rows.jsonl"):
            _read_jsonl(out / name, recover_tail=True, locked=True)
    except BlockingIOError as exc:
        os.close(fd)
        raise Refusal("another driver holds <out>/driver.lock") from exc
    except BaseException:
        os.close(fd)
        raise
    return fd


def _db_workspace(db_path, workspace_id):
    """Read-only workspace state. ``open`` means a row or lease is still unreleased."""
    _checks, study = _modules()
    conn = study.ro_connect(db_path)
    try:
        workspace = conn.execute(
            "SELECT released, epoch FROM workspaces WHERE id = ?",
            (workspace_id,),
        ).fetchone()
        lease = conn.execute(
            "SELECT 1 FROM volume_leases WHERE workspace_id = ? AND released = 0 LIMIT 1",
            (workspace_id,),
        ).fetchone()
    finally:
        conn.close()
    if (workspace is not None and int(workspace["released"]) == 0) or lease is not None:
        return {"open": True, "db_state": None, "epoch": None}
    if workspace is None:
        return {"open": False, "db_state": "absent", "epoch": None}
    return {"open": False, "db_state": "released", "epoch": int(workspace["epoch"])}


def _reconcile_unreleased(out, db_path, invocation):
    """Append reconcile releases, or refuse when a prepare's workspace is still open."""
    _checks, study = _modules()
    open_rows = _unreleased(_read_jsonl(out / "attempts.jsonl"))
    if not open_rows:
        return
    resolved = []
    for row in open_rows:
        workspace_id = row.get("workspace_id")
        state = _db_workspace(db_path, workspace_id)
        if state["open"]:
            raise Refusal(
                f"unreleased workspace {workspace_id} after recover for {row.get('trial_id')}"
            )
        resolved.append((row, state))
    for row, state in resolved:
        study.append_jsonl(out / "attempts.jsonl", {
            "event": "released",
            "trial_id": row.get("trial_id"),
            "workspace_id": row.get("workspace_id"),
            "epoch": state["epoch"],
            "invocation": invocation,
            "ts": study.utc_now(),
            "by": "reconcile",
            "db_state": state["db_state"],
        })


def _free_slots(runner_json, leases):
    document = json.loads(Path(runner_json).read_text(encoding="utf-8"))
    leased = {pair[0] for pair in leases}
    free = []
    for slot in document.get("volume_slots") or []:
        slot_id = slot.get("id") if isinstance(slot, dict) else slot
        if slot_id and slot_id not in leased:
            free.append(slot_id)
    return free


def _scripted_gate(args):
    """The host waits at this named scripted turn until the gate file exists.

    Both flags are required together, and only a scripted model has turns to
    wait on. Absent flags leave the spec gate null.
    """
    gate_file = getattr(args, "gate_file", None)
    gate_before = getattr(args, "gate_before", None)
    if gate_file is None and gate_before is None:
        return None
    if not gate_file or not gate_before:
        raise Refusal("--gate-file and --gate-before must be set together")
    if not getattr(args, "scripted_model", None):
        raise Refusal("--gate-file requires --scripted-model")
    return {"file": str(Path(gate_file).resolve()), "before": str(gate_before)}


def _active_marker(options, checks):
    measuring = options.host_measuring if options.host_measuring is not None else HOST_MEASURING
    exclusive = options.a5_exclusive if options.a5_exclusive is not None else A5_EXCLUSIVE
    for key, path in (("host_measuring", measuring), ("a5_exclusive", exclusive),
                      ("a5_pending", Path(exclusive).with_name("A5-PENDING"))):
        label, active = _gate(path)
        checks[key] = label
        if active:
            return {"host_measuring": "HOST-MEASURING", "a5_exclusive": "A5-EXCLUSIVE",
                    "a5_pending": "A5-PENDING"}[key]
    return None


def _admit(args, options, out, checks, invocation, setup_deadline):
    """Admission. Locks taken here are closed again if this raises."""
    _checks, study = _modules()
    lock_fd = None
    driver_fd = None
    try:
        # Before frozen-code, recover, or any lock: a duplicate --only must
        # not start those side effects.
        _parsed_only(args)
        _scripted_gate(args)
        scripted = bool(args.scripted_model)
        if scripted and args.population == "registered":
            raise Refusal("scripted model refused with --population registered")
        marker = _active_marker(options, checks)
        if marker:
            raise Refusal(f"{marker} is active")
        with setup_until(setup_deadline):
            checks["uptime"] = _uptime(options)
            checks["containers"] = _containers(options)
            script = options.frozen_script or (REPO / "bench" / "frozen-code-b.sh")
            code, stdout = _run_frozen(script, REPO)
        checks["frozen_code"] = "clean" if code == 0 else "dirty"
        checks["frozen_code_sha256"] = _sha256_bytes(stdout)
        match = None
        if args.frozen_code:
            expected = Path(args.frozen_code).read_bytes()
            match = stdout == expected
            checks["frozen_code_match"] = match
            if not match:
                raise Refusal("frozen-code output differs from --frozen-code")
        else:
            checks["frozen_code_match"] = None
        if code != 0:
            raise Refusal(f"frozen-code-b.sh exited {code}")
        trials, manifest = _select_trials(args)
        paths = options.paths if options.paths is not None else study.StudyPaths()
        recover = options.recover if options.recover is not None else study.recover
        # Once recovery owns an interrupted deployment, let it finish settlement and restore.
        if paths.marker.exists():
            recover_code = int(recover(paths))
        else:
            with setup_until(setup_deadline):
                recover_code = int(recover(paths))
        checks["recover"] = recover_code
        if recover_code != 0:
            raise Refusal(f"recover exited {recover_code}")
        # driver.lock lives on the same filesystem as pool.lock. Take it only
        # after recover and, for coding, after pool.lock: pool_lock.acquire
        # refuses a process that already holds another flock on that filesystem.
        if args.scenario == "coding":
            pool = study._load_pool_lock()
            lock_fd = pool.acquire(Path(paths.pool_lock), os.environ.get("HOLDFAST_POOL_FD"))
            if Path(paths.marker).exists():
                checks["marker"] = "present"
                raise Refusal("study marker present after taking pool.lock")
            checks["marker"] = "absent"
            driver_fd = _lock_driver(out)
            with setup_until(setup_deadline):
                running = study.runner_status_running(paths)
            if not running:
                checks["runner_status"] = "stopped"
                raise Refusal("runner.sh status is not running")
            checks["runner_status"] = "running"
            leases = study.read_leases(paths.runner_db)
            free = _free_slots(paths.runner_json, leases)
            checks["free_slots"] = free
            if not any(slot != "slot-001" for slot in free):
                raise Refusal("no free pool slot besides slot-001")
            _reconcile_unreleased(out, paths.runner_db, invocation)
            baseline = out / "lease-baseline.json"
            shared_baseline = paths.marker.parent / "write-staleness" / args.population / "lease-baseline.json"
            for path in (baseline, shared_baseline):
                if path.is_file() and json.loads(path.read_text()) != leases:
                    checks["leases"] = "differ"
                    raise Refusal("lease set differs from lease-baseline.json")
            checks["leases"] = "match" if shared_baseline.exists() else "recorded"
            for path in (shared_baseline, baseline):
                if not path.exists():
                    study.atomic_write(path, (json.dumps(leases) + "\n").encode())
            # After recover and the locks, before the first trial. A refused admission
            # returns above this line and leaves other containers alone.
            with setup_until(setup_deadline):
                _stop_leftover_code_databases(options, checks)
        else:
            driver_fd = _lock_driver(out)
        return trials, manifest, checks["frozen_code_sha256"], code == 0, lock_fd, driver_fd, paths
    except Exception:
        _close_quiet(driver_fd)
        _close_quiet(lock_fd)
        raise


def _partition_of(args, trial):
    if args.scenario == "saas" or args.population == "dry-run":
        return None
    return trial.meta.get("partition")


def _host_command(options, scenario):
    if options.host_commands and options.host_commands.get(scenario):
        return list(options.host_commands[scenario])
    tsx = REPO / "node_modules" / ".bin" / "tsx"
    script = "saasTrial.ts" if scenario == "saas" else "codingTrial.ts"
    return [str(tsx), str(REPO / "workloads" / "coding" / "study" / script)]


def _host_env(options):
    env = os.environ.copy()
    env.pop("HOLDFAST_POOL_FD", None)
    for key, value in (options.host_env or {}).items():
        if value is None:
            env.pop(str(key), None)
        else:
            env[str(key)] = str(value)
    return env


def _model_block(args, route):
    script = str(Path(args.scripted_model).resolve()) if args.scripted_model else None
    return {
        "kind": "scripted" if script else "served",
        "route": route,
        "base_url": os.environ.get("OPENAI_BASE_URL", SERVED_BASE),
        "model": "keel-local",
        "token_file": os.environ.get("HOLDFAST_VLLM_TOKEN_FILE") or None,
        "temperature": 0,
        "seed": 0,
        "script": script,
    }


def _write_spec(trial, args, profiles, trial_dir, run_id, route, database_url, coding_ids, paths):
    _checks, study = _modules()
    profile_path = (REPO / "harness" / "profiles" / f"{trial.arm}.json").resolve()
    spec = {
        "trial_id": trial.trial_id,
        "scenario": args.scenario,
        "task": trial.task,
        "arm": trial.arm,
        "timing": trial.timing,
        "run_id": run_id,
        "trial_dir": str(trial_dir.resolve()),
        "profile_path": str(profile_path),
        "profile_sha256": profiles[trial.arm],
        "model": _model_block(args, route),
        "budget": dict(BUDGET),
        "saas": None,
        "coding": None,
        "gate": _scripted_gate(args),
    }
    if args.scenario == "saas":
        tasks_dir = Path(args.tasks).resolve()
        spec["saas"] = {
            "tasks_dir": str(tasks_dir),
            "task": trial.meta,
            "world_file": str((tasks_dir / trial.meta["world"]).resolve()),
            "database_url": database_url,
        }
    else:
        workspace_id, tenant, coding_run = coding_ids
        spec["coding"] = {
            "task_id": trial.task,
            "path": trial.meta["path"],
            "suffix": trial.suffix,
            "original_sha256": trial.meta["original_sha256"],
            "workspace_id": workspace_id,
            "tenant": tenant,
            "run_id": coding_run,
            "mode": "plain" if trial.arm == "W3" else "unconditional",
            "socket": str(study.socket_of(paths)),
            "runner_json": str(paths.runner_json),
            "fixtures": str((REPO / "runner" / "configs" / "forge-fixtures.json").resolve()),
            "private_tests": str(PRIVATE_TESTS / trial.task),
            "database_name": code_database_name(workspace_id),
        }
    payload = (json.dumps(spec, indent=2, ensure_ascii=False) + "\n").encode()
    study.atomic_write(trial_dir / "trial-spec.json", payload)
    return spec


def _ppid(pid):
    try:
        text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
        tail = text.rsplit(") ", 1)[1].split()
        return int(tail[1])
    except (OSError, IndexError, ValueError):
        return None


def _descendant_pids(root):
    """Every pid whose parent chain reaches ``root``. Rescan until the set is stable."""
    found = {int(root)}
    while True:
        added = False
        try:
            names = os.listdir("/proc")
        except OSError:
            break
        for name in names:
            if not name.isdigit():
                continue
            pid = int(name)
            if pid in found:
                continue
            if _ppid(pid) in found:
                found.add(pid)
                added = True
        if not added:
            break
    found.discard(int(root))
    return found


def _signal_pids(pids, sig):
    me = os.getpid()
    for pid in pids:
        if pid <= 1 or pid == me:
            continue
        try:
            os.kill(int(pid), sig)
        except ProcessLookupError:
            pass


def _stop_timed_out_host(proc, grace):
    """SIGTERM, then SIGKILL only the host and descendants that are still alive."""
    try:
        proc.send_signal(signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=grace)
        return "SIGTERM"
    except subprocess.TimeoutExpired:
        pass
    _signal_pids(_descendant_pids(proc.pid), signal.SIGKILL)
    try:
        proc.kill()
    except ProcessLookupError:
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    return "SIGKILL"


def _run_host(command, spec_path, log_path, timeout, env, grace):
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with open(log_path, "ab") as log:
        proc = subprocess.Popen(
            [*command, "--spec", str(spec_path)],
            cwd=str(REPO),
            stdout=log,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            start_new_session=False,
            close_fds=True,
            env=env,
        )
        try:
            code = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            ended = _stop_timed_out_host(proc, grace)
            log.write(f"driver-signal: {ended}\n".encode())
            log.flush()
            return "timeout", ended
    return "exit", code


def _load_optional_json(path):
    path = Path(path)
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def _score_fields(trial_dir, result, started_at, ended_at, observation):
    checks, _study = _modules()
    name = "score-input.json"
    if isinstance(result, dict) and result.get("score_input"):
        name = result["score_input"]
    score_input = _load_optional_json(trial_dir / name)
    if score_input is None and name != "score-input.json":
        score_input = _load_optional_json(trial_dir / "score-input.json")
    if score_input is None:
        scored = checks.unpublished_score(trial_dir, observation)
        scored["started_at"] = started_at
        scored["ended_at"] = ended_at
        scored["score_status"] = None
        return scored
    scored = dict(checks.score_trial(score_input))
    scored["tokens"] = dict(scored["tokens"])
    score_status = score_input.get("status")
    scored["score_status"] = score_status if score_status in ("completed", "error") else None
    return scored


def _release_workspace(options, paths, workspace_id, tenant, run_id):
    _checks, study = _modules()
    epoch = study.read_epoch(paths.runner_db, workspace_id)
    payload = {
        "workspace_id": workspace_id,
        "tenant_id": tenant,
        "run_id": run_id,
        "epoch": int(epoch or 0),
    }
    try:
        if options.release_fn is not None:
            body = options.release_fn(payload)
        else:
            rpc = study.NodeSettleRpc(study.socket_of(paths), paths.runner_json)
            rpc.release(payload)
            body = {"epoch": study.read_epoch(paths.runner_db, workspace_id)}
    except Exception as exc:
        raise WorkspaceUnreleased(str(exc)) from exc
    if isinstance(body, dict) and body.get("epoch") is not None:
        return int(body["epoch"])
    if epoch is None:
        raise WorkspaceUnreleased(f"release returned no epoch for {workspace_id}")
    return int(epoch)


def _ensure_released(options, paths, result, workspace_id, tenant, run_id):
    reported = result.get("released") if isinstance(result, dict) else None
    if (
        isinstance(reported, dict)
        and reported.get("workspace_id") == workspace_id
        and reported.get("epoch") is not None
    ):
        return int(reported["epoch"])
    return _release_workspace(options, paths, workspace_id, tenant, run_id)


def _forced_row(trial_dir):
    spec_path = trial_dir / "trial-spec.json"
    spec = _CHECKS._read_json(spec_path) if spec_path.is_file() else {}
    entries = list(_CHECKS.transcript_entries(trial_dir))
    value, _ids, _committed = _CHECKS.forced_compaction_evidence(trial_dir, entries, spec)
    return value


def _append_row(out, attempts, rows, row):
    _STUDY.append_jsonl(out / "rows.jsonl", row)
    rows.append(row)


def _terminal_row(trial, scenario, partition, profiles, manifest, invocation, status, cause, terminal, session_id, scored):
    fields = dict(scored)
    score_status = fields.pop("score_status", None)
    # The driver closing a trial as an error (host exit, timeout, closed_unfinished)
    # keeps the host's scored fields except correct, which is false.
    if status == "error":
        fields["correct"] = False
    return {
        "trial_id": trial.trial_id,
        "scenario": scenario,
        "task": trial.task,
        "arm": trial.arm,
        "timing": trial.timing,
        "partition": partition,
        "status": status,
        "score_status": score_status,
        "cause": cause,
        "terminal": terminal,
        "session_id": session_id,
        "transcript_dir": f"trials/{trial.task}/{trial.arm}/{trial.timing}",
        "task_manifest_sha256": manifest,
        "profile_sha256": profiles[trial.arm],
        "invocation": invocation,
        **fields,
    }


def code_database_name(workspace_id):
    """Container name the coding host must use. Same 12-character slug the host used to derive."""
    slug = "".join(char for char in str(workspace_id).lower() if char.isalnum())[:12]
    name = "hfdev-b5-2d-code-" + slug
    if _CODE_DATABASE.fullmatch(name) is None:
        raise ValueError(f"cannot derive a coding database name from {workspace_id!r}")
    return name


def _stop_code_database(options, name, log_path):
    """Stop one coding Postgres container. Idempotent. Never changes a trial row."""
    try:
        if not isinstance(name, str) or _CODE_DATABASE.fullmatch(name) is None:
            raise ValueError(f"refusing to stop {name!r}")
        stopper = options.database_stop
        if stopper is not None:
            stopper(name)
            return
        stack = _load(REPO / "bench" / "saas-long" / "stack.py", "saas_long_stack")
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
                    handle.flush()
                    os.fsync(handle.fileno())
            except OSError:
                pass


def _list_code_containers(options):
    listed = options.list_code_containers
    if listed is not None:
        return [str(name) for name in listed()]
    completed = subprocess.run(
        [
            "docker", "ps", "-a",
            "--filter", "name=^/hfdev-b5-2d-code-",
            "--filter", "label=project=holdfast",
            "--format", "{{.Names}}",
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    names = []
    for line in (completed.stdout or "").splitlines():
        name = line.strip()
        if name.startswith("hfdev-b5-2d-code-"):
            names.append(name)
    return names


def _stop_leftover_code_databases(options, checks):
    names = [name for name in _list_code_containers(options) if _CODE_DATABASE.fullmatch(name)]
    for index, name in enumerate(names):
        try:
            _stop_code_database(options, name, None)
        except SetupDeadline:
            checks["pending_database_stops"] = names[index:]
            raise


def study_run_id(scenario: str) -> str:
    # The kernel enrolls only a dashed UUID. SaaS session ids stay 32 hex.
    if scenario == "coding":
        return str(uuid.uuid4())
    return uuid.uuid4().hex


def _run_trial(trial, args, options, out, paths, profiles, manifest, invocation, attempts, rows, route, database_url, timeout, grace):
    study = _STUDY
    trial_dir = out / "trials" / trial.task / trial.arm / trial.timing
    trial_dir.mkdir(parents=True, exist_ok=True)
    run_id = study_run_id(args.scenario)
    coding_ids = None
    if args.scenario == "coding":
        coding_ids = (uuid.uuid4().hex, "write-staleness", run_id)
    _write_spec(trial, args, profiles, trial_dir, run_id, route, database_url, coding_ids, paths)
    if coding_ids is not None:
        workspace_id, tenant, coding_run = coding_ids
        prepare = {
            "event": "prepare",
            "trial_id": trial.trial_id,
            "workspace_id": workspace_id,
            "tenant": tenant,
            "run_id": coding_run,
            "invocation": invocation,
            "ts": study.utc_now(),
        }
        study.append_jsonl(out / "attempts.jsonl", prepare)
        attempts.append(prepare)
    attempt = 1 + sum(
        1 for row in attempts if row.get("event") == "start" and row.get("trial_id") == trial.trial_id
    )
    start = {
        "event": "start",
        "trial_id": trial.trial_id,
        "attempt": attempt,
        "invocation": invocation,
        "ts": study.utc_now(),
        "pid": os.getpid(),
    }
    study.append_jsonl(out / "attempts.jsonl", start)
    attempts.append(start)
    host_start = time.monotonic()
    kind, code = _run_host(
        _host_command(options, args.scenario),
        trial_dir / "trial-spec.json",
        trial_dir / "host.log",
        timeout,
        _host_env(options),
        grace,
    )
    observation = {"event": "host_exit", "wall_s": time.monotonic() - host_start, "kind": kind, "code": code,
                   "invocation": invocation, "trial_id": trial.trial_id, "ts": study.utc_now()}
    study.append_jsonl(out / "attempts.jsonl", observation)
    attempts.append(observation)
    if coding_ids is not None:
        # Before release: a release failure must not leave the per-trial database running.
        # A stop failure is logged and does not change the row.
        _stop_code_database(options, code_database_name(workspace_id), trial_dir / "host.log")
    result = _load_optional_json(trial_dir / "host-result.json")
    if coding_ids is not None:
        epoch = _ensure_released(options, paths, result, workspace_id, tenant, coding_run)
        released = {
            "event": "released",
            "trial_id": trial.trial_id,
            "workspace_id": workspace_id,
            "epoch": epoch,
            "invocation": invocation,
            "ts": study.utc_now(),
            "by": "driver",
        }
        study.append_jsonl(out / "attempts.jsonl", released)
        attempts.append(released)
    now = study.utc_now()
    scored = _score_fields(trial_dir, result, start["ts"], now, observation)
    session_id, reached, host = _CHECKS.trial_evidence(trial_dir, trial.trial_id, trial.timing)
    status, cause, terminal = _CHECKS.driver_outcome(kind, code, host)
    if scored["score_status"] is None:
        scored["boundary_reached"] = reached
    row = _terminal_row(
        trial, args.scenario, _partition_of(args, trial), profiles, manifest, invocation, status, cause, terminal, session_id, scored,
    )
    row["forced_compaction"] = _forced_row(trial_dir)
    _append_row(out, attempts, rows, row)


def _close_unfinished(out, invocation, attempts, rows, records):
    study = _STUDY
    done = {row.get("trial_id") for row in rows}
    seen = []
    known = set()
    for row in attempts:
        if row.get("event") == "start" and row.get("trial_id") not in known:
            known.add(row["trial_id"])
            seen.append(row)
    for start in seen:
        trial_id = start["trial_id"]
        if trial_id in done:
            continue
        task, arm, timing = trial_id.split("/")
        execution = records[start["invocation"]]
        scenario = execution["scenario"]
        trial = Trial(trial_id, task, arm, timing, {}, None)
        trial_dir = out / "trials" / task / arm / timing
        trial_dir.mkdir(parents=True, exist_ok=True)
        now = study.utc_now()
        cause = "driver stopped after the start record and before a terminal row"
        study.append_jsonl(out / "attempts.jsonl", {
            "event": "deviation",
            "kind": "closed_unfinished",
            "trial_id": trial_id,
            "detail": cause,
            "invocation": invocation,
            "ts": now,
        })
        session_id, reached, host = _CHECKS.trial_evidence(trial_dir, trial_id, timing)
        exit_observation = next((e for e in reversed(attempts) if e.get("event") == "host_exit"
                                 and e.get("trial_id") == trial_id and e.get("invocation") == start["invocation"]), None)
        scored = _score_fields(trial_dir, host, start.get("ts", now), now, exit_observation)
        if scored["score_status"] is None:
            scored["boundary_reached"] = reached
        row = _terminal_row(
            trial, scenario, _CHECKS.task_partition(task, scenario), execution["profile_sha256"],
            execution["task_manifest_sha256"], start["invocation"], "error", cause, "closed_unfinished", session_id, scored,
        )
        row["forced_compaction"] = _forced_row(trial_dir)
        _append_row(out, attempts, rows, row)


def _save(out, records):
    _write_runs(out / "run.json", records)


def _mode_of(arm):
    return "plain" if arm == "W3" else "unconditional"


def trial_window(options, batch_s):
    """(timeout, grace, cleanup, need): need is the batch time one trial may use from its start. Small synthetic
    batches scale grace and cleanup down; the timeout itself is never shortened."""
    timeout = float(options.trial_timeout_s)
    grace = min(options.host_term_grace_s, batch_s * 0.1)
    cleanup = min(45.0, batch_s * 0.15)
    return timeout, grace, cleanup, timeout + grace + cleanup


def _note_batch_limit(out, invocation, detail="batch-seconds elapsed; remaining trials were not started"):
    _STUDY.append_jsonl(out / "attempts.jsonl", {
        "event": "deviation",
        "kind": "batch_limit",
        "detail": detail,
        "invocation": invocation,
        "ts": _STUDY.utc_now(),
    })


def _run_pending(pending, args, options, state, paths, profiles, manifest, invocation, attempts, rows, route, database_url, batch_s, started, on_mode):
    deadline = started + batch_s
    timeout, grace, cleanup, need = trial_window(options, batch_s)

    def window_left():
        if deadline - time.monotonic() >= need:
            return True
        _note_batch_limit(state.out, invocation, (
            f"less than one full trial window ({need:.3f} s = timeout {timeout:.3f} + grace {grace:.3f} + cleanup "
            f"{cleanup:.3f}) left in the batch; remaining trials were not started"))
        return False

    def should_yield():
        marker = _active_marker(options, {})
        if marker:
            _STUDY.append_jsonl(state.out / "attempts.jsonl", {
                "event": "deviation", "kind": "batch_yield", "detail": marker,
                "invocation": invocation, "ts": _STUDY.utc_now(),
            })
            return True
        return False

    for trial in pending:
        if not window_left():
            return True
        # Re-read both logs. A row, or a start this invocation already wrote,
        # means this id is not started again.
        rows_now = _read_jsonl(state.out / "rows.jsonl")
        attempts_now = _read_jsonl(state.out / "attempts.jsonl")
        if trial.trial_id not in trials_to_start([trial.trial_id], rows_now, attempts_now, invocation):
            continue
        if should_yield():
            return True
        if on_mode is not None:
            on_mode(trial)
        if on_mode is not None and should_yield():
            return True
        # Starting the runner for a new mode takes time: check the window again.
        if on_mode is not None and not window_left():
            return True
        _run_trial(
            trial, args, options, state.out, paths, profiles, manifest, invocation,
            attempts, rows, route, database_url, timeout, grace,
        )
    return False


def _execute(args, stored_argv, options, state, started):
    checks_mod, study = _modules()
    out = Path(args.out)
    if not _out_allowed(out, options.out_roots):
        print(
            "refusing --out outside ~/Desktop/holdfast-data/eval/write-staleness",
            file=sys.stderr,
        )
        state.exit_code = 2
        return
    out.mkdir(parents=True, exist_ok=True)
    state.out = out
    state.summary = args.summary
    state.scenario = args.scenario
    state.partition = args.partition
    state.population = args.population
    # Validate the prefix; tail recovery is serialized by driver.lock.
    try:
        _read_jsonl(out / "attempts.jsonl", recover_tail=True)
        _read_jsonl(out / "rows.jsonl", recover_tail=True)
    except Refusal as exc:
        print(exc.reason, file=sys.stderr)
        state.exit_code = 2
        return
    invocation = uuid.uuid4().hex
    state.invocation = invocation
    setup_deadline = started + args.batch_seconds - min(45.0, args.batch_seconds * 0.15)
    checks = {}
    try:
        trials, manifest, frozen_sha, frozen_clean, lock_fd, driver_fd, paths = _admit(
            args, options, out, checks, invocation, setup_deadline,
        )
    except SetupDeadline:
        study.append_jsonl(out / "admissions.jsonl", {"invocation": invocation, "ts": study.utc_now(),
                           "ok": False, "checks": checks, "reason": "batch limit during preparation"})
        raise
    except Refusal as exc:
        reason = exc.reason
    except Exception as exc:
        reason = f"{type(exc).__name__}: {exc}"
    else:
        reason = None
    if reason is not None:
        study.append_jsonl(out / "admissions.jsonl", {
            "invocation": invocation,
            "ts": study.utc_now(),
            "ok": False,
            "checks": checks,
            "reason": reason,
        })
        print(reason, file=sys.stderr)
        state.exit_code = 2
        return
    state.lock_fd = lock_fd
    state.driver_fd = driver_fd
    study.append_jsonl(out / "admissions.jsonl", {
        "invocation": invocation,
        "ts": study.utc_now(),
        "ok": True,
        "checks": checks,
    })
    route = "scripted" if args.scripted_model else ("qwen3-8b-awq" if args.scenario == "saas" else "qwen3-14b-awq")
    with setup_until(setup_deadline):
        revision, vllm_version = _model_facts(REPO, route, options)
        git_sha = _git_sha(REPO, options)
    profiles = _profiles(REPO)
    records = _read_runs(out / "run.json")
    attempts = _read_jsonl(out / "attempts.jsonl")
    restart = bool(records or attempts)
    record = {
        "invocation": invocation,
        "started_at": study.utc_now(),
        "ended_at": None,
        "git_sha": git_sha,
        "argv": [str(part) for part in stored_argv],
        "scenario": args.scenario,
        "partition": args.partition,
        "population": args.population,
        "profile_sha256": profiles,
        "route": route,
        "model_revision": revision,
        "vllm_version": vllm_version,
        "vllm_version_source": "supplied" if (options.model_info or {}).get("vllm_version") else "local vLLM distribution METADATA",
        "sampling": dict(SAMPLING),
        "budget": dict(BUDGET),
        "task_manifest_sha256": manifest,
        "frozen_code_sha256": frozen_sha,
        "frozen_code_clean": frozen_clean,
        "checker_sha256": checks_mod.checker_sha256(),
        "host_load": {"uptime": checks.get("uptime"), "containers": checks.get("containers")},
        "trial_timeout_s": float(options.trial_timeout_s),
        "runner": None,
    }
    if args.scenario == "coding":
        with setup_until(setup_deadline):
            if options.build_runner is not None:
                binary, digest = options.build_runner(REPO, out / "runner")
            else:
                binary, digest = study.build_tree_runner(REPO, out / "runner")
        record["runner"] = {
            "tree_binary_sha256": digest,
            "modes": [],
            "config_copy_sha256": {},
            "shared_runner_json_sha256": study.sha256_file(paths.runner_json),
            "deployed_binary_sha256": study.sha256_file(paths.deployed_binary),
            "image": _image_reference(REPO, options),
        }
    records.append(record)
    state.record = record
    state.records = records
    _save(out, records)
    if restart:
        study.append_jsonl(out / "attempts.jsonl", {
            "event": "deviation",
            "kind": "restart",
            "detail": "driver restarted on the same output directory",
            "invocation": invocation,
            "ts": study.utc_now(),
        })
    rows = _read_jsonl(out / "rows.jsonl")
    by_id = {trial.trial_id: trial for trial in trials}
    _close_unfinished(out, invocation, attempts, rows, {r["invocation"]: r for r in records})
    pending = [by_id[trial_id] for trial_id in trials_to_start(
        [trial.trial_id for trial in trials], rows, attempts, invocation,
    )]
    if not pending:
        state.exit_code = 0
        return
    if time.monotonic() >= setup_deadline:
        _note_batch_limit(out, invocation)
        state.exit_code = 0
        return
    database_url = None
    if args.scenario == "saas":
        if options.database_factory is not None:
            state.db = options.database_factory()
        else:
            stack = _load(REPO / "bench" / "saas-long" / "stack.py", "saas_long_stack")
            state.db = stack.Database(name="hfdev-b5-2d-ws-pg")
        with setup_until(setup_deadline):
            database_url = state.db.start()
    if args.scenario == "coding":
        session = study.StudySession(paths, readiness_s=options.readiness_s, stop_term_s=options.stop_term_s)
        state.session = session
        try:
            with setup_until(setup_deadline):
                session.begin(out, binary, state.lock_fd)
        except Exception:
            if session._lock_fd is not None:
                state.begun = True
            raise
        state.begun = True
        groups = {"unconditional": [], "plain": []}
        for trial in pending:
            groups[_mode_of(trial.arm)].append(trial)
        ordered = groups["unconditional"] + groups["plain"]
        current = {"mode": None}

        def on_mode(trial, current=current):
            mode = _mode_of(trial.arm)
            if current["mode"] == mode:
                return
            if current["mode"] is not None:
                session.stop_runner()
            with setup_until(setup_deadline):
                session.start(mode)
            config_path = out / "runner" / f"runner.{mode}.json"
            record["runner"]["modes"].append(mode)
            record["runner"]["config_copy_sha256"][mode] = study.sha256_file(config_path)
            _save(out, records)
            current["mode"] = mode

        _run_pending(
            ordered, args, options, state, paths, profiles, manifest, invocation,
            attempts, rows, route, database_url, args.batch_seconds, started, on_mode,
        )
        state.exit_code = 0
        return
    _run_pending(
        pending, args, options, state, paths, profiles, manifest, invocation,
        attempts, rows, route, database_url, args.batch_seconds, started, None,
    )
    state.exit_code = 0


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
    if state.db is not None:
        try:
            state.db.stop()
        except Exception:
            traceback.print_exc()
            state.exit_code = 1
        state.db = None
    try:
        if state.record is not None:
            state.record["ended_at"] = _modules()[1].utc_now()
            _write_runs(state.out / "run.json", state.records)
        if state.exit_code == 0 and state.summary and state.out is not None:
            _modules()[0].summarize(
                state.scenario, state.partition, state.population, [str(state.out)], out=state.summary,
            )
    finally:
        _close_quiet(state.driver_fd)
        _close_quiet(state.lock_fd)
        state.driver_fd = state.lock_fd = None


def _study_workspaces_unreleased(state):
    """True when this invocation has a prepare record and no released record.

    An unreadable or unparsable attempts log fails closed: a study workspace
    may still be open, so the shared runner must not be restored.
    """
    if state.out is None:
        return False
    path = Path(state.out) / "attempts.jsonl"
    if not path.is_file():
        return False
    try:
        rows = _read_jsonl(path)
    except (OSError, ValueError, Refusal) as exc:
        print(f"attempts.jsonl unreadable ({path}): {exc}", file=sys.stderr)
        return True
    return bool(_unreleased(rows))


def _drive(args, stored_argv, options, started):
    state = _State()
    try:
        try:
            _execute(args, stored_argv, options, state, started)
        except SetupDeadline:
            if state.driver_fd is None:
                state.driver_fd = _lock_driver(state.out)
            _note_batch_limit(state.out, state.invocation)
            state.exit_code = 0
        except WorkspaceUnreleased as exc:
            print(str(exc), file=sys.stderr)
            state.exit_code = 1
            state.unreleased = True
        except Exception:
            traceback.print_exc()
            state.exit_code = 1
            # A truncated host-result, or any other error, while a study
            # workspace is still prepared is the same outcome as a failed
            # release: stop the study runner, keep the marker, do not restore.
            if _study_workspaces_unreleased(state):
                state.unreleased = True
        except KeyboardInterrupt:
            state.exit_code = 1
            if _study_workspaces_unreleased(state):
                state.unreleased = True
            raise
    finally:
        _cleanup(state)
    return state.exit_code


class _State:
    def __init__(self):
        self.exit_code = 1
        self.lock_fd = None
        self.driver_fd = None
        self.db = None
        self.record = None
        self.records = []
        self.session = None
        self.begun = False
        self.out = None
        self.summary = None
        self.scenario = None
        self.partition = None
        self.population = None
        self.cleaned = False
        self.unreleased = False


def _parser():
    parser = argparse.ArgumentParser(
        prog="run_trials.py",
        description="Run write-staleness trials into an output directory. The same --out resumes.",
    )
    parser.add_argument("--scenario", required=True, choices=("saas", "coding"))
    parser.add_argument("--tasks", required=True, help="SaaS generated directory, or coding-tasks.json")
    parser.add_argument("--arms", default="W0,W1,W2,W3")
    parser.add_argument("--timings", default="i,ii,iii")
    parser.add_argument("--partition", default="all", choices=("1", "2", "all"))
    parser.add_argument("--out", required=True)
    parser.add_argument("--only", default=None, help="Comma-separated trial ids")
    parser.add_argument("--population", required=True, choices=("dry-run", "registered"))
    parser.add_argument("--frozen-code", default=None)
    parser.add_argument("--batch-seconds", type=float, default=3500)
    parser.add_argument("--scripted-model", default=None, help="Test-only scripted model file")
    parser.add_argument("--gate-file", default=None, help="With --scripted-model, file the host waits to see")
    parser.add_argument("--gate-before", default=None, help="Scripted turn point that waits until --gate-file exists")
    parser.add_argument("--summary", default=None, help="Write summary.json here at the end of the invocation")
    return parser


def main(argv=None, options=None):
    started = time.monotonic()
    options = options or Options()
    parser = _parser()
    args = parser.parse_args(argv)
    if not 0 < args.batch_seconds <= 3500:
        parser.error("--batch-seconds must be positive and at most 3500")
    need = trial_window(options, args.batch_seconds)[3]
    if args.batch_seconds < need:
        parser.error(f"--batch-seconds {args.batch_seconds:g} is shorter than one trial window ({need:.3f} s)")
    stored = sys.argv if argv is None else argv
    return _drive(args, stored, options, started)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BrokenPipeError:
        sys.exit(0)
    except KeyboardInterrupt:
        sys.exit(130)
