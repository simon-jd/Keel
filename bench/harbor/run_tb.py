"""Terminal-Bench 2 run orchestrator.

External actions go through a Runner so tests can substitute fakes. The real
Runner uses subprocess and urllib. It never prunes Docker images.
"""
import argparse
import fcntl
import hashlib
import json
import math
import os
import random
import re
import secrets
import signal
import subprocess
import sys
import threading
import tomllib
import urllib.request
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from fractions import Fraction
from pathlib import Path
from urllib.parse import urlsplit

try:
    from . import anthropic_proxy
except ImportError:
    import anthropic_proxy


Z95 = 1.959963984540054
MAX_PARALLEL_PAIRS = 4
PROFILE_DB_CONTAINER = "hfdev-b3-4-pg"
PULL_TIMEOUT = 1200
# The task images of the running pairs, compressed layers and unpacked content, stay under this many bytes.
# The rest of the 30 GB disk limit is for what the containers write.
IMAGE_DISK_LIMIT = 27 * 10**9
# The stop rule keeps this much room per trial above its cap, for the worst case of its last request:
# 128000 output tokens and a body of up to 86000 bytes.
REQUEST_MARGIN_USD = Decimal("1.5")
LOCKED_COMMANDS = ("run", "pair", "smoke", "oracle", "oracle-sample")
TOKEN_FIELDS = (
    ("input_tokens", "input"),
    ("cache_creation_input_tokens", "cache_write"),
    ("cache_read_input_tokens", "cache_read"),
    ("output_tokens", "output"),
)
TRIAL_EVENTS = ("trial_start", "trial_end", "trial_interrupted")
AGENTS = ("oracle", "holdfast", "terminus2")
HARNESS_FILES = (
    "bench/harbor/anthropic_proxy.py",
    "bench/harbor/holdfast_agent.py",
    "bench/harbor/holdfast_loop.py",
    "bench/harbor/holdfast_server.ts",
    "bench/harbor/run_tb.py",
    "bench/harbor/child_guard.py",
    "services/bench-adapters/holdfast_client.py",
    "services/bench-adapters/profile_database.py",
)
DENOMINATOR = (
    "Every pair whose two agent trials ended stays in the denominator, except a pair in which the proxy refused "
    "a request because the whole budget was used: other tasks spent that money, so the pair is left out for both "
    "agents, with reason budget. A harbor error, an agent timeout, a cap hit, "
    "or an agent that did not finish counts as a failure. An API error, a broken reply, or a model refusal "
    "(stop_reason refusal, for example from the API's cyber safeguards) counts as a failure when it ends the "
    "trial's last model call; one the agent recovered from does not. Model refusals are counted per agent from "
    "the proxy ledger."
)
HOLDFAST_PROMPT_NOTE = (
    "The Holdfast agent's system prompt states the step API limit (4096 output tokens per reply, "
    "reasoning included) and asks for long files to be written in several smaller commands. "
    "Terminus 2 runs with its own prompt, unchanged."
)


PREVIOUS_RUN = (
    "This is the second comparison run. The first one (preregistration sha256 "
    "24bb111ce78cfd818e6c39b42e43d577f3f698aee393540945c024742bcb2be5, 2026-12-11 00:47Z to 01:38Z, files in first-run/) "
    "is not used: the API refused 101 replies of one trial of feal-differential-cryptanalysis and then suspended the "
    "model for this API account for one hour, so 251 of its 506 calls came back as 403. Its results were known when this "
    "document was written: four pairs had finished without an API error (Holdfast passed 2, Terminus 2 passed 3). Changed "
    "since then: the tasks under Excluded tasks, and the rules under Account protection. The agents, their prompts, the "
    "model, the effort, the caps per trial, the seed and the pass rule are the same. Every remaining task runs again for "
    "both agents, including those four. The spend of the first run and of development, 3.43 USD, is taken off the budget."
)
EXCLUSION_NOTE = (
    "Removed from the sample before this run, and not replaced: feal-differential-cryptanalysis asks for a key recovery "
    "attack on a cipher and git-leak-recovery for a leaked secret. Such requests can trigger the API's cyber safeguards, "
    "and in the first run the first of them did. The comparison says nothing about tasks of this kind."
)
GUARD_NOTE = (
    f"After {anthropic_proxy.REFUSALS_PER_TRIAL} model refusals in a row the proxy sends no further request of that trial; "
    "the trial fails with the reason refusal_limit. The rule is the same for both agents. "
    f"After {anthropic_proxy.REFUSALS_PER_RUN} model refusals in total, or after one reply with status 401, 402 or 403 or "
    "an empty prepaid balance, the proxy sends nothing more and the run ends with exit code 7. A trial that was running "
    "then is not an agent result: it gets no trial_end, and the interruption rule applies to it."
)
HALT_EXIT = 7


def harness_sha256():
    root = Path(__file__).resolve().parents[2]
    return {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in HARNESS_FILES}


KNOWN_CONFIG = {
    "tasks_dir", "harbor_bin", "out_dir", "key_file", "budget_usd", "trial_cap_usd",
    "reserve_usd", "effort", "seed", "n_tasks", "model", "holdfast_profile", "markers",
    "repo_root", "parallel_pairs", "exclude_tasks",
}
REQUIRED_CONFIG = {
    "tasks_dir", "harbor_bin", "out_dir", "key_file", "trial_cap_usd", "reserve_usd",
    "effort", "seed", "repo_root",
}


class ConfigError(ValueError):
    """The config, selection, or preregistration cannot be used."""


def r10(value):
    if value is None:
        return None
    return float(round(value, 10))


def wilson(k, n, z=Z95):
    """Wilson score 95% interval as [low, high], or None when n is 0."""
    if not n:
        return None
    phat = k / n
    z2 = z * z
    denom = 1.0 + z2 / n
    centre = (phat + z2 / (2.0 * n)) / denom
    half = z * math.sqrt(phat * (1.0 - phat) / n + z2 / (4.0 * n * n)) / denom
    return [min(1.0, max(0.0, r10(centre - half))), min(1.0, max(0.0, r10(centre + half)))]


def mcnemar_p(b, c):
    """Exact two-sided McNemar p. p is 1 when there is no discordant pair.

    b is Holdfast passed and Terminus 2 failed. c is the opposite.
    """
    discordant = int(b) + int(c)
    if discordant == 0:
        return 1.0
    limit = min(int(b), int(c))
    term = 1
    total = 1
    for index in range(1, limit + 1):
        term = term * (discordant - index + 1) // index
        total += term
    probability = Fraction(2 * total, 1 << discordant)
    return float(min(probability, Fraction(1)))


def median_numbers(values):
    ordered = sorted(values)
    if not ordered:
        return None
    mid = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2


def _require_string(cfg, key):
    value = cfg[key]
    if not isinstance(value, str) or not value:
        raise ConfigError(f"{key} must be a non-empty string")


def _require_number(cfg, key, minimum=0, positive=False):
    value = cfg[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"{key} must be a number")
    if value < minimum or (positive and value <= 0):
        raise ConfigError(f"{key} is out of range")


def _require_int(cfg, key, minimum=None):
    value = cfg[key]
    if isinstance(value, bool) or not isinstance(value, int):
        raise ConfigError(f"{key} must be an integer")
    if minimum is not None and value < minimum:
        raise ConfigError(f"{key} is out of range")


def validate_config(raw):
    if not isinstance(raw, dict):
        raise ConfigError("config must be a JSON object")
    unknown = sorted(set(raw) - KNOWN_CONFIG)
    if unknown:
        raise ConfigError("unknown config keys: " + ", ".join(unknown))
    missing = sorted(REQUIRED_CONFIG - set(raw))
    if missing:
        raise ConfigError("missing config keys: " + ", ".join(missing))
    cfg = {
        "budget_usd": 60,
        "n_tasks": 30,
        "model": "claude-sonnet-5-5",
        "holdfast_profile": "C4-compact",
        "markers": [],
        "parallel_pairs": 1,
        "exclude_tasks": [],
    }
    cfg.update(raw)
    for key in ("tasks_dir", "harbor_bin", "out_dir", "key_file", "effort", "model", "holdfast_profile", "repo_root"):
        _require_string(cfg, key)
    _require_number(cfg, "budget_usd", minimum=0)
    _require_number(cfg, "trial_cap_usd", minimum=0, positive=True)
    _require_number(cfg, "reserve_usd", minimum=0)
    _require_int(cfg, "seed")
    _require_int(cfg, "n_tasks", minimum=1)
    _require_int(cfg, "parallel_pairs", minimum=1)
    if cfg["parallel_pairs"] > MAX_PARALLEL_PAIRS:
        raise ConfigError("parallel_pairs is out of range")
    markers = cfg["markers"]
    if not isinstance(markers, list) or not all(isinstance(item, str) for item in markers):
        raise ConfigError("markers must be a list of paths")
    excluded = cfg["exclude_tasks"]
    if not isinstance(excluded, list) or not all(isinstance(item, str) for item in excluded):
        raise ConfigError("exclude_tasks must be a list of task names")
    return cfg


def load_config(path):
    with open(path, encoding="utf-8") as handle:
        raw = json.load(handle)
    return validate_config(raw)


def iso(when):
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return when.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def parse_deadline(value):
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def aware(when):
    if when.tzinfo is None:
        return when.replace(tzinfo=timezone.utc)
    return when.astimezone(timezone.utc)


def num_arg(value):
    text = format(Decimal(str(value)), "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text or "0"


# Pairs append to results.jsonl while other threads read it. Only this process writes the file (the flock in
# main), so one lock is enough to keep a reader from seeing half a row.
JSONL_LOCK = threading.Lock()


def read_jsonl(path):
    path = Path(path)
    if not path.is_file():
        return []
    with JSONL_LOCK:
        text = path.read_text(encoding="utf-8")
    rows = []
    for line in text.splitlines():
        if line.strip():
            rows.append(json.loads(line))
    return rows


def append_jsonl(path, row):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(row, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n").encode("utf-8")
    with JSONL_LOCK:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)


def file_sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def dataset_sha256(sha_map):
    lines = [f"{name} {sha_map[name]}" for name in sorted(sha_map)]
    return hashlib.sha256(("\n".join(lines) + "\n").encode("utf-8")).hexdigest()


def results_path(cfg):
    return Path(cfg["out_dir"]) / "results.jsonl"


def ledger_path(cfg):
    return Path(cfg["out_dir"]) / "ledger.jsonl"


def selection_path(cfg):
    return Path(cfg["out_dir"]) / "selection.json"


def evidence_dir(cfg):
    return Path(cfg["repo_root"]) / "docs" / "evidence" / "terminal-bench"


def public_path(path, home=None):
    """Path for committed evidence: the home directory is written as ~."""
    text = str(path)
    root = str(home if home is not None else Path.home()).rstrip("/")
    if root and (text == root or text.startswith(root + "/")):
        return "~" + text[len(root):]
    return text


def marker_hit(cfg):
    return any(Path(path).exists() for path in cfg["markers"])


def compose_project(directory_name):
    """Compose project name Harbor gives a trial directory: lowercased name plus __env."""
    cleaned = []
    for char in str(directory_name).lower():
        if char.isascii() and (char.isalnum() or char in "_-"):
            cleaned.append(char)
        else:
            cleaned.append("-")
    text = "".join(cleaned) + "__env"
    if not text[0].isascii() or not text[0].isalnum():
        text = "0" + text
    return text


def _docker_ids(text):
    return [line.strip() for line in str(text).splitlines() if line.strip()]


def _remove_compose_project(runner, project):
    label = f"label=com.docker.compose.project={project}"
    rc, tail = runner.run(["docker", "ps", "-aq", "--filter", label], base_env(), None, 120)
    if rc != 0:
        return 1
    ids = _docker_ids(tail)
    if ids:
        rc, _tail = runner.run(["docker", "rm", "-f", *ids], base_env(), None, 120)
        if rc != 0:
            return 1
    for kind in ("network", "volume"):
        rc, tail = runner.run(["docker", kind, "ls", "-q", "--filter", label], base_env(), None, 120)
        if rc != 0:
            return 1
        names = _docker_ids(tail)
        if names:
            rc, _tail = runner.run(["docker", kind, "rm", *names], base_env(), None, 120)
            if rc != 0:
                return 1
    rc, tail = runner.run(["docker", "ps", "-aq", "--filter", label], base_env(), None, 120)
    if rc != 0 or _docker_ids(tail):
        return 1
    return 0


def cleanup_open_trials(cfg, runner):
    """Remove containers, networks, and volumes of trials that have no trial_end. Never prune."""
    rows = read_jsonl(results_path(cfg))
    ended = {row.get("trial_id") for row in rows if row.get("event") == "trial_end"}
    open_ids = []
    for row in rows:
        trial_id = row.get("trial_id")
        if row.get("event") == "trial_start" and isinstance(trial_id, str) and trial_id not in ended and trial_id not in open_ids:
            open_ids.append(trial_id)
    for trial_id in open_ids:
        jobs = Path(cfg["out_dir"]) / "jobs" / trial_id
        if not jobs.is_dir():
            continue
        for child in sorted(path for path in jobs.iterdir() if path.is_dir()):
            if _remove_compose_project(runner, compose_project(child.name)) != 0:
                return 1
    return 0


def _whole_seconds(value):
    """A positive TOML number as whole seconds, rounded up, or None. task.toml files use floats (900.0)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
        return None
    return math.ceil(value)


def task_timeouts(cfg, task):
    path = Path(cfg["tasks_dir"]) / task / "task.toml"
    try:
        with open(path, "rb") as handle:
            document = tomllib.load(handle)
    except (OSError, tomllib.TOMLDecodeError) as exc:
        raise ConfigError(f"{task} task.toml: {exc}") from exc

    def section(name):
        value = document.get(name)
        return value if isinstance(value, dict) else {}

    timeout = _whole_seconds(section("agent").get("timeout_sec"))
    if not timeout:
        raise ConfigError(f"{task} is missing agent.timeout_sec")
    verifier_timeout = _whole_seconds(section("verifier").get("timeout_sec")) or 0
    build_timeout = _whole_seconds(section("environment").get("build_timeout_sec")) or 600
    return {"agent": timeout, "verifier": verifier_timeout, "build": build_timeout}


def need_seconds(limits, pending_count):
    return int(pending_count) * (int(limits["agent"]) + 300) + 600


def start_order(cfg, order):
    """Sampled indices, longest need first, ties in sampled order."""
    needs = [need_seconds(task_timeouts(cfg, task), 2) for task in order]
    return sorted(range(len(order)), key=lambda index: (-needs[index], index))


def agent_order(index):
    return ("holdfast", "terminus2") if index % 2 == 0 else ("terminus2", "holdfast")


def image_bytes(cfg, order):
    """Disk use of each task image, from the measured image-sizes.json."""
    path = evidence_dir(cfg) / "image-sizes.json"
    sizes = {}
    try:
        images = json.loads(path.read_text(encoding="utf-8"))["images"]
        for task in order:
            entry = images[task]
            size = entry["disk_bytes"]
            if isinstance(size, bool) or not isinstance(size, int) or not 0 < size <= IMAGE_DISK_LIMIT:
                raise ConfigError(f"image-sizes.json: {task} does not fit the disk limit")
            if entry["image"] != read_docker_image(cfg["tasks_dir"], task):
                raise ConfigError(f"image-sizes.json: {task} names another image")
            sizes[task] = size
    except (OSError, ValueError, KeyError, TypeError) as exc:
        if isinstance(exc, ConfigError):
            raise
        raise ConfigError(f"image-sizes.json cannot be used: {type(exc).__name__}: {exc}") from exc
    return sizes


def oracle_need(limits):
    return int(limits["agent"]) + 300 + 600


def harbor_timeout(cfg, task):
    limits = task_timeouts(cfg, task)
    return limits["agent"] + limits["verifier"] + limits["build"] + 1200


def is_cap_refusal(row):
    """A request the proxy refused because of a spending cap, not because of an account protection rule."""
    return row.get("event") == "refused" and row.get("reason") not in anthropic_proxy.GUARD_REASONS


def pass_reasons(agent, reward, reward_valid, exception_type, error, metadata, ledger_rows):
    """Return (passed, sorted reasons) for one trial. The oracle uses the harbor result only."""
    reasons = []
    if error is not None:
        reasons.append("harbor_error")
    if isinstance(reward, bool) or not isinstance(reward, (int, float)) or float(reward) != 1.0 or reward_valid is False:
        reasons.append("no_valid_reward")
    if exception_type:
        reasons.append("exception")
    if agent != "oracle":
        if any(is_cap_refusal(row) for row in ledger_rows):
            reasons.append("cap")
        if any(row.get("event") == "refused" and row.get("reason") == "REFUSAL_LIMIT" for row in ledger_rows):
            reasons.append("refusal_limit")
        ends = [row for row in ledger_rows if row.get("event") == "end"]
        if not ends:
            reasons.append("no_model_call")
        else:
            last = ends[-1]
            status = last.get("status")
            if isinstance(status, bool) or not isinstance(status, int) or status >= 400:
                reasons.append("last_call_error")
            if last.get("incomplete") is True:
                reasons.append("last_call_incomplete")
            if last.get("stop_reason") == "refusal":
                reasons.append("last_call_refusal")
        if agent == "holdfast":
            stop = metadata.get("stop_reason") if isinstance(metadata, dict) else None
            if stop != "completed":
                reasons.append("agent_not_completed")
    unique = sorted(set(reasons))
    return (not unique), unique


def git_state(repo_root):
    """HEAD sha, or ConfigError when rev-parse fails or a tracked file other than Makefile is dirty."""
    env = os.environ.copy()
    env.pop("GIT_DIR", None)
    env.pop("GIT_WORK_TREE", None)
    rev = subprocess.run(
        ["git", "-C", str(repo_root), "rev-parse", "HEAD"],
        capture_output=True, text=True, env=env, check=False,
    )
    if rev.returncode != 0:
        raise ConfigError("git rev-parse HEAD failed")
    sha = rev.stdout.strip()
    status = subprocess.run(
        ["git", "-C", str(repo_root), "status", "--porcelain", "--untracked-files=no"],
        capture_output=True, text=True, env=env, check=False,
    )
    if status.returncode != 0:
        raise ConfigError("git status failed")
    dirty = []
    for line in status.stdout.splitlines():
        if len(line) < 4:
            continue
        path = line[3:]
        if " -> " in path:
            path = path.split(" -> ", 1)[1]
        if path != "Makefile":
            dirty.append(path)
    if dirty:
        raise ConfigError("git status is not clean: " + ", ".join(dirty))
    return sha


def task_tree_sha256(tasks_dir, name):
    root = Path(tasks_dir) / name
    lines = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        filenames.sort()
        for filename in filenames:
            path = Path(dirpath) / filename
            if not path.is_file():
                continue
            relative = path.relative_to(root).as_posix()
            lines.append(f"{relative} {hashlib.sha256(path.read_bytes()).hexdigest()}")
    lines.sort()
    payload = ("\n".join(lines) + "\n").encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


class RunAborted(Exception):
    """A child was not started because the orchestrator is already aborting."""


def halt_run(runner):
    """End the run like a signal does: running trials stop and get no trial_end."""
    runner.halted = True
    runner.abort = True
    signal_live = getattr(runner, "signal_live", None)
    if signal_live is not None:
        signal_live()


def halt_rows(cfg):
    return sum(1 for row in ledger_rows(cfg) if row.get("event") == "halt")


def watch_halt(cfg, runner, seen, done, interval=1.0):
    """Runs in a thread beside the pairs. Ends the run when the proxy writes a new halt row."""
    while not done.wait(interval):
        if halt_rows(cfg) > seen:
            print("halt: the API blocked the account or refused too often", file=sys.stderr, flush=True)
            halt_run(runner)
            return


def abort_code(runner):
    if getattr(runner, "halted", False):
        return HALT_EXIT
    if getattr(runner, "abort_signal", None) == signal.SIGINT:
        return 130
    return 143


def needs_database(profile):
    return bool(profile) and profile != "C0"


def task_names(tasks_dir):
    root = Path(tasks_dir)
    names = []
    if not root.is_dir():
        raise ConfigError(f"tasks_dir is not a directory: {tasks_dir}")
    children = sorted((path for path in root.iterdir() if path.is_dir()), key=lambda path: path.name)
    for child in children:
        if (child / "task.toml").is_file():
            names.append(child.name)
    return names


def load_selection(cfg):
    path = selection_path(cfg)
    if not path.is_file():
        raise ConfigError("selection.json is missing")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ConfigError("selection.json is invalid") from exc
    if not isinstance(data, dict) or not isinstance(data.get("order"), list):
        raise ConfigError("selection.json is invalid")
    return data


def find_docker_image(value):
    if isinstance(value, dict):
        environment = value.get("environment")
        if isinstance(environment, dict) and isinstance(environment.get("docker_image"), str):
            return environment["docker_image"]
        if isinstance(value.get("docker_image"), str):
            return value["docker_image"]
        for item in value.values():
            found = find_docker_image(item)
            if found:
                return found
    return None


def read_docker_image(tasks_dir, task):
    path = Path(tasks_dir) / task / "task.toml"
    with open(path, "rb") as handle:
        image = find_docker_image(tomllib.load(handle))
    if not image:
        raise ConfigError(f"docker_image missing from {task}")
    return image


def parse_time(value):
    if not isinstance(value, str) or not value:
        return None
    text = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        return None


def execution_seconds(payload):
    block = payload.get("agent_execution") if isinstance(payload, dict) else None
    if not isinstance(block, dict):
        return None
    started = parse_time(block.get("started_at"))
    finished = parse_time(block.get("finished_at"))
    if started is None or finished is None:
        return None
    return (finished - started).total_seconds()


def unpacked_result(payload):
    reward = None
    reward_valid = None
    exception_type = None
    metadata = None
    if not isinstance(payload, dict):
        return reward, reward_valid, exception_type, None, metadata
    verifier = payload.get("verifier_result")
    if isinstance(verifier, dict):
        rewards = verifier.get("rewards")
        if isinstance(rewards, dict) and "reward" in rewards:
            reward = rewards.get("reward")
    if "reward_valid" in payload:
        reward_valid = payload.get("reward_valid")
    info = payload.get("exception_info")
    if isinstance(info, dict):
        exception_type = info.get("exception_type")
    agent_result = payload.get("agent_result")
    if isinstance(agent_result, dict):
        metadata = agent_result.get("metadata")
    return reward, reward_valid, exception_type, execution_seconds(payload), metadata


def reward_passed(reward, reward_valid):
    if isinstance(reward, bool) or not isinstance(reward, (int, float)):
        return False
    return float(reward) == 1.0 and reward_valid is not False


def empty_usage():
    return {source: 0 for source, _name in TOKEN_FIELDS}


def ledger_rows(cfg):
    path = ledger_path(cfg)
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def ledger_for_trial(cfg, trial_id):
    """(usd, usage, proxy cap refusals, model refusals) for one trial id."""
    usage = empty_usage()
    total = Decimal(0)
    refused = 0
    model_refusals = 0
    if not trial_id:
        return anthropic_proxy.as_number(total), usage, refused, model_refusals
    for row in ledger_rows(cfg):
        if row.get("trial") != trial_id:
            continue
        if row.get("event") == "end":
            total += Decimal(str(row.get("cost_usd", 0)))
            raw = row.get("usage") if isinstance(row.get("usage"), dict) else {}
            for source, _name in TOKEN_FIELDS:
                value = raw.get(source, 0)
                if isinstance(value, bool) or not isinstance(value, int):
                    continue
                usage[source] += value
            if row.get("stop_reason") == "refusal":
                model_refusals += 1
        elif is_cap_refusal(row):
            refused += 1
    return anthropic_proxy.as_number(total), usage, refused, model_refusals


def spent_usd(cfg):
    """Global spend from the proxy Ledger, including a dangling start reserve."""
    path = ledger_path(cfg)
    if not path.is_file():
        return Decimal(0)
    ledger = anthropic_proxy.Ledger(
        str(path),
        cfg["budget_usd"],
        cfg["trial_cap_usd"],
        cfg["reserve_usd"],
    )
    return ledger.global_usd


def over_budget(cfg, trials):
    """True when spend so far plus `trials` per-trial caps, each with its request margin, would exceed the budget."""
    spent = spent_usd(cfg)
    cap = Decimal(str(cfg["trial_cap_usd"])) + REQUEST_MARGIN_USD
    budget = Decimal(str(cfg["budget_usd"]))
    return spent + cap * trials > budget, spent


def has_trial_row(cfg):
    path = results_path(cfg)
    if not path.is_file():
        return False
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except json.JSONDecodeError:
            return True
        if isinstance(row, dict) and str(row.get("event", "")).startswith("trial_"):
            return True
    return False


def agents_ended(rows, index):
    """True when both agent trials of the pair have their trial_end."""
    return {"holdfast", "terminus2"} <= {
        row.get("agent") for row in rows if row.get("event") == "trial_end" and row.get("index") == index
    }


def has_pair_end(cfg, index):
    return any(row.get("event") == "pair_end" and row.get("index") == index for row in read_jsonl(results_path(cfg)))


def load_profile_database(repo_root):
    import importlib.util
    path = Path(repo_root) / "services" / "bench-adapters" / "profile_database.py"
    spec = importlib.util.spec_from_file_location("holdfast_b34_profile_database", path)
    if spec is None or spec.loader is None:
        raise ConfigError("profile_database.py is missing")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def use_b34_container(module, name=PROFILE_DB_CONTAINER):
    module.CONTAINER_NAME = name
    return module


class SubprocessHandle:
    def __init__(self, proc, write_fd=None):
        self.proc = proc
        self.write_fd = write_fd
        self._write_open = write_fd is not None
        self.stderr_tail = []
        thread = threading.Thread(target=self._drain_stderr, daemon=True)
        thread.start()

    def _drain_stderr(self):
        stream = self.proc.stderr
        if stream is None:
            return
        for line in stream:
            self.stderr_tail.append(line)
            del self.stderr_tail[:-40]

    def readline(self):
        stream = self.proc.stdout
        if stream is None:
            return ""
        return stream.readline()

    def close_write(self):
        if not self._write_open:
            return
        self._write_open = False
        try:
            os.close(self.write_fd)
        except OSError:
            pass


class Runner:
    """Default external actions. Tests replace this object.

    Every child is started through child_guard.py. The guard's stdin is a pipe
    this process alone holds, so a dead orchestrator (including SIGKILL) makes
    the guard stop the child's process group. stop() signals the guard process,
    not its process group: the guard shares this process's group.
    """

    def __init__(self):
        self.lock_fd = None
        self.abort = False
        self.abort_signal = None
        self._live = []
        self._live_lock = threading.RLock()

    def _guard_argv(self, cmd):
        guard = Path(__file__).resolve().parent / "child_guard.py"
        return [sys.executable, str(guard), "--", *[str(part) for part in cmd]]

    def _stop_pid(self, pid):
        try:
            os.kill(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass

    def _spawn(self, cmd, env, cwd, stdout, stderr):
        # trial_start is recorded before the child exists. A signal in that
        # window must not leave a new child running after signal_live returns.
        if self.abort:
            raise RunAborted()
        read_fd, write_fd = os.pipe()
        os.set_inheritable(read_fd, True)
        os.set_inheritable(write_fd, False)
        pass_fds = [read_fd]
        child_env = {str(key): str(value) for key, value in env.items()}
        if self.lock_fd is not None:
            os.set_inheritable(self.lock_fd, True)
            pass_fds.append(self.lock_fd)
            child_env["HOLDFAST_LOCK_FD"] = str(self.lock_fd)
        try:
            proc = subprocess.Popen(
                self._guard_argv(cmd),
                env=child_env,
                cwd=None if cwd is None else str(cwd),
                stdin=read_fd,
                stdout=stdout,
                stderr=stderr,
                close_fds=True,
                pass_fds=tuple(pass_fds),
                text=True,
            )
        except Exception:
            os.close(read_fd)
            os.close(write_fd)
            raise
        os.close(read_fd)
        with self._live_lock:
            self._live.append(proc)
        if self.abort:
            self._stop_pid(proc.pid)
        return proc, write_fd

    def _forget(self, proc):
        with self._live_lock:
            self._live = [item for item in self._live if item is not proc]

    def signal_live(self):
        with self._live_lock:
            procs = list(self._live)
        for proc in procs:
            if proc.poll() is not None:
                continue
            try:
                os.kill(proc.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass

    def run(self, cmd, env, cwd, timeout):
        if self.abort:
            return abort_code(self), ""
        try:
            proc, write_fd = self._spawn(cmd, env, cwd, subprocess.PIPE, subprocess.PIPE)
        except RunAborted:
            return abort_code(self), ""
        open_write = True

        def close_write():
            nonlocal open_write
            if not open_write:
                return
            open_write = False
            try:
                os.close(write_fd)
            except OSError:
                pass

        try:
            try:
                out, err = proc.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                if proc.poll() is None:
                    try:
                        os.kill(proc.pid, signal.SIGTERM)
                    except (ProcessLookupError, PermissionError):
                        pass
                close_write()
                out, err = proc.communicate()
                rc = proc.returncode
                if rc in (0, None):
                    rc = 124
                tail = ((out or "") + (err or ""))[-8000:]
                return rc, tail
            rc = proc.returncode if proc.returncode is not None else 1
            tail = ((out or "") + (err or ""))[-8000:]
            return rc, tail
        finally:
            close_write()
            self._forget(proc)

    def start(self, cmd, env, cwd):
        if self.abort:
            raise RunAborted()
        proc, write_fd = self._spawn(cmd, env, cwd, subprocess.PIPE, subprocess.PIPE)
        return SubprocessHandle(proc, write_fd)

    def stop(self, handle):
        proc = getattr(handle, "proc", None)
        if proc is None:
            return
        if proc.poll() is None:
            try:
                os.kill(proc.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                proc.terminate()
        if hasattr(handle, "close_write"):
            handle.close_write()
        try:
            proc.wait(timeout=70)
        except subprocess.TimeoutExpired:
            try:
                os.kill(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                proc.kill()
            proc.wait(timeout=5)
        self._forget(proc)

    def start_profile_database(self, repo_root, name=PROFILE_DB_CONTAINER):
        self._profile_root = repo_root
        module = use_b34_container(load_profile_database(repo_root), name)
        return module.start_profile_database(repo_root)

    def stop_profile_database(self, name=PROFILE_DB_CONTAINER):
        root = getattr(self, "_profile_root", None)
        if not root:
            raise RuntimeError("profile database was not started")
        module = use_b34_container(load_profile_database(root), name)
        module.stop_profile_database()

    def http_get_json(self, url):
        parsed = urlsplit(url)
        if parsed.hostname not in ("127.0.0.1", "localhost", "::1"):
            raise RuntimeError("refusing non-local URL")
        with urllib.request.urlopen(url, timeout=30) as response:
            return json.loads(response.read().decode("utf-8"))

    def now(self):
        return datetime.now(timezone.utc)


def select(cfg):
    cfg = validate_config(cfg)
    names = task_names(cfg["tasks_dir"])
    hashes = {}
    for name in names:
        hashes[name] = hashlib.sha256((Path(cfg["tasks_dir"]) / name / "task.toml").read_bytes()).hexdigest()
    if cfg["n_tasks"] > len(names):
        raise ConfigError(f"n_tasks {cfg['n_tasks']} exceeds n_available {len(names)}")
    order = random.Random(cfg["seed"]).sample(list(names), cfg["n_tasks"])
    excluded = cfg["exclude_tasks"]
    if len(set(excluded)) != len(excluded) or set(excluded) - set(order):
        raise ConfigError("exclude_tasks must name sampled tasks, each once")
    order = [name for name in order if name not in excluded]
    payload = {
        "n_available": len(names),
        "n_tasks": len(order),
        "order": order,
        "seed": cfg["seed"],
        "sha256": hashes,
    }
    path = selection_path(cfg)
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ConfigError("refusing to overwrite an unreadable selection.json") from exc
        if existing != payload:
            raise ConfigError("refusing to overwrite a different selection")
        return payload
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return payload


def parallel_note(count):
    return (
        f"At most {count} pairs run at the same time. Within a pair the "
        "trials stay sequential. Every trial has its own containers with the task's own CPU and memory "
        "limits, its own Holdfast API and its own database. For the stop rule, a running pair counts like the "
        "pair that wants to start; a pair that does not fit the budget beside running pairs waits "
        "for one to finish, and the run stops when it does not fit with none running. "
        f"The task images of the running pairs may use at most {IMAGE_DISK_LIMIT / 10**9:g} GB together, by the "
        "measured sizes in image-sizes.json. When the next pair does not fit that limit, the first later pair that "
        "does is started, and the passed one is tried again whenever a pair ends."
    )


def render_prereg_md(doc, digest):
    caps = doc["caps"]
    order = ", ".join(doc["order"])
    lines = [
        "# Terminal-Bench 2 preregistration",
        "",
        "This preregistration is fixed before the first trial of this run. Nothing in it changes after that trial.",
        "",
        "## Previous run",
        "",
        doc["previous_run"],
        "",
        "## Excluded tasks",
        "",
        f"{', '.join(doc['excluded_tasks']) or 'none'}. {doc['exclusion_note']}",
        "",
        "## Account protection",
        "",
        doc["account_protection"],
        "",
        "## Setup",
        "",
        f"Harbor version: {doc['harbor_version']}.",
        f"Dataset digest: {doc['dataset_sha256']}. The digest covers every file of the sampled tasks.",
        f"Seed: {doc['seed']}.",
        f"Tasks ({doc['n_sampled']} sampled of {doc['n_available']}, {doc['n_tasks']} run), in preregistered order: {order}.",
        f"Model: {doc['model']}.",
        f"Effort: {doc['effort']}.",
        f"Holdfast profile: {doc['holdfast_profile']}.",
        f"preregistration.json sha256: {digest}.",
        f"Command: `{doc['command']}`. The config is in preregistration.json; the argv of every run is in summary.json.",
        "",
        "## Temperature",
        "",
        "Holdfast sends temperature 1.0. Terminus 2 sends none. Both are the API default.",
        "",
        "## max_tokens",
        "",
        "The Holdfast step API allows at most 4096 tokens, including thinking. Terminus 2 uses the litellm model default. The asymmetry is part of the comparison and is not equalized.",
        "",
        "## Agent prompts",
        "",
        doc["holdfast_prompt"],
        "",
        "build-cython-ext is in the sample and was run during development (Holdfast smoke round r1 passed, oracle failed). No prompt change came from it.",
        "",
        "## Harness code",
        "",
        "sha256 of the harness files at preregistration:",
        "",
        *[f"- {name}: {digest_value}" for name, digest_value in sorted(doc["harness_sha256"].items())],
        "",
        "## Proxy rewrites",
        "",
        'The proxy adds top-level cache_control {"type": "ephemeral"} only when the request has no cache_control key anywhere in the body. Effort is set on every request. Nothing else changes.',
        "",
        "## Caps",
        "",
        f"Per-trial cap: {caps['trial_cap_usd']} USD. The per-trial cap can be passed by at most the last request.",
        f"Global budget: {caps['budget_usd']} USD.",
        f"Configured reserve floor: {caps['reserve_usd']} USD.",
        "The global budget includes the oracle check, the smoke run, and the comparison.",
        "The per-trial cap counts the cost of the usage the API reported. The worst-case charge of a broken reply counts against the global budget only, because it depends on max_tokens and so differs between the agents.",
        "Each request reserves its worst-case cost: max(configured reserve, max_tokens times the output price plus one token per body byte and 2000 provider tokens times the higher of the input price and the cache-write price), per million. A missing or non-positive max_tokens counts as 128000. An incomplete request (one that was sent and did not end with an explicit upstream status of 400 or more) is charged at that worst-case reserve. A connect failure and an explicit status of 400 or more cost 0.",
        "",
        "## Stop rule",
        "",
        f"Before starting a pair, stop when spent + 2 × (per-trial cap + {REQUEST_MARGIN_USD} USD) would exceed the global budget. The {REQUEST_MARGIN_USD} USD are room for the worst case of the last request of a trial with 128000 output tokens and a body of up to 86000 bytes. A larger request can need more; the proxy refuses any request whose worst case does not fit the global budget. A budget stop ends the run. A pair that was not run or not finished is listed with its reason: budget (it was waiting when a budget stop came, or the used-up global budget cut one of its trials off), time (it did not fit the time left), or not finished. Do not select a different subset.",
        "",
        "## Parallel pairs",
        "",
        parallel_note(doc["parallel_pairs"]),
        "",
        "## Schedule",
        "",
        "need = (number of agent trials still to run) × (agent.timeout_sec + 300) + 600 seconds, from task.toml. A task without agent.timeout_sec is refused. oracle_need = agent.timeout_sec + 300 + 600.",
        "Start order is longest need first, then the sampled index. Indices, trial ids, and the even/odd agent parity stay those of the sampled order.",
        "A pair that does not fit (now + need is after the deadline) is deferred and the next pair is tried. The need is checked again whenever a pair had to wait. The comparison has one 8-hour host window. Pairs left over may run later in ordinary gaps, under the same rule.",
        "`run` never starts an oracle. `oracle-sample` runs the oracles of finished pairs afterwards, longest first, when now + oracle_need is within its deadline. It refuses to start while a pair that is not finished still fits the time and the budget.",
        "",
        "## Pass rule",
        "",
        "A trial passes only when the reward is a valid 1 and none of these reasons apply: harbor_error, no_valid_reward, exception, cap, last_call_error, last_call_incomplete, last_call_refusal, refusal_limit, agent_not_completed, no_model_call. A valid reward of 1 with any other reason is not a pass. The oracle is judged on the harbor result alone: no error, no exception, and a valid reward of 1.",
        "agent_not_completed means Holdfast metadata is missing or its stop_reason is not completed. no_model_call means the ledger has no end row for the trial. The last model call is the last end row.",
        "verifier_passed is the valid reward of 1 alone and is reported beside the pass count.",
        "",
        "## Limits",
        "",
        "Product limits: 4096 output tokens per reply including reasoning, 512 messages, 131072 bytes of non-tool content (413 INPUT_LIMIT), and a 150 s model timeout per step.",
        "Adapter limits for this bench client: 900000 request bytes, tool output cut to 16000 characters, 400 steps, and a 180 s client timeout per step. The bench client's exchange log is cleared before each step, so its 32 MB exchange limit is not a trial limit.",
        "Terminus 2 summarizes its history instead.",
        "",
        "## Agent order",
        "",
        "Holdfast runs before Terminus 2 when the index is even. Terminus 2 runs before Holdfast when the index is odd. The oracle does not influence which tasks are run or counted.",
        "",
        "## Interruption",
        "",
        'A killed orchestrator is not an agent result. A trial_start without a matching trial_end is rerun once with attempt + 1 after a trial_interrupted row, after the first attempt\'s processes and containers are gone. A second interruption of the same trial is a trial_end with passed false and error "interrupted twice". Indices with pair_end are never rerun. The interrupted attempt\'s spend stays in the ledger and in the budget.',
        "",
        "## Metrics",
        "",
        "Primary analysis (labelled primary): pass counts per agent over every pair in the denominator, in sampled order, with Wilson 95% intervals, paired exact two-sided McNemar (b = Holdfast passed and Terminus 2 failed, c = Holdfast failed and Terminus 2 passed), cost, tokens, time, and per-agent counts of model refusals and upstream stop reasons (for example max_tokens) from the proxy ledger.",
        "",
        "Secondary analysis (labelled secondary): the same metrics on the subset of those tasks where the oracle passed. The oracle never removes a task from the primary denominator. Primary tasks with no oracle trial_end are listed as oracle_not_run.",
        "",
        "## Denominator",
        "",
        doc["denominator"],
        "",
        "## Images",
        "",
        "Before each pair, pull the docker_image named in task.toml. After it, remove exactly that image. Do not prune.",
        "image-sizes.json holds the measured disk use of every sampled image (compressed layers plus unpacked content). What the containers write is not part of the image limit.",
        "",
    ]
    return "\n".join(lines)


def harbor_version(cfg, runner):
    rc, tail = runner.run([cfg["harbor_bin"], "--version"], dict(os.environ), cfg["repo_root"], 60)
    if rc != 0:
        raise ConfigError(f"harbor --version failed: {tail.strip()}")
    # The output can carry interpreter warnings with local paths; only the number is published.
    found = re.search(r"(?<![\w.])\d+\.\d+\.\d+(?![\w.])", tail)
    if found is None:
        raise ConfigError("harbor --version printed no version number")
    return found.group(0)


RUN_COMMAND = "bench/harbor/run_tb.py --config <config> run --max-pairs <n> --deadline <UTC>"


def public_config(cfg):
    """The config as published: no key file, no host marker paths, the home directory as ~."""
    return {
        key: public_path(value) if isinstance(value, str) else value
        for key, value in cfg.items() if key not in ("key_file", "markers")
    }


def build_prereg_document(cfg, runner):
    selection = load_selection(cfg)
    version = harbor_version(cfg, runner)
    order = list(selection["order"])
    trees = {name: task_tree_sha256(cfg["tasks_dir"], name) for name in order}
    needs = {}
    for name in order:
        needs[name] = need_seconds(task_timeouts(cfg, name), 2)
    ranked = start_order(cfg, order)
    profile_path = Path(cfg["repo_root"]) / "harness" / "profiles" / f"{cfg['holdfast_profile']}.json"
    if not profile_path.is_file():
        raise ConfigError(f"profile {cfg['holdfast_profile']} is missing")
    return {
        "account_protection": GUARD_NOTE,
        "excluded_tasks": list(cfg["exclude_tasks"]),
        "exclusion_note": EXCLUSION_NOTE,
        "n_sampled": cfg["n_tasks"],
        "previous_run": PREVIOUS_RUN,
        "agent_order_rule": "Holdfast runs before Terminus 2 when the index is even. Terminus 2 runs before Holdfast when the index is odd. The oracle runs only after the pairs, via oracle-sample. It does not change which tasks run or count.",
        "analyses": {
            "primary": "All pairs in the denominator, in sampled order.",
            "secondary": "The subset of those tasks where the oracle passed. Same metrics, labelled secondary. Primary tasks with no oracle trial_end are oracle_not_run.",
        },
        "caps": {
            "budget_usd": cfg["budget_usd"],
            "reserve_usd": cfg["reserve_usd"],
            "trial_cap_usd": cfg["trial_cap_usd"],
        },
        "command": RUN_COMMAND,
        "config": public_config(cfg),
        "dataset_sha256": dataset_sha256(trees),
        "denominator": DENOMINATOR,
        "effort": cfg["effort"],
        "gap_rule": "One 8-hour host window. A pair whose need does not fit is deferred and the next pair is tried. Ordinary gaps afterwards use the same need rule.",
        "git_sha": git_state(cfg["repo_root"]),
        "harbor_version": version,
        "harness_sha256": harness_sha256(),
        "holdfast_prompt": HOLDFAST_PROMPT_NOTE,
        "holdfast_profile": cfg["holdfast_profile"],
        "image_bytes": image_bytes(cfg, order),
        "image_disk_limit_bytes": IMAGE_DISK_LIMIT,
        "interruption_rule": 'A killed orchestrator is not an agent result. Rerun a trial_start without trial_end once as attempt + 1 after trial_interrupted. A second interruption is a trial_end with passed false and error "interrupted twice". pair_end indices are never rerun. Interrupted spend stays in the ledger and the budget.',
        "max_tokens": {
            "holdfast_includes_thinking": True,
            "holdfast_step_api_max": 4096,
            "terminus2": "litellm model default",
        },
        "metrics": "Pass counts per agent with Wilson 95% intervals, paired exact two-sided McNemar, cost, tokens, time, and per-agent counts of model refusals and upstream stop reasons from the proxy ledger.",
        "model": cfg["model"],
        "n_available": selection.get("n_available"),
        "n_tasks": selection.get("n_tasks"),
        "need_seconds": needs,
        "order": order,
        "parallel_note": parallel_note(cfg["parallel_pairs"]),
        "parallel_pairs": cfg["parallel_pairs"],
        "pass_rule": "A trial passes only with a valid reward of 1 and no harbor_error, no_valid_reward, exception, cap, last_call_error, last_call_incomplete, last_call_refusal, refusal_limit, agent_not_completed, or no_model_call. The oracle is judged on the harbor result alone.",
        "profile_sha256": file_sha256(profile_path),
        "proxy_rewrites": {
            "cache_control": "top-level cache_control ephemeral only when the request has no cache_control key anywhere",
            "effort": "set on every request",
            "other": "nothing else changes",
        },
        "seed": selection.get("seed", cfg["seed"]),
        "selection_sha256": file_sha256(selection_path(cfg)),
        "start_order": [order[index] for index in ranked],
        "stop_rule": f"Before starting a pair, stop when spent + 2 * (trial_cap_usd + {REQUEST_MARGIN_USD}) > budget_usd. A budget stop ends the run. Pairs left out are listed as budget, time or not finished. No task selection.",
        "task_sha256": selection.get("sha256") or {},
        "task_tree_sha256": trees,
        "temperature": {
            "holdfast": 1.0,
            "note": "Holdfast sends temperature 1.0. Terminus 2 sends none. Both are the API default.",
            "terminus2": None,
        },
    }


def prereg_bytes(cfg, runner):
    document = build_prereg_document(cfg, runner)
    return (json.dumps(document, indent=2, sort_keys=True) + "\n").encode("utf-8")


def require_preregistration(cfg, runner):
    path = evidence_dir(cfg) / "preregistration.json"
    if not path.is_file():
        raise ConfigError("preregistration.json is missing")
    existing = path.read_bytes()
    fresh = prereg_bytes(cfg, runner)
    if existing != fresh:
        try:
            old = json.loads(existing.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            old = {}
        new = json.loads(fresh.decode("utf-8"))
        if not isinstance(old, dict):
            old = {}
        differ = sorted(key for key in set(old) | set(new) if old.get(key) != new.get(key))
        raise ConfigError("preregistration.json differs: " + ", ".join(differ))
    return hashlib.sha256(existing).hexdigest()


def prereg(cfg, runner):
    cfg = validate_config(cfg)
    if has_trial_row(cfg):
        raise ConfigError("refusing to overwrite preregistration after a trial row")
    encoded = prereg_bytes(cfg, runner)
    digest = hashlib.sha256(encoded).hexdigest()
    directory = evidence_dir(cfg)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "preregistration.json").write_bytes(encoded)
    document = json.loads(encoded.decode("utf-8"))
    (directory / "preregistration.md").write_text(render_prereg_md(document, digest), encoding="utf-8")
    print(f"terminal_bench_prereg_sha256 {digest}", flush=True)
    return digest


def base_env():
    # The real key reaches the API only through the proxy key file.
    return scrub_anthropic(dict(os.environ))


def scrub_anthropic(env):
    for key in list(env):
        if key.startswith("ANTHROPIC_"):
            env.pop(key, None)
    return env


def read_ready(handle, label):
    for _ in range(50):
        line = handle.readline()
        if not line:
            break
        text = line.strip()
        if text.startswith(label + " "):
            port_text = text.split()[1]
            if not port_text.isdigit():
                raise RuntimeError(f"bad {label} line")
            return int(port_text)
    raise RuntimeError(f"missing {label}")


def harbor_base(cfg, task, trial_id):
    return [
        str(cfg["harbor_bin"]), "run",
        "-p", str(Path(cfg["tasks_dir"]) / task),
        "-e", "docker",
        "-n", "1",
        "-k", "1",
        "--max-retries", "0",
        "-o", str(Path(cfg["out_dir"]) / "jobs"),
        "--job-name", trial_id,
    ]


def work_cwd(cfg, trial_id):
    path = Path(cfg["out_dir"]) / "cwd" / trial_id
    path.mkdir(parents=True, exist_ok=True)
    return path


def write_token(cfg, trial_id):
    directory = Path(cfg["out_dir"]) / "tmp"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{trial_id}.token"
    token = secrets.token_hex(24)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, token.encode("ascii"))
        os.fchmod(fd, 0o600)
    finally:
        os.close(fd)
    return path


def proxy_command(cfg):
    script = str(Path(__file__).resolve().parent / "anthropic_proxy.py")
    return [
        sys.executable, script,
        "--port", "0",
        "--key-file", str(cfg["key_file"]),
        "--ledger", str(ledger_path(cfg)),
        "--budget-usd", num_arg(cfg["budget_usd"]),
        "--trial-cap-usd", num_arg(cfg["trial_cap_usd"]),
        "--reserve-usd", num_arg(cfg["reserve_usd"]),
        "--effort", str(cfg["effort"]),
    ]


def start_proxy(cfg, runner):
    out = Path(cfg["out_dir"])
    out.mkdir(parents=True, exist_ok=True)
    return runner.start(proxy_command(cfg), base_env(), out)


def pull_image(cfg, runner, task):
    """Fetch the task image before the trials, so a slow pull never runs into Harbor's environment timeout."""
    try:
        image = read_docker_image(cfg["tasks_dir"], task)
    except (OSError, ConfigError, tomllib.TOMLDecodeError) as exc:
        print(f"image pull skipped: {exc}", file=sys.stderr)
        return
    rc, tail = runner.run(["docker", "pull", "-q", image], base_env(), cfg["out_dir"], PULL_TIMEOUT)
    if rc != 0:
        print(f"image pull failed: {tail.strip()[-500:]}", file=sys.stderr)


def remove_image(cfg, runner, task):
    try:
        image = read_docker_image(cfg["tasks_dir"], task)
    except (OSError, ConfigError, tomllib.TOMLDecodeError) as exc:
        print(f"image rm skipped: {exc}", file=sys.stderr)
        return
    rc, tail = runner.run(["docker", "image", "rm", image], base_env(), cfg["out_dir"], 120)
    if rc != 0 and "No such image" not in tail:
        print(tail, file=sys.stderr)


def remove_leftover_images(cfg, runner, order):
    """Remove the sampled images a killed run left behind: the disk rule counts only the pairs that are running."""
    tasks = {read_docker_image(cfg["tasks_dir"], task): task for task in order}
    cmd = ["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"]
    for image in tasks:
        cmd += ["--filter", f"reference={image}"]
    rc, tail = runner.run(cmd, base_env(), cfg["out_dir"], 120)
    if rc != 0:
        print(f"image ls failed: {tail.strip()[-500:]}", file=sys.stderr)
        return 1
    for image in sorted(set(_docker_ids(tail)) & set(tasks)):
        print(f"remove leftover image {image}", flush=True)
        remove_image(cfg, runner, tasks[image])
    return 0


def locate_result(cfg, trial_id, rc, tail):
    root = Path(cfg["out_dir"]) / "jobs" / trial_id
    matches = sorted(root.glob("*/result.json")) if root.is_dir() else []
    error = None
    payload = None
    if rc != 0:
        detail = tail.strip()[:500] if tail else ""
        error = f"harbor exit {rc}" + (f": {detail}" if detail else "")
    if len(matches) != 1:
        found = f"expected exactly one result.json, found {len(matches)}"
        error = f"{error}; {found}" if error else found
    else:
        try:
            payload = json.loads(matches[0].read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            message = f"result.json: {exc}"
            error = f"{error}; {message}" if error else message
    return payload, error


def plan_trial(rows, index, task, agent):
    relevant = [
        row for row in rows
        if row.get("index") == index and row.get("task") == task and row.get("agent") == agent
        and row.get("event") in TRIAL_EVENTS
    ]
    if any(row.get("event") == "trial_end" for row in relevant):
        return "skip", None
    starts = [row for row in relevant if row.get("event") == "trial_start"]
    interrupts = [row for row in relevant if row.get("event") == "trial_interrupted"]
    if not starts:
        return "run", 1
    open_start = starts[-1]
    attempt = int(open_start.get("attempt") or 1)
    if attempt >= 2:
        return "twice", open_start
    if interrupts:
        return "run", attempt + 1
    return "interrupt", open_start


def record(rows, path, row):
    append_jsonl(path, row)
    rows.append(row)
    return row


def finish_row(cfg, runner, index, task, agent, attempt, trial_id, payload, error):
    reward, reward_valid, exception_type, seconds, metadata = unpacked_result(payload)
    rows = [row for row in ledger_rows(cfg) if row.get("trial") == trial_id]
    passed, reasons = pass_reasons(agent, reward, reward_valid, exception_type, error, metadata, rows)
    row = {
        "agent": agent,
        "agent_seconds": seconds,
        "attempt": attempt,
        "event": "trial_end",
        "exception_type": exception_type,
        "fail_reasons": reasons,
        "holdfast_metadata": metadata if agent == "holdfast" else None,
        "index": index,
        "passed": passed,
        "reward": reward,
        "reward_valid": reward_valid,
        "task": task,
        "trial_id": trial_id,
        "ts": iso(runner.now()),
        "verifier_passed": reward_passed(reward, reward_valid),
    }
    if error:
        row["error"] = error
    if agent != "oracle":
        usd, usage, refused, model_refusals = ledger_for_trial(cfg, trial_id)
        row["proxy_usd"] = usd
        row["refused_count"] = refused
        row["model_refusals"] = model_refusals
        row["usage"] = usage
    return row


def run_oracle_trial(cfg, runner, task, trial_id):
    env = base_env()
    env["HARBOR_TELEMETRY"] = "0"
    cmd = harbor_base(cfg, task, trial_id) + ["-a", "oracle", "-y", "-q"]
    return runner.run(cmd, env, work_cwd(cfg, trial_id), harbor_timeout(cfg, task))


def run_terminus_trial(cfg, runner, task, trial_id, proxy_port):
    env = scrub_anthropic(base_env())
    env["HOLDFAST_PLACEHOLDER_KEY"] = "placeholder-not-a-key"
    env["HARBOR_TELEMETRY"] = "0"
    env["LITELLM_LOCAL_MODEL_COST_MAP"] = "True"
    cmd = harbor_base(cfg, task, trial_id) + [
        "-a", "terminus-2",
        "-m", f"anthropic/{cfg['model']}",
        "--base-url", f"http://127.0.0.1:{proxy_port}/t/{trial_id}",
        "--api-key-name", "HOLDFAST_PLACEHOLDER_KEY",
        "--api-format", "anthropic_messages",
        "-y", "-q",
    ]
    return runner.run(cmd, env, work_cwd(cfg, trial_id), harbor_timeout(cfg, task))


def _cleanup(what, action, *args):
    try:
        action(*args)
    except Exception as exc:
        print(f"{what}: {type(exc).__name__}: {exc}", file=sys.stderr)


def run_holdfast_trial(cfg, runner, index, task, trial_id, proxy_port):
    # One database per pair, so pairs that run at the same time never share one.
    db_name = f"{PROFILE_DB_CONTAINER}-{index:02d}"
    server = None
    started_db = False
    try:
        db_url = None
        if needs_database(cfg["holdfast_profile"]):
            db_url = runner.start_profile_database(cfg["repo_root"], db_name)
            started_db = True
        token_path = write_token(cfg, trial_id)
        span = Path(cfg["out_dir"]) / "spans" / f"{trial_id}.jsonl"
        span.parent.mkdir(parents=True, exist_ok=True)
        env = base_env()
        env["HOLDFAST_ANTHROPIC_ENDPOINT"] = f"http://127.0.0.1:{proxy_port}/t/{trial_id}/v1"
        env["HOLDFAST_API_PORT"] = "0"
        env["HOLDFAST_TOKEN_FILE"] = str(token_path)
        env["HOLDFAST_SPAN_FILE"] = str(span)
        if db_url:
            env["HOLDFAST_DATABASE_URL"] = db_url
        tsx = str(Path(cfg["repo_root"]) / "node_modules" / ".bin" / "tsx")
        server = runner.start([tsx, "bench/harbor/holdfast_server.ts"], env, cfg["repo_root"])
        api_port = read_ready(server, "HOLDFAST_READY")
        harbor_env = base_env()
        harbor_env["PYTHONPATH"] = str(cfg["repo_root"])
        harbor_env["HARBOR_TELEMETRY"] = "0"
        cmd = harbor_base(cfg, task, trial_id) + [
            "-a", "bench.harbor.holdfast_agent:HoldfastAgent",
            "-m", cfg["model"],
            "--ak", f"endpoint=http://127.0.0.1:{api_port}",
            "--ak", f"token_file={token_path}",
            "--ak", f"profile={cfg['holdfast_profile']}",
            "-y", "-q",
        ]
        return runner.run(cmd, harbor_env, work_cwd(cfg, trial_id), harbor_timeout(cfg, task))
    finally:
        # Harbor has already judged the trial, so a failed cleanup is logged and does not replace its result.
        if server is not None:
            _cleanup("Holdfast server", runner.stop, server)
        if started_db:
            _cleanup("profile database", runner.stop_profile_database, db_name)


def launch_trial(cfg, runner, index, task, agent, trial_id, proxy_port):
    if agent == "oracle":
        return run_oracle_trial(cfg, runner, task, trial_id)
    if agent == "holdfast":
        return run_holdfast_trial(cfg, runner, index, task, trial_id, proxy_port)
    if agent == "terminus2":
        return run_terminus_trial(cfg, runner, task, trial_id, proxy_port)
    raise ConfigError(f"unknown agent {agent}")


def ensure_trial(cfg, runner, rows, path, index, task, agent, proxy_port, trial_id_for):
    if getattr(runner, "abort", False):
        return
    action, info = plan_trial(rows, index, task, agent)
    if action == "skip":
        return
    if action == "twice":
        record(rows, path, {
            "agent": agent,
            "agent_seconds": None,
            "attempt": int(info.get("attempt") or 2),
            "error": "interrupted twice",
            "event": "trial_end",
            "exception_type": None,
            "fail_reasons": ["interrupted_twice"],
            "holdfast_metadata": None,
            "index": index,
            "passed": False,
            "reward": None,
            "reward_valid": None,
            "task": task,
            "trial_id": info.get("trial_id"),
            "ts": iso(runner.now()),
            "verifier_passed": False,
            **({} if agent == "oracle" else _proxy_fields(cfg, info.get("trial_id"))),
        })
        return
    if action == "interrupt":
        attempt = int(info.get("attempt") or 1) + 1
        record(rows, path, {
            "agent": agent,
            "attempt": int(info.get("attempt") or 1),
            "event": "trial_interrupted",
            "index": index,
            "task": task,
            "trial_id": info.get("trial_id"),
            "ts": iso(runner.now()),
        })
    else:
        attempt = int(info)
    trial_id = trial_id_for(index, task, agent, attempt)
    if getattr(runner, "abort", False):
        return
    print(f"trial_start {trial_id}", flush=True)
    record(rows, path, {
        "agent": agent,
        "attempt": attempt,
        "event": "trial_start",
        "index": index,
        "task": task,
        "trial_id": trial_id,
        "ts": iso(runner.now()),
    })
    if getattr(runner, "abort", False):
        return
    try:
        rc, tail = launch_trial(cfg, runner, index, task, agent, trial_id, proxy_port)
        payload, error = locate_result(cfg, trial_id, rc, tail)
    except Exception as exc:
        if getattr(runner, "abort", False):
            return
        payload, error = None, f"{type(exc).__name__}: {exc}"
    if getattr(runner, "abort", False):
        return
    if any(
        row.get("trial") == trial_id and (row.get("event") == "halt" or row.get("reason") == "HALTED")
        for row in ledger_rows(cfg)
    ):
        halt_run(runner)
        return
    record(rows, path, finish_row(cfg, runner, index, task, agent, attempt, trial_id, payload, error))


def _proxy_fields(cfg, trial_id):
    usd, usage, refused, model_refusals = ledger_for_trial(cfg, trial_id)
    return {"proxy_usd": usd, "refused_count": refused, "model_refusals": model_refusals, "usage": usage}


def pair_trial_id(index, task, agent, attempt):
    return f"{index:02d}-{task}-{agent}-a{attempt}"


def smoke_trial_id(_index, task, _agent, attempt, tag=""):
    prefix = f"smoke-{tag}" if tag else "smoke"
    return f"{prefix}-{task}-a{attempt}"


def valid_tag(tag):
    return tag == "" or (
        len(tag) <= 32 and all(ch.isascii() and (ch.isalnum() or ch == "-") for ch in tag)
    )


def _run_tracked(cfg, runner, index, task, path, agents, kind, tag="", proxy_port=None):
    """Run the trials of one task. Starts its own proxy unless the caller passes the port of a shared one."""
    rows = read_jsonl(path)
    if kind == "pair":
        id_for = pair_trial_id
    else:
        def id_for(index_, task_, agent_, attempt_):
            return smoke_trial_id(index_, task_, agent_, attempt_, tag)
    proxy = None
    try:
        pending = [agent for agent in agents if plan_trial(rows, index, task, agent)[0] != "skip"]
        needs_proxy = any(agent != "oracle" for agent in pending)
        if needs_proxy and proxy_port is None:
            proxy = start_proxy(cfg, runner)
            proxy_port = read_ready(proxy, "PROXY_READY")
        for agent in agents:
            if getattr(runner, "abort", False):
                break
            ensure_trial(cfg, runner, rows, path, index, task, agent, proxy_port, id_for)
    finally:
        if proxy is not None:
            runner.stop(proxy)
    return rows


def pair_started(rows, index):
    return any(row.get("index") == index and row.get("event") == "trial_start" for row in rows)


def record_budget_stop(cfg, runner, rows, path, index, spent, pending):
    record(rows, path, {
        "budget_usd": anthropic_proxy.as_number(Decimal(str(cfg["budget_usd"]))),
        "event": "stop",
        "index": index,
        "pending": sorted(pending),
        "reason": "budget",
        "spent_usd": anthropic_proxy.as_number(spent),
        "trial_cap_usd": anthropic_proxy.as_number(Decimal(str(cfg["trial_cap_usd"]))),
        "ts": iso(runner.now()),
    })
    print(f"stop budget index {index}", flush=True)


def record_image(cfg, runner, rows, path, task):
    image = read_docker_image(cfg["tasks_dir"], task)
    rc, tail = runner.run(
        ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", image],
        base_env(),
        cfg["out_dir"],
        60,
    )
    digests = []
    if rc == 0:
        try:
            parsed = json.loads(tail.strip() or "[]")
        except json.JSONDecodeError:
            parsed = []
        if isinstance(parsed, list):
            digests = [item for item in parsed if isinstance(item, str)]
    record(rows, path, {
        "event": "image",
        "image": image,
        "repo_digests": digests,
        "task": task,
        "ts": iso(runner.now()),
    })


def record_run_start(cfg, runner, deadline, prereg_sha, argv):
    path = results_path(cfg)
    rows = read_jsonl(path)
    record(rows, path, {
        "argv": [public_path(part) for part in argv],
        "deadline": None if deadline is None else str(deadline),
        "event": "run_start",
        "git_sha": git_state(cfg["repo_root"]),
        "prereg_sha256": prereg_sha,
        "ts": iso(runner.now()),
    })


def record_defer(cfg, runner, index, task, deadline):
    print(f"defer {index} {task}", flush=True)
    append_jsonl(results_path(cfg), {
        "deadline": str(deadline),
        "event": "defer",
        "index": index,
        "reason": "time",
        "task": task,
        "ts": iso(runner.now()),
    })


def pair_fits(cfg, runner, rows, index, task, deadline):
    """The time rule: now plus the need of the agent trials still to run is within the deadline."""
    pending = [agent for agent in agent_order(index) if plan_trial(rows, index, task, agent)[0] != "skip"]
    need = need_seconds(task_timeouts(cfg, task), len(pending)) if pending else 0
    return aware(runner.now()) + timedelta(seconds=need) <= parse_deadline(deadline)


def run_one_pair(cfg, runner, index, task, proxy_port=None):
    """The two agents, then image removal and pair_end."""
    if getattr(runner, "abort", False):
        return abort_code(runner)
    path = results_path(cfg)
    try:
        pull_image(cfg, runner, task)
        if getattr(runner, "abort", False):
            return abort_code(runner)
        rows = read_jsonl(path)
        record_image(cfg, runner, rows, path, task)
        rows = _run_tracked(cfg, runner, index, task, path, agent_order(index), "pair", proxy_port=proxy_port)
        if getattr(runner, "abort", False):
            return abort_code(runner)
    except Exception as exc:
        if getattr(runner, "abort", False):
            return abort_code(runner)
        print(f"pair failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    remove_image(cfg, runner, task)
    record(rows, path, {"event": "pair_end", "index": index, "task": task, "ts": iso(runner.now())})
    return 0


def pair(cfg, runner, index, deadline=None, argv=None):
    cfg = validate_config(cfg)
    selection = load_selection(cfg)
    order = selection["order"]
    if isinstance(index, bool) or not isinstance(index, int) or index < 0 or index >= len(order):
        return 2
    if has_pair_end(cfg, index):
        return 0
    if marker_hit(cfg):
        return 3
    prereg_sha = require_preregistration(cfg, runner)
    if cleanup_open_trials(cfg, runner) != 0 or remove_leftover_images(cfg, runner, order) != 0:
        return 1
    path = results_path(cfg)
    rows = read_jsonl(path)
    if deadline is not None and not pair_fits(cfg, runner, rows, index, order[index], deadline):
        record_defer(cfg, runner, index, order[index], deadline)
        return 0
    if not pair_started(rows, index):
        blocked, spent = over_budget(cfg, 2)
        if blocked:
            record_budget_stop(cfg, runner, rows, path, index, spent, [index])
            return 4
    record_run_start(cfg, runner, deadline, prereg_sha, argv or ["bench/harbor/run_tb.py", "pair", "--index", str(index)])
    return run_one_pair(cfg, runner, index, order[index])


def _reap(active, block):
    """Remove finished items from `active`. Returns the first non-zero exit code among them, or 0."""
    if not active:
        return 0
    done, _rest = wait(active, timeout=None if block else 0, return_when=FIRST_COMPLETED)
    code = 0
    for future in done:
        active.pop(future)
        code = code or future.result()
    return code


def _schedule(cfg, runner, queue, sizes, limit, fits, admit, launch):
    """Start the indices of `queue` in order, at most cfg["parallel_pairs"] at a time and `limit` in total.

    fits(index) is the time rule: an index that does not fit now never will, so it leaves the queue.
    An index whose image does not fit on the disk beside the running ones is passed over until one of them ends.
    admit(index, running, queue) returns None to start the index, "wait" to wait for a running one, or an exit
    code that ends the queue. Whatever ends the queue, the running ones finish first.
    """
    queue = list(queue)
    active = {}
    started = 0
    code = 0
    with ThreadPoolExecutor(max_workers=cfg["parallel_pairs"]) as pool:
        while code == 0 and queue and started < limit:
            code = _reap(active, block=len(active) >= cfg["parallel_pairs"])
            if code != 0 or len(active) >= cfg["parallel_pairs"]:
                continue
            if getattr(runner, "abort", False):
                code = abort_code(runner)
                break
            if marker_hit(cfg):
                code = 3
                break
            queue = [index for index in queue if fits(index)]
            if not queue:
                break
            used = sum(sizes[index] for index in active.values())
            index = next((item for item in queue if used + sizes[item] <= IMAGE_DISK_LIMIT), None)
            verdict = "wait" if index is None else admit(index, len(active), queue)
            if verdict == "wait":
                code = _reap(active, block=True)
            elif verdict is not None:
                code = verdict
            else:
                queue.remove(index)
                active[pool.submit(launch, index)] = index
                started += 1
        while active:
            code = _reap(active, block=True) or code
    return code


def run_pairs(cfg, runner, max_pairs, deadline, argv=None):
    """Start pairs longest-need first, at most cfg["parallel_pairs"] at a time.

    A pair that does not fit the deadline is deferred and the next one is tried.
    A budget stop ends the run. All pairs of one call share one proxy. Oracles never run here.
    """
    cfg = validate_config(cfg)
    if marker_hit(cfg):
        return 3
    prereg_sha = require_preregistration(cfg, runner)
    order = list(load_selection(cfg)["order"])
    if cleanup_open_trials(cfg, runner) != 0 or remove_leftover_images(cfg, runner, order) != 0:
        return 1
    sizes = dict(enumerate(image_bytes(cfg, order).values()))
    path = results_path(cfg)
    proxy = None
    proxy_port = None

    def fits(index):
        if pair_fits(cfg, runner, read_jsonl(path), index, order[index], deadline):
            return True
        record_defer(cfg, runner, index, order[index], deadline)
        return False

    def admit(index, running, queue):
        nonlocal proxy, proxy_port
        rows = read_jsonl(path)
        if not pair_started(rows, index):
            blocked, spent = over_budget(cfg, 2 * (running + 1))
            if blocked and running:
                return "wait"
            if blocked:
                record_budget_stop(cfg, runner, rows, path, index, spent, queue)
                return 4
        try:
            first = proxy is None
            if first:
                proxy = start_proxy(cfg, runner)
                proxy_port = read_ready(proxy, "PROXY_READY")
            runner.http_get_json(f"http://127.0.0.1:{proxy_port}/spend")
        except Exception as exc:
            print(f"proxy not available: {type(exc).__name__}: {exc}", file=sys.stderr)
            return 1
        if first:
            record_run_start(cfg, runner, deadline, prereg_sha, argv or [
                "bench/harbor/run_tb.py", "run", "--max-pairs", str(max_pairs), "--deadline", str(deadline),
            ])
        return None

    queue = [index for index in start_order(cfg, order) if not has_pair_end(cfg, index)]
    done = threading.Event()
    watcher = threading.Thread(target=watch_halt, args=(cfg, runner, halt_rows(cfg), done), daemon=True)
    watcher.start()
    try:
        code = _schedule(cfg, runner, queue, sizes, max_pairs, fits, admit,
                         lambda index: run_one_pair(cfg, runner, index, order[index], proxy_port))
    finally:
        done.set()
        watcher.join()
        if proxy is not None:
            runner.stop(proxy)
    if getattr(runner, "abort", False):
        return abort_code(runner)
    return code


def run_one_oracle(cfg, runner, index, task):
    path = results_path(cfg)
    try:
        pull_image(cfg, runner, task)
        rows = read_jsonl(path)
        record_image(cfg, runner, rows, path, task)
        ensure_trial(cfg, runner, rows, path, index, task, "oracle", None, pair_trial_id)
    except Exception as exc:
        if getattr(runner, "abort", False):
            return abort_code(runner)
        print(f"oracle-sample failed: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1
    if getattr(runner, "abort", False):
        return abort_code(runner)
    remove_image(cfg, runner, task)
    return 0


def oracle_sample(cfg, runner, deadline):
    """Run the missing oracles of finished pairs, longest oracle_need first.

    Returns 6 without starting anything while an unfinished pair still fits the time and the budget, so an
    oracle never takes the place of a pair.
    """
    cfg = validate_config(cfg)
    if marker_hit(cfg):
        return 3
    order = list(load_selection(cfg)["order"])
    if cleanup_open_trials(cfg, runner) != 0 or remove_leftover_images(cfg, runner, order) != 0:
        return 1
    sizes = dict(enumerate(image_bytes(cfg, order).values()))
    rows = read_jsonl(results_path(cfg))
    if not over_budget(cfg, 2)[0]:
        for index, task in enumerate(order):
            if not has_pair_end(cfg, index) and pair_fits(cfg, runner, rows, index, task, deadline):
                print(f"pair {index} {task} still fits, run it first", file=sys.stderr)
                return 6
    needs = {index: oracle_need(task_timeouts(cfg, task)) for index, task in enumerate(order)}

    def fits(index):
        if aware(runner.now()) + timedelta(seconds=needs[index]) <= parse_deadline(deadline):
            return True
        print(f"defer oracle {index} {order[index]}", flush=True)
        return False

    queue = sorted(
        (index for index, task in enumerate(order)
         if agents_ended(rows, index) and plan_trial(rows, index, task, "oracle")[0] != "skip"),
        key=lambda index: (-needs[index], index),
    )
    code = _schedule(cfg, runner, queue, sizes, len(order), fits, lambda *_args: None,
                     lambda index: run_one_oracle(cfg, runner, index, order[index]))
    if getattr(runner, "abort", False):
        return abort_code(runner)
    return code


def oracle(cfg, runner, limit=5):
    cfg = validate_config(cfg)
    if marker_hit(cfg):
        return 3
    path = Path(cfg["out_dir"]) / "oracle.jsonl"
    rows = read_jsonl(path)
    for index, task in enumerate(task_names(cfg["tasks_dir"])[:limit]):
        if marker_hit(cfg):
            return 3
        stamp = aware(runner.now()).strftime("%Y%m%dT%H%M%SZ")
        trial_id = f"oracle-{task}-{stamp}"
        record(rows, path, {
            "agent": "oracle",
            "attempt": 1,
            "event": "trial_start",
            "index": index,
            "task": task,
            "trial_id": trial_id,
            "ts": iso(runner.now()),
        })
        try:
            rc, tail = run_oracle_trial(cfg, runner, task, trial_id)
            payload, error = locate_result(cfg, trial_id, rc, tail)
        except Exception as exc:
            payload, error = None, f"{type(exc).__name__}: {exc}"
        if getattr(runner, "abort", False):
            return abort_code(runner)
        record(rows, path, finish_row(cfg, runner, index, task, "oracle", 1, trial_id, payload, error))
        remove_image(cfg, runner, task)
    return 0


def smoke(cfg, runner, limit=5, tag="", agent="holdfast", tasks=None):
    """Development smoke of one agent, on the first tasks in name order or on named tasks.

    A tag starts a separate round (smoke-<tag>.jsonl, trial ids smoke-<tag>-...),
    for example after a change found by an earlier round. Every round uses the
    same proxy ledger, so its spend counts against the global budget.
    """
    cfg = validate_config(cfg)
    if not valid_tag(tag):
        raise ConfigError("tag must be up to 32 letters, digits or hyphens")
    if agent not in ("holdfast", "terminus2") or (agent != "holdfast" and not tag):
        raise ConfigError("smoke agent must be holdfast, or terminus2 with a tag")
    path = Path(cfg["out_dir"]) / (f"smoke-{tag}.jsonl" if tag else "smoke.jsonl")
    names = task_names(cfg["tasks_dir"])
    if tasks:
        unknown = sorted(set(tasks) - set(names))
        if unknown:
            raise ConfigError("unknown tasks: " + ", ".join(unknown))
        names = list(tasks)
    else:
        names = names[:limit]
    for index, task in enumerate(names):
        if marker_hit(cfg):
            return 3
        rows = read_jsonl(path)
        action, _info = plan_trial(rows, index, task, agent)
        started = any(
            row.get("index") == index and row.get("task") == task and row.get("agent") == agent
            and row.get("event") == "trial_start" for row in rows
        )
        if action != "skip" and not started:
            blocked, spent = over_budget(cfg, 1)
            if blocked:
                record(rows, path, {
                    "event": "stop",
                    "index": index,
                    "reason": "budget",
                    "spent_usd": anthropic_proxy.as_number(spent),
                    "ts": iso(runner.now()),
                })
                return 4
        if action != "skip":
            try:
                _run_tracked(cfg, runner, index, task, path, (agent,), "smoke", tag)
            except Exception as exc:
                print(f"smoke failed: {type(exc).__name__}: {exc}", file=sys.stderr)
                return 1
        remove_image(cfg, runner, task)
    return 0


def _ids_for(rows, index, agent):
    found = []
    for row in rows:
        if row.get("index") != index or row.get("agent") != agent:
            continue
        trial_id = row.get("trial_id")
        if isinstance(trial_id, str) and trial_id not in found:
            found.append(trial_id)
    return found


def _final_end(rows, index, agent):
    ends = [
        row for row in rows
        if row.get("event") == "trial_end" and row.get("index") == index and row.get("agent") == agent
    ]
    return ends[-1] if ends else None


def _ledger_totals(rows, trial_ids):
    wanted = set(trial_ids)
    total = Decimal(0)
    tokens = {"input": 0, "cache_write": 0, "cache_read": 0, "output": 0}
    refused = 0
    model_refusals = 0
    stop_reasons = {}
    for row in rows:
        if row.get("trial") not in wanted:
            continue
        if row.get("event") == "end":
            total += Decimal(str(row.get("cost_usd", 0)))
            raw = row.get("usage") if isinstance(row.get("usage"), dict) else {}
            for source, name in TOKEN_FIELDS:
                value = raw.get(source, 0)
                if isinstance(value, bool) or not isinstance(value, int):
                    continue
                tokens[name] += value
            if row.get("stop_reason") == "refusal":
                model_refusals += 1
            reason = row.get("stop_reason")
            if isinstance(reason, str):
                stop_reasons[reason] = stop_reasons.get(reason, 0) + 1
        elif is_cap_refusal(row):
            refused += 1
    ended = {
        row.get("id") for row in rows
        if row.get("trial") in wanted and row.get("event") == "end" and isinstance(row.get("id"), str)
    }
    for row in rows:
        if row.get("trial") not in wanted or row.get("event") != "start":
            continue
        if row.get("id") in ended:
            continue
        total += Decimal(str(row.get("reserve_usd", 0)))
    return total, tokens, refused, model_refusals, stop_reasons


def _settlement(rows, trial_ids):
    wanted = set(trial_ids)
    ended = set()
    starts = []
    incomplete_n = 0
    incomplete_usd = Decimal(0)
    cap_trials = set()
    for row in rows:
        if row.get("trial") not in wanted:
            continue
        if row.get("event") == "end":
            if isinstance(row.get("id"), str):
                ended.add(row["id"])
            if row.get("incomplete") is True:
                incomplete_n += 1
                incomplete_usd += Decimal(str(row.get("cost_usd", 0)))
        elif row.get("event") == "start":
            starts.append(row)
        elif is_cap_refusal(row) and isinstance(row.get("trial"), str):
            cap_trials.add(row["trial"])
    dangling_n = 0
    dangling_usd = Decimal(0)
    for row in starts:
        if isinstance(row.get("id"), str) and row["id"] in ended:
            continue
        dangling_n += 1
        dangling_usd += Decimal(str(row.get("reserve_usd", 0)))
    return {
        "cap_trials": cap_trials,
        "requests": incomplete_n + dangling_n,
        "usd": incomplete_usd + dangling_usd,
    }


def _verifier_flag(final):
    if final is None:
        return False
    if "verifier_passed" in final:
        return final.get("verifier_passed") is True
    return reward_passed(final.get("reward"), final.get("reward_valid"))


def _add_counts(total, extra):
    for key, value in extra.items():
        total[key] = total.get(key, 0) + value
    return total


def _analyze(result_rows, ledger, order_indexes, label):
    per_agent = {}
    passes = {}
    for agent in ("holdfast", "terminus2"):
        passed = 0
        usd_values = []
        tokens = {"input": 0, "cache_write": 0, "cache_read": 0, "output": 0}
        refusals = 0
        model_refusals = 0
        stop_reasons = {}
        seconds = []
        exceptions = {}
        verifier = 0
        fail_counts = {}
        agent_stops = {}
        cap_trials = set()
        unsettled_n = 0
        unsettled_usd = Decimal(0)
        for index, _task in order_indexes:
            final = _final_end(result_rows, index, agent)
            if final is not None and final.get("passed") is True:
                passed += 1
            if _verifier_flag(final):
                verifier += 1
            if final is not None and isinstance(final.get("fail_reasons"), list):
                for reason in final["fail_reasons"]:
                    if isinstance(reason, str):
                        fail_counts[reason] = fail_counts.get(reason, 0) + 1
            if agent == "holdfast" and final is not None and isinstance(final.get("holdfast_metadata"), dict):
                stop = final["holdfast_metadata"].get("stop_reason")
                if isinstance(stop, str):
                    agent_stops[stop] = agent_stops.get(stop, 0) + 1
            if final is not None and final.get("exception_type"):
                name = final["exception_type"]
                exceptions[name] = exceptions.get(name, 0) + 1
            seconds_value = None if final is None else final.get("agent_seconds")
            if isinstance(seconds_value, (int, float)) and not isinstance(seconds_value, bool):
                seconds.append(seconds_value)
            trial_ids = _ids_for(result_rows, index, agent)
            usd, task_tokens, refused, task_model_refusals, task_stops = _ledger_totals(ledger, trial_ids)
            settled = _settlement(ledger, trial_ids)
            cap_trials |= settled["cap_trials"]
            unsettled_n += settled["requests"]
            unsettled_usd += settled["usd"]
            _add_counts(stop_reasons, task_stops)
            usd_values.append(usd)
            for key in tokens:
                tokens[key] += task_tokens[key]
            refusals += refused
            model_refusals += task_model_refusals
        n = len(order_indexes)
        passes[agent] = passed
        entry = {
            "agent_seconds_median": median_numbers(seconds),
            "cap_hit_trials": len(cap_trials),
            "cap_refusals": refusals,
            "exception_types": exceptions,
            "fail_reasons": dict(sorted(fail_counts.items())),
            "model_refusals": model_refusals,
            "n": n,
            "passed": passed,
            "stop_reasons": dict(sorted(stop_reasons.items())),
            "tokens": tokens,
            "unsettled": {"requests": unsettled_n, "usd": anthropic_proxy.as_number(unsettled_usd)},
            "usd_median": _median_money(usd_values),
            "usd_total": _sum_money(usd_values),
            "verifier_passed": verifier,
            "wilson95": wilson(passed, n),
        }
        if agent == "holdfast":
            entry["agent_stop_reasons"] = dict(sorted(agent_stops.items()))
        per_agent[agent] = entry
    b = 0
    c = 0
    for index, _task in order_indexes:
        holdfast_passed = _final_end(result_rows, index, "holdfast")
        terminus_passed = _final_end(result_rows, index, "terminus2")
        holdfast_ok = holdfast_passed is not None and holdfast_passed.get("passed") is True
        terminus_ok = terminus_passed is not None and terminus_passed.get("passed") is True
        if holdfast_ok and not terminus_ok:
            b += 1
        elif terminus_ok and not holdfast_ok:
            c += 1
    return {
        "agents": per_agent,
        "label": label,
        "mcnemar": {"b": b, "c": c, "p": mcnemar_p(b, c)},
        "n": len(order_indexes),
    }


def _sum_money(values):
    total = Decimal(0)
    for value in values:
        total += Decimal(str(value))
    return anthropic_proxy.as_number(total)


def _median_money(values):
    if not values:
        return None
    ordered = sorted(Decimal(str(value)) for value in values)
    mid = len(ordered) // 2
    if len(ordered) % 2:
        return anthropic_proxy.as_number(ordered[mid])
    return anthropic_proxy.as_number((ordered[mid - 1] + ordered[mid]) / Decimal(2))


def _task_table(result_rows, ledger, included):
    table = []
    for index, task in included:
        oracle = _final_end(result_rows, index, "oracle")
        entry = {
            "index": index,
            "oracle_passed": None if oracle is None else oracle.get("passed") is True,
            "task": task,
        }
        for agent in ("holdfast", "terminus2"):
            final = _final_end(result_rows, index, agent)
            usd, tokens, refused, model_refusals, stops = _ledger_totals(ledger, _ids_for(result_rows, index, agent))
            entry[agent] = {
                "agent_seconds": None if final is None else final.get("agent_seconds"),
                "cap_refusals": refused,
                "exception_type": None if final is None else final.get("exception_type"),
                "fail_reasons": [] if final is None else final.get("fail_reasons", []),
                "model_refusals": model_refusals,
                "passed": final is not None and final.get("passed") is True,
                "reward": None if final is None else final.get("reward"),
                "stop_reasons": dict(sorted(stops.items())),
                "tokens": tokens,
                "trial_id": None if final is None else final.get("trial_id"),
                "usd": anthropic_proxy.as_number(usd),
                "verifier_passed": _verifier_flag(final),
            }
        table.append(entry)
    return table


def summarize(cfg):
    cfg = validate_config(cfg)
    selection = load_selection(cfg)
    rows = read_jsonl(results_path(cfg))
    ledger = ledger_rows(cfg)
    included = []
    not_run = []
    waiting = {index for row in rows if row.get("event") == "stop" for index in row.get("pending", [])}
    deferred = {row.get("index") for row in rows if row.get("event") == "defer"}
    cut_off = {
        row.get("trial") for row in ledger if row.get("event") == "refused" and row.get("reason") == "GLOBAL_BUDGET"
    }
    for index, task in enumerate(selection["order"]):
        if agents_ended(rows, index):
            finals = {_final_end(rows, index, agent).get("trial_id") for agent in ("holdfast", "terminus2")}
            if not finals & cut_off:
                included.append((index, task))
                continue
            reason = "budget"
        elif index in waiting:
            reason = "budget"
        else:
            reason = "time" if index in deferred else "not finished"
        not_run.append({"index": index, "reason": reason, "task": task})
    secondary_indexes = [
        (index, task) for index, task in included
        if (_final_end(rows, index, "oracle") or {}).get("passed") is True
    ]
    oracle_not_run = [
        {"index": index, "task": task}
        for index, task in included
        if _final_end(rows, index, "oracle") is None
    ]
    primary = _analyze(rows, ledger, included, "primary")
    secondary_analysis = _analyze(rows, ledger, secondary_indexes, "secondary")
    secondary_analysis["tasks"] = _task_table(rows, ledger, secondary_indexes)
    stops = [row for row in rows if row.get("event") == "stop"]
    prereg_path = evidence_dir(cfg) / "preregistration.json"
    prereg_doc = {}
    if prereg_path.is_file():
        try:
            loaded = json.loads(prereg_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                prereg_doc = loaded
        except (OSError, json.JSONDecodeError):
            prereg_doc = {}
    commands = []
    images = {}
    for row in rows:
        if row.get("event") == "run_start" and isinstance(row.get("argv"), list):
            commands.append([str(part) for part in row["argv"]])
        if row.get("event") == "image" and isinstance(row.get("task"), str):
            digests = row.get("repo_digests") if isinstance(row.get("repo_digests"), list) else []
            bucket = images.setdefault(row["task"], [])
            for item in digests:
                if isinstance(item, str) and item not in bucket:
                    bucket.append(item)
    git_sha = prereg_doc.get("git_sha") if isinstance(prereg_doc.get("git_sha"), str) else None
    profile_hash = prereg_doc.get("profile_sha256") if isinstance(prereg_doc.get("profile_sha256"), str) else None
    summary = {
        "agents": primary["agents"],
        "commands": commands,
        "git_sha": git_sha,
        "images": images,
        "label": "primary",
        "ledger_usd": anthropic_proxy.as_number(spent_usd(cfg)),
        "mcnemar": primary["mcnemar"],
        "n": primary["n"],
        "not_run": not_run,
        "oracle_not_run": oracle_not_run,
        "prereg_sha256": file_sha256(prereg_path) if prereg_path.is_file() else None,
        "profile_sha256": profile_hash,
        "raw_output": public_path(cfg["out_dir"]),
        "secondary": secondary_analysis,
        "selection_sha256": file_sha256(selection_path(cfg)),
        "stop": stops[-1] if stops else None,
        "tasks": _task_table(rows, ledger, included),
    }
    directory = evidence_dir(cfg)
    directory.mkdir(parents=True, exist_ok=True)
    encoded = json.dumps(summary, indent=2, sort_keys=True) + "\n"
    (directory / "summary.json").write_text(encoded, encoding="utf-8")
    return summary


def main(argv=None):
    parser = argparse.ArgumentParser(prog="run_tb")
    parser.add_argument("--config", required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("select")
    commands.add_parser("prereg")
    pair_parser = commands.add_parser("pair")
    pair_parser.add_argument("--index", type=int, required=True)
    pair_parser.add_argument("--deadline", default=None)
    run_parser = commands.add_parser("run")
    run_parser.add_argument("--max-pairs", type=int, required=True)
    run_parser.add_argument("--deadline", required=True)
    oracle_parser = commands.add_parser("oracle")
    oracle_parser.add_argument("--limit", type=int, default=5)
    sample_parser = commands.add_parser("oracle-sample")
    sample_parser.add_argument("--deadline", required=True)
    smoke_parser = commands.add_parser("smoke")
    smoke_parser.add_argument("--limit", type=int, default=5)
    smoke_parser.add_argument("--tag", default="")
    smoke_parser.add_argument("--agent", choices=("holdfast", "terminus2"), default="holdfast")
    smoke_parser.add_argument("--task", action="append", default=None)
    commands.add_parser("summarize")
    args = parser.parse_args(argv)
    try:
        cfg = load_config(args.config)
    except (ConfigError, OSError, json.JSONDecodeError) as exc:
        print(str(exc), file=sys.stderr)
        return 2
    runner = Runner()
    real_argv = ["bench/harbor/run_tb.py", *(sys.argv[1:] if argv is None else argv)]
    lock_fd = None
    if args.command in LOCKED_COMMANDS:
        lock_fd = _acquire_lock(cfg)
        if lock_fd is None:
            print("ledger lock is held by another run", file=sys.stderr)
            return 5
        runner.lock_fd = lock_fd
        _install_abort(runner)
    try:
        if args.command == "select":
            chosen = select(cfg)
            print(f"selected {len(chosen['order'])} of {chosen['n_available']}", flush=True)
            code = 0
        elif args.command == "prereg":
            prereg(cfg, runner)
            code = 0
        elif args.command == "pair":
            code = pair(cfg, runner, args.index, deadline=args.deadline, argv=real_argv)
        elif args.command == "run":
            code = run_pairs(cfg, runner, args.max_pairs, args.deadline, argv=real_argv)
        elif args.command == "oracle":
            code = oracle(cfg, runner, args.limit)
        elif args.command == "oracle-sample":
            code = oracle_sample(cfg, runner, args.deadline)
        elif args.command == "smoke":
            code = smoke(cfg, runner, args.limit, args.tag, args.agent, args.task)
        elif args.command == "summarize":
            summary = summarize(cfg)
            print(f"n {summary['n']}", flush=True)
            code = 0
        else:
            code = 2
    except ConfigError as exc:
        print(str(exc), file=sys.stderr)
        code = 2
    finally:
        if lock_fd is not None:
            _release_lock(lock_fd)
    if getattr(runner, "abort", False):
        return abort_code(runner)
    return code


def _acquire_lock(cfg):
    path = ledger_path(cfg)
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = str(path.resolve()) + ".lock"
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o644)
    os.set_inheritable(fd, True)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


def _release_lock(fd):
    # Close only. LOCK_UN would also drop the lock for a child that still holds the same open file.
    os.close(fd)


def _install_abort(runner):
    def handle(signum, _frame):
        runner.abort = True
        runner.abort_signal = signum
        runner.signal_live()

    signal.signal(signal.SIGTERM, handle)
    signal.signal(signal.SIGINT, handle)


if __name__ == "__main__":
    sys.exit(main())
