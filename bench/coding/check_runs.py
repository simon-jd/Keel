#!/usr/bin/env python3
"""Pinned checker for the coding-ablation study (E0-E3 on Forge tasks).

One standard-library file, run as ``/usr/bin/python3 -IB bench/coding/check_runs.py``.

- ``runs --partition 1|2|all --root <repo> [--population dry-run]`` recomputes every
  number of a published summary from the raw output it names and fails on any
  difference (phase-b5.md section 5.1 and 5.2).
- ``prereg <dir> [--root <repo>]`` validates ``preregistration.json`` and
  ``frozen.sha256`` in ``<dir>``.
- ``summarize --partition P --population X --out <file> <raw dir>...`` writes a summary.

The driver (bench/coding/run_forge_tasks.py) scores each episode with
``score_episode`` and ``driver_outcome`` from this file, so a published row can be
recomputed from the episode's raw files.
"""
import argparse
import hashlib
import json
import math
import os
import re
import sys
from fractions import Fraction
from pathlib import Path

Z95 = 1.959963984540054
PROFILES = ("E0", "E1", "E2", "E3")
PAIRS = tuple((PROFILES[i], PROFILES[j]) for i in range(len(PROFILES)) for j in range(i + 1, len(PROFILES)))
# Held-out tasks in runner/configs/forge-fixtures.json order (phase-b5.md section 3).
PARTITION_1 = (
    "subscriber-acks", "idempotency-body", "patch-preflight", "cancelled-slot", "deadline-clock",
    "parallel-context", "nested-ranges", "line-reference", "unicode-lookup", "nested-symbols",
)
PARTITION_2 = (
    "terminal-usage", "retry-classification", "explicit-overrides", "utf8-backpressure", "expiry-offset",
    "failed-run-cost", "latency-tail", "unknown-charge", "bounded-log-tail", "redirect-cycle",
)
DRY_TASKS = ("window-admission", "retry-header")
# The 8 dev tasks registered for the write-staleness coding study (B5.2c). Never in an ablation run.
WRITE_STALENESS_TASKS = (
    "utf8-stream", "sse-data-lines", "interleaved-tools", "cached-billing",
    "workspace-prefix", "content-cache", "cursor-ties", "lease-fence",
)
ROUTE = "qwen3-14b-awq"
TENANT = "coding-ablation"
# phase-b5.md section 4.1: the measurement packages run against this deployed binary (HANDOFF 3.3)
# with a lease set of only slot-001. A redeployment of the shared runner amends this value in a fix
# package before the measurement starts (bench/ is outside the measurement packages' paths).
MEASUREMENT_DEPLOYED_SHA256 = "eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527"
MEASUREMENT_LEASE_SLOTS = ["slot-001"]
BUDGET = {"model_calls": 60, "tool_calls": 120}
SAMPLING = {"temperature": 0, "seed": 0}
VERIFIED = ("passed", "failed", "unverified")
STATUSES = ("completed", "error")
CLOSED_CAUSE = "driver stopped after the start record and before a terminal row"
PROFILE_DIR = "bench/coding/profiles"
EVIDENCE_DIR = "docs/evidence/coding-ablation"
EVAL_PREFIX = "Desktop/holdfast-data/eval"
RAW_STUDY = "coding-ablation"
FROZEN_REQUIRED = (
    "bench/coding/run_forge_tasks.py",
    "bench/coding/check_runs.py",
    "bench/coding/profiles/E0.json",
    "bench/coding/profiles/E1.json",
    "bench/coding/profiles/E2.json",
    "bench/coding/profiles/E3.json",
    "bench/write-staleness/study_runner.py",
    "bench/write-staleness/run_trials.py",
    "workloads/coding/agents/reviewer.md",
    "workloads/coding/reviewer.ts",
    "workloads/coding/study/ablation.ts",
    "workloads/coding/study/forgeTask.ts",
    "runner/configs/forge-fixtures.json",
)
ROW_KEYS = (
    "episode_id", "task", "profile", "split", "partition", "status", "cause", "terminal", "session_id",
    "episode_dir", "profile_sha256", "invocation", "started_at", "ended_at", "wall_s", "host_status",
    "verified", "verification_receipt", "verification_operation", "unknown_outcomes",
    "model_calls", "tool_calls", "tokens", "reviewer_invocations", "reviewer_unreviewed_admits",
)
SCORED_KEYS = (
    "verified", "verification_receipt", "verification_operation", "unknown_outcomes",
    "model_calls", "tool_calls", "tokens", "reviewer_invocations", "reviewer_unreviewed_admits",
)
HEX64 = re.compile(r"^[0-9a-f]{64}$")


def r10(value):
    if value is None:
        return None
    return float(round(value, 10))


def sha256_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def checker_sha256():
    return sha256_file(Path(__file__).resolve())


def episode_ids_for(tasks):
    return [f"{task}/{profile}" for task in tasks for profile in PROFILES]


def registered_tasks(partition):
    tasks = []
    if partition in ("1", "all"):
        tasks.extend(PARTITION_1)
    if partition in ("2", "all"):
        tasks.extend(PARTITION_2)
    return tasks


def task_partition(task):
    if task in PARTITION_1:
        return 1
    if task in PARTITION_2:
        return 2
    return None


def parse_episode(episode_id):
    parts = str(episode_id).split("/")
    if len(parts) != 2 or parts[1] not in PROFILES or not parts[0]:
        return None
    return parts[0], parts[1]


def dry_run_refusal(task):
    """None when a dry run may use the task, otherwise the reason it may not."""
    if task in DRY_TASKS:
        return None
    if task in WRITE_STALENESS_TASKS:
        return f"dry-run refuses registered write-staleness task {task}"
    if task in PARTITION_1 or task in PARTITION_2:
        return f"dry-run refuses held-out task {task}"
    return f"dry-run refuses task {task} (only {', '.join(DRY_TASKS)})"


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
    """Exact two-sided McNemar p. p is 1 when there is no discordant pair."""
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


def _median(values):
    ordered = sorted(values)
    if not ordered:
        return None
    mid = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2.0


def _sum_or_none(values):
    total = 0
    for value in values:
        if value is None:
            return None
        total += value
    return total


# --- raw files -------------------------------------------------------------

def _read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _read_json_optional(path):
    path = Path(path)
    if not path.is_file():
        return None
    try:
        return _read_json(path)
    except (OSError, ValueError):
        return None


def _read_jsonl(path):
    rows = []
    for number, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON in {path} line {number}: {exc}") from exc
    return rows


def _read_jsonl_lenient(path):
    """Complete lines of a journal a killed writer may have torn at the end."""
    path = Path(path)
    if not path.is_file():
        return []
    rows = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if not line.strip():
            continue
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            rows.append(value)
    return rows


def _whole(value):
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def transcript_usage(path):
    """Model calls and tokens from a model transcript (one response entry per call)."""
    calls = 0
    compaction = 0
    prompt = 0
    completion = 0
    for entry in _read_jsonl_lenient(path):
        if entry.get("kind") != "response":
            continue
        if ":compact:" in str(entry.get("call_id") or ""):
            compaction += 1
        else:
            calls += 1
        usage = entry.get("usage")
        if isinstance(usage, dict) and _whole(usage.get("input")) and _whole(usage.get("output")):
            if prompt is not None:
                prompt += usage["input"]
            if completion is not None:
                completion += usage["output"]
        else:
            prompt = None
            completion = None
    return {"calls": calls, "compaction": compaction, "prompt": prompt, "completion": completion}


def score_episode(directory):
    """Scored row fields recomputed from the raw files of one episode directory."""
    directory = Path(directory)
    root = transcript_usage(directory / "transcript.jsonl")
    reviewer = transcript_usage(directory / "reviewer" / "transcript.jsonl")
    journal = _read_jsonl_lenient(directory / "reviewer" / "reviewer.jsonl")
    invocations = [entry for entry in journal if entry.get("kind") == "invocation"]
    reviewer_tools = 0
    for entry in invocations:
        reviewer_tools = reviewer_tools + entry["tool_calls"] if _whole(entry.get("tool_calls")) and reviewer_tools is not None else None
    usage = _read_json_optional(directory / "checkpoint-usage.json")
    root_tools = None
    if isinstance(usage, dict) and isinstance(usage.get("used"), dict) and _whole(usage["used"].get("toolCalls")):
        root_tools = usage["used"]["toolCalls"]
    verification = _read_json_optional(directory / "verification.json")
    verified = "unverified"
    receipt = None
    operation = None
    if isinstance(verification, dict):
        if verification.get("verdict") in VERIFIED:
            verified = verification["verdict"]
        receipt = verification.get("receipt") if isinstance(verification.get("receipt"), str) else None
        operation = verification.get("operation_id") if isinstance(verification.get("operation_id"), str) else None
    if verified == "passed" and (receipt is None or operation is None):
        verified = "unverified"
    unknown = _read_json_optional(directory / "unknown-actions.json")
    unknown_outcomes = len(unknown) if isinstance(unknown, list) else None
    model_calls = {"root": root["calls"], "compaction": root["compaction"], "reviewer": reviewer["calls"]}
    model_calls["total"] = model_calls["root"] + model_calls["compaction"] + model_calls["reviewer"]
    tool_calls = {"root": root_tools, "reviewer": reviewer_tools,
                  "total": _sum_or_none([root_tools, reviewer_tools])}
    tokens = {
        "root": {"prompt": root["prompt"], "completion": root["completion"]},
        "reviewer": {"prompt": reviewer["prompt"], "completion": reviewer["completion"]},
    }
    tokens["total"] = {key: _sum_or_none([tokens["root"][key], tokens["reviewer"][key]]) for key in ("prompt", "completion")}
    return {
        "verified": verified,
        "verification_receipt": receipt,
        "verification_operation": operation,
        "unknown_outcomes": unknown_outcomes,
        "model_calls": model_calls,
        "tool_calls": tool_calls,
        "tokens": tokens,
        "reviewer_invocations": len(invocations),
        "reviewer_unreviewed_admits": unreviewed_admits(journal),
    }


def unreviewed_admits(journal):
    """Distinct candidates admitted without a review after maxInvocations reviews (E3.json). The reviewer logs an
    admit on every finish over the limit, also a repeated finish on the same diff, so this counts distinct
    diff_sha256 values (review r2 R2-1); an admit without a diff hash counts on its own."""
    seen = set()
    for index, entry in enumerate(journal):
        if entry.get("kind") == "admit" and entry.get("reason") == "invocation_limit":
            diff = entry.get("diff_sha256")
            seen.add(diff if isinstance(diff, str) and diff else ("unhashed", index))
    return len(seen)


def counts_as_pass(row):
    """k of k/n: a completed episode whose target verification passed. An ERROR or timeout row is a
    failure whatever its verification.json says (phase-b5.md section 5.1)."""
    return row.get("status") == "completed" and row.get("verified") == "passed"


def driver_outcome(kind, code, host):
    """(status, cause, terminal) from the host's exit and its host-result.json."""
    if kind == "timeout":
        return "error", f"episode timed out ({code})", "timeout"
    if isinstance(host, dict) and host.get("status") in STATUSES and isinstance(host.get("terminal"), str) and host["terminal"]:
        status = host["status"]
        cause = host.get("cause") if isinstance(host.get("cause"), str) and host.get("cause") else None
        if status == "completed" and code != 0:
            return "error", f"host exited {code} after a completed episode", "host_exit"
        if status == "error" and cause is None:
            cause = "host reported an error without a cause"
        return status, cause, host["terminal"]
    return "error", f"host exited {code} without host-result.json", "host_exit"


def host_exit_of(attempts, episode_id, invocation):
    found = None
    for record in attempts:
        if (isinstance(record, dict) and record.get("event") == "host_exit"
                and record.get("episode_id") == episode_id and record.get("invocation") == invocation):
            found = record
    return found


def expected_row_fields(raw_dir, row, attempts):
    """The row fields the checker recomputes: outcome, wall time and scores."""
    episode_dir = Path(raw_dir) / str(row.get("episode_dir"))
    scored = score_episode(episode_dir)
    host = _read_json_optional(episode_dir / "host-result.json")
    expected = dict(scored)
    expected["host_status"] = host.get("status") if isinstance(host, dict) and host.get("status") in STATUSES else None
    if row.get("terminal") == "closed_unfinished":
        expected.update({"status": "error", "cause": CLOSED_CAUSE, "terminal": "closed_unfinished"})
        observation = host_exit_of(attempts, row.get("episode_id"), row.get("invocation"))
        expected["wall_s"] = observation.get("wall_s") if observation else None
        return expected
    observation = host_exit_of(attempts, row.get("episode_id"), row.get("invocation"))
    if observation is None:
        expected.update({"status": None, "cause": None, "terminal": None, "wall_s": None})
        return expected
    status, cause, terminal = driver_outcome(observation.get("kind"), observation.get("code"), host)
    expected.update({"status": status, "cause": cause, "terminal": terminal, "wall_s": observation.get("wall_s")})
    return expected


# --- summary ---------------------------------------------------------------

def start_counts(attempts):
    counts = {}
    for record in attempts:
        if isinstance(record, dict) and record.get("event") == "start" and record.get("episode_id"):
            counts[record["episode_id"]] = counts.get(record["episode_id"], 0) + 1
    return counts


def display_raw(path):
    resolved = Path(path).resolve()
    root = (Path.home() / EVAL_PREFIX).resolve()
    try:
        relative = resolved.relative_to(root).as_posix()
    except ValueError:
        return str(resolved)
    return "~/Desktop/holdfast-data/eval/" + relative if relative not in ("", ".") else "~/Desktop/holdfast-data/eval"


def resolve_raw(text):
    if text.startswith("~/"):
        return (Path.home() / text[2:]).resolve()
    return Path(text).resolve()


def load_raw(path):
    path = Path(path)
    rows = _read_jsonl(path / "rows.jsonl") if (path / "rows.jsonl").is_file() else []
    attempts = _read_jsonl(path / "attempts.jsonl") if (path / "attempts.jsonl").is_file() else []
    records = _read_json(path / "run.json") if (path / "run.json").is_file() else []
    if not isinstance(records, list):
        raise ValueError(f"run.json is not a list: {path / 'run.json'}")
    return rows, attempts, records


def invocation_identity(record):
    # argv is published as the driver recorded it (repository-relative or ~/ paths; review r1 R1-7, R1-13).
    return {
        "invocation": record.get("invocation"), "partition": record.get("partition"),
        "population": record.get("population"), "git_sha": record.get("git_sha"),
        "argv": [str(arg) for arg in (record.get("argv") or [])],
        "runner": record.get("runner"), "started_at": record.get("started_at"), "ended_at": record.get("ended_at"),
        "host_load": record.get("host_load"), "episode_timeout_s": record.get("episode_timeout_s"),
    }


def _values(records, key):
    return sorted({record.get(key) for record in records if isinstance(record.get(key), str) and record.get(key)})


def _profile_cell(rows):
    n = len(rows)
    passed = sum(1 for row in rows if counts_as_pass(row))
    walls = [row.get("wall_s") for row in rows]
    known_walls = [value for value in walls if isinstance(value, (int, float)) and not isinstance(value, bool)]

    def total(path):
        values = []
        for row in rows:
            value = row
            for key in path:
                value = value.get(key) if isinstance(value, dict) else None
            values.append(value if _whole(value) else None)
        return _sum_or_none(values)

    return {
        "n": n,
        "passed": passed,
        "failed": sum(1 for row in rows if row.get("verified") == "failed"),
        "unverified": sum(1 for row in rows if row.get("verified") == "unverified"),
        "errors": sum(1 for row in rows if row.get("status") == "error"),
        "errors_with_passed_verdict": sum(1 for row in rows if row.get("status") == "error" and row.get("verified") == "passed"),
        "passed_wilson95": wilson(passed, n),
        "unknown_outcomes": total(("unknown_outcomes",)),
        "reviewer_invocations": total(("reviewer_invocations",)),
        "reviewer_unreviewed_admits": total(("reviewer_unreviewed_admits",)),
        "model_calls": {key: total(("model_calls", key)) for key in ("root", "compaction", "reviewer", "total")},
        "tool_calls": {key: total(("tool_calls", key)) for key in ("root", "reviewer", "total")},
        "tokens": {part: {key: total(("tokens", part, key)) for key in ("prompt", "completion")}
                   for part in ("root", "reviewer", "total")},
        "wall_s": {
            "total": r10(sum(known_walls)) if len(known_walls) == n else None,
            "median": r10(_median(known_walls)) if known_walls else None,
            "max": r10(max(known_walls)) if known_walls else None,
            "per_episode": {row.get("episode_id"): (r10(row["wall_s"]) if row.get("wall_s") is not None else None)
                            for row in sorted(rows, key=lambda item: str(item.get("episode_id")))},
        },
    }


def _mcnemar(rows):
    passed = {}
    for row in rows:
        parsed = parse_episode(row.get("episode_id"))
        if parsed:
            passed[parsed] = counts_as_pass(row)
    tables = []
    for left, right in PAIRS:
        tasks = sorted({task for task, profile in passed if profile == left} & {task for task, profile in passed if profile == right})
        only_left = sum(1 for task in tasks if passed[(task, left)] and not passed[(task, right)])
        only_right = sum(1 for task in tasks if passed[(task, right)] and not passed[(task, left)])
        tables.append({"pair": [left, right], "tasks": len(tasks), "left_only": only_left, "right_only": only_right,
                       "p": mcnemar_p(only_left, only_right)})
    return tables


def summarize(partition, population, raw_dirs, out=None):
    rows, attempts, records, displayed = [], [], [], []
    for raw in raw_dirs:
        raw_rows, raw_attempts, raw_records = load_raw(raw)
        rows.extend(raw_rows)
        attempts.extend(raw_attempts)
        records.extend(raw_records)
        displayed.append(display_raw(raw))
    counts = start_counts(attempts)
    binaries = sorted({record["runner"]["tree_binary_sha256"] for record in records
                       if isinstance(record.get("runner"), dict) and record["runner"].get("tree_binary_sha256")})
    profile_sha = {}
    for record in records:
        candidate = record.get("profile_sha256")
        if isinstance(candidate, dict) and all(name in candidate for name in PROFILES):
            profile_sha = {name: candidate[name] for name in PROFILES}
            break
    summary = {
        "study": RAW_STUDY,
        "partition": partition,
        "population": population,
        "raw_output": displayed,
        "invocations": [invocation_identity(record) for record in records],
        "episode_ids": sorted({row.get("episode_id") for row in rows if row.get("episode_id")}),
        "retried": sorted(episode for episode, count in counts.items() if count >= 2),
        "n_rows": len(rows),
        "git_sha": _values(records, "git_sha"),
        "profile_sha256": profile_sha,
        "route": _values(records, "route"),
        "model_revision": _values(records, "model_revision"),
        "vllm_version": _values(records, "vllm_version"),
        "runner_binary_sha256": binaries,
        "profiles": {name: _profile_cell([row for row in rows if row.get("profile") == name]) for name in PROFILES},
        "mcnemar": _mcnemar(rows),
    }
    if out is not None:
        write_json(out, summary)
    return summary


def write_json(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w", encoding="utf-8") as handle:
        handle.write(json.dumps(obj, indent=2) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


# --- checks ----------------------------------------------------------------

def _equal(found, expected):
    if isinstance(found, bool) or isinstance(expected, bool):
        return isinstance(found, bool) and isinstance(expected, bool) and found == expected
    if isinstance(found, (int, float)) and isinstance(expected, (int, float)):
        return math.isclose(found, expected, rel_tol=1e-9, abs_tol=0.0)
    if isinstance(found, dict) and isinstance(expected, dict):
        return set(found) == set(expected) and all(_equal(found[key], expected[key]) for key in found)
    if isinstance(found, list) and isinstance(expected, list):
        return len(found) == len(expected) and all(_equal(a, b) for a, b in zip(found, expected))
    return found == expected


def _compare(found, expected, path, problems, label="summary"):
    if isinstance(expected, dict) and isinstance(found, dict):
        for key in list(expected) + [key for key in found if key not in expected]:
            child = f"{path}.{key}" if path else str(key)
            if key not in found:
                problems.append(f"{label} {child}: missing")
            elif key not in expected:
                problems.append(f"{label} {child}: unexpected")
            else:
                _compare(found[key], expected[key], child, problems, label)
        return
    if not _equal(found, expected):
        problems.append(f"{label} {path}: found {found!r} != recomputed {expected!r}")


def summary_path(root, partition, population):
    base = Path(root) / EVIDENCE_DIR
    if population == "dry-run":
        return base / "dry-runs" / "summary.json"
    return base / {"1": "p1/summary.json", "2": "p2/summary.json", "all": "summary.json"}[partition]


def current_profiles(root):
    found = {}
    for name in PROFILES:
        path = Path(root) / PROFILE_DIR / f"{name}.json"
        found[name] = sha256_file(path) if path.is_file() else None
    return found


def reviewer_block(root):
    path = Path(root) / PROFILE_DIR / "E3.json"
    try:
        body = _read_json(path)
    except (OSError, ValueError):
        return None
    block = body.get("reviewer") if isinstance(body, dict) else None
    if not isinstance(block, dict):
        return None
    return {"budget": block.get("budget"), "maxInvocations": block.get("maxInvocations")}


def forge_manifest_sha256(root):
    try:
        return _read_json(Path(root) / "runner/configs/forge-fixtures.json")["forge"]["manifest_sha256"]
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _load_dirs(summary, problems):
    loaded = []
    raw = summary.get("raw_output")
    if not isinstance(raw, list) or not raw:
        problems.append("summary raw_output: missing")
        return loaded
    seen = set()
    for text in raw:
        if not isinstance(text, str) or not text.startswith(f"~/{EVAL_PREFIX}/{RAW_STUDY}/"):
            problems.append(f"raw_output {text!r}: not under ~/{EVAL_PREFIX}/{RAW_STUDY}/")
            continue
        path = resolve_raw(text)
        if path in seen:
            problems.append(f"raw_output {text}: listed twice")
            continue
        seen.add(path)
        if not path.is_dir():
            problems.append(f"raw_output {text}: missing directory")
            continue
        try:
            rows, attempts, records = load_raw(path)
        except ValueError as exc:
            problems.append(str(exc))
            continue
        loaded.append({"path": path, "text": text, "rows": rows, "attempts": attempts, "records": records})
    return loaded


def _receipt_run_id(receipt):
    try:
        body = json.loads(receipt)
    except (TypeError, ValueError):
        return None, None
    if not isinstance(body, dict):
        return None, None
    return body.get("runId"), body.get("tenantId")


def _check_bindings(episode, row, episode_dir, attempts, problems):
    """A row binds to its own receipt and host result (review r1 R1-10) and closes only with its deviation (R1-11a)."""
    session = row["session_id"]
    verification = _read_json_optional(episode_dir / "verification.json")
    receipt = verification.get("receipt") if isinstance(verification, dict) else None
    if isinstance(receipt, str):
        run_id, tenant = _receipt_run_id(receipt)
        if run_id != session or tenant != TENANT:
            problems.append(f"{episode}: verification receipt runId {run_id!r} / tenant {tenant!r} is not this row's session")
    host = _read_json_optional(episode_dir / "host-result.json")
    if isinstance(host, dict) and host.get("session_id") != session:
        problems.append(f"{episode}: host-result.json session_id {host.get('session_id')!r} != row session id")
    if row["terminal"] == "closed_unfinished" and not any(
            isinstance(record, dict) and record.get("event") == "deviation" and record.get("kind") == "closed_unfinished"
            and record.get("episode_id") == episode for record in attempts):
        problems.append(f"{episode}: closed_unfinished without a closed_unfinished deviation in attempts.jsonl")


def _check_attempts(loaded, population, by_id, mode, problems):
    """Every prepared or started id belongs to the population and every started id has a terminal row (review r1 R1-4)
    in the raw directory that started it. An episode started in a second raw directory is a rerun, which the driver
    never makes (it resumes in the same --out and closes an unfinished start there), so it is rejected rather than
    only listed in the summary's retried (review r2 R2-2)."""
    pop = set(population)
    reported = set()
    started_in = {}
    for item in loaded:
        own_rows = {row.get("episode_id") for row in item["rows"] if isinstance(row, dict)}
        for record in item["attempts"]:
            if not isinstance(record, dict) or record.get("event") not in ("prepare", "start"):
                continue
            episode = record.get("episode_id")
            event = record["event"]
            parsed = parse_episode(episode)
            if parsed is None:
                key = (episode, event, "invalid")
                if key not in reported:
                    reported.add(key)
                    problems.append(f"{item['text']}: {event} record names an invalid episode {episode!r}")
                continue
            if episode not in pop and (episode, event, "population") not in reported:
                reported.add((episode, event, "population"))
                problems.append(f"{episode}: {event} record outside the population")
            if mode == "dry-run" and (episode, "refusal") not in reported:
                refusal = dry_run_refusal(parsed[0])
                if refusal:
                    reported.add((episode, "refusal"))
                    problems.append(f"{episode}: {refusal}")
            if event == "start":
                directories = started_in.setdefault(episode, [])
                if item["text"] not in directories:
                    directories.append(item["text"])
                if episode not in by_id and (episode, "row") not in reported:
                    reported.add((episode, "row"))
                    problems.append(f"{episode}: start record without a terminal row")
                elif episode in by_id and episode not in own_rows and (episode, "own-row", item["text"]) not in reported:
                    reported.add((episode, "own-row", item["text"]))
                    problems.append(f"{episode}: start record without a terminal row in its raw directory {item['text']}")
    for episode, directories in started_in.items():
        if len(directories) > 1:
            problems.append(f"{episode}: started in {len(directories)} raw directories ({', '.join(directories)}); "
                            "a rerun in another raw directory is not a resume")


def _check_rows(loaded, population, partition, mode, problems):
    pop = set(population)
    by_id = {}
    sessions = {}
    for item in loaded:
        record_ids = {record.get("invocation"): record for record in item["records"] if isinstance(record, dict)}
        starts = start_counts(item["attempts"])
        for row in item["rows"]:
            if not isinstance(row, dict):
                problems.append(f"{item['text']}: row is not an object")
                continue
            episode = row.get("episode_id")
            by_id.setdefault(episode, []).append(row)
            missing = [key for key in ROW_KEYS if key not in row]
            extra = [key for key in row if key not in ROW_KEYS]
            if missing or extra:
                problems.append(f"{episode}: row keys missing {missing} unexpected {extra}")
                continue
            parsed = parse_episode(episode)
            if parsed is None:
                problems.append(f"{episode}: not an episode id <task>/<E0..E3>")
                continue
            task, profile = parsed
            if mode == "dry-run":
                refusal = dry_run_refusal(task)
                if refusal:
                    problems.append(f"{episode}: {refusal}")
            if row["task"] != task or row["profile"] != profile:
                problems.append(f"{episode}: task/profile fields disagree with the id")
            want_split = "dev" if task in DRY_TASKS or task in WRITE_STALENESS_TASKS else "heldout"
            if row["split"] != want_split:
                problems.append(f"{episode}: split {row['split']!r} != {want_split}")
            want_partition = None if mode == "dry-run" else task_partition(task)
            if row["partition"] != want_partition:
                problems.append(f"{episode}: partition {row['partition']!r} != {want_partition!r}")
            if episode not in pop:
                problems.append(f"{episode}: not in the population")
            if starts.get(episode, 0) < 1:
                problems.append(f"{episode}: no start record in attempts.jsonl")
            if row["status"] not in STATUSES:
                problems.append(f"{episode}: status {row['status']!r}")
            if row["status"] == "error" and not (isinstance(row["cause"], str) and row["cause"]):
                problems.append(f"{episode}: error row without a cause")
            if row["verified"] not in VERIFIED:
                problems.append(f"{episode}: verified {row['verified']!r}")
            session = row["session_id"]
            if not (isinstance(session, str) and session):
                problems.append(f"{episode}: empty session id")
            elif session in sessions:
                problems.append(f"{episode}: session id also used by {sessions[session]}")
            else:
                sessions[session] = episode
            if row["episode_dir"] != f"episodes/{task}/{profile}":
                problems.append(f"{episode}: episode_dir {row['episode_dir']!r}")
            episode_dir = item["path"] / f"episodes/{task}/{profile}"
            spec = _read_json_optional(episode_dir / "episode-spec.json")
            if not isinstance(spec, dict):
                problems.append(f"{episode}: episode-spec.json missing")
            else:
                if spec.get("run_id") != session:
                    problems.append(f"{episode}: session id != episode-spec.json run_id")
                if spec.get("profile_sha256") != row["profile_sha256"]:
                    problems.append(f"{episode}: profile sha256 != episode-spec.json")
            _check_bindings(episode, row, episode_dir, item["attempts"], problems)
            record = record_ids.get(row["invocation"])
            if record is None:
                problems.append(f"{episode}: invocation {row['invocation']!r} has no run record in its raw directory")
            else:
                if not isinstance(record.get("profile_sha256"), dict) or record["profile_sha256"].get(profile) != row["profile_sha256"]:
                    problems.append(f"{episode}: profile sha256 differs from its run record")
                want_record_partition = "all" if mode == "dry-run" else (str(want_partition) if want_partition else None)
                if record.get("partition") != want_record_partition:
                    problems.append(f"{episode}: row partition {row['partition']!r} != its run record's partition "
                                    f"{record.get('partition')!r}")
            expected = expected_row_fields(item["path"], row, item["attempts"])
            for key, value in expected.items():
                if not _equal(row.get(key), value):
                    problems.append(f"{episode}: {key} {row.get(key)!r} != recomputed {value!r}")
    for episode, group in by_id.items():
        if len(group) > 1:
            completed = sum(1 for row in group if row.get("status") == "completed")
            kind = "completed rows" if completed > 1 else "terminal rows"
            problems.append(f"{episode}: {len(group)} {kind}")
    for episode in population:
        if episode not in by_id:
            problems.append(f"{episode}: missing terminal row")
    _check_attempts(loaded, population, by_id, mode, problems)
    if mode == "registered" and partition == "all":
        for number, tasks in (("1", PARTITION_1), ("2", PARTITION_2)):
            if not any(parse_episode(episode) and parse_episode(episode)[0] in tasks for episode in by_id):
                problems.append(f"--partition all: partition {number} rows missing")


def _check_raw_runner(item, records, problems):
    """The runner identity in run.json against the files in the raw directory (review r1 R1-11b)."""
    binary = item["path"] / "runner" / "holdfast-runner"
    copy = item["path"] / "runner" / "runner.plain.json"
    binary_sha = sha256_file(binary) if binary.is_file() else None
    copy_sha = sha256_file(copy) if copy.is_file() else None
    for record in records:
        runner = record.get("runner")
        if not isinstance(runner, dict):
            continue
        label = f"run record {record.get('invocation')}"
        if runner.get("tree_binary_sha256") != binary_sha:
            problems.append(f"{label}: tree_binary_sha256 differs from runner/holdfast-runner in {item['text']}")
        copies = runner.get("config_copy_sha256")
        if not isinstance(copies, dict) or set(copies) - {"plain"}:
            problems.append(f"{label}: config_copy_sha256 {copies!r} (E0-E3 use plain)")
            continue
        if "plain" in copies:
            if copies["plain"] != copy_sha:
                problems.append(f"{label}: runner/runner.plain.json differs from config_copy_sha256 in {item['text']}")
            if copies["plain"] != runner.get("shared_runner_json_sha256"):
                problems.append(f"{label}: plain config copy differs from the shared runner.json")


def _check_records(loaded, root, mode, partition, prereg, problems):
    all_records = []
    for item in loaded:
        records = [record for record in item["records"] if isinstance(record, dict)]
        if not records:
            problems.append(f"{item['text']}: run.json has no records")
        shas = {record.get("git_sha") for record in records}
        if len(shas) > 1:
            problems.append(f"{item['text']}: run records carry different git SHAs {sorted(map(str, shas))}")
        _check_raw_runner(item, records, problems)
        all_records.extend(records)
    if mode == "dry-run":
        shas = {record.get("git_sha") for record in all_records}
        if len(shas) > 1:
            problems.append(f"dry run: run records carry different git SHAs {sorted(map(str, shas))}")
    else:
        # One measurement package = one partition, possibly over several raw directories (review r1 R1-3).
        for number in ("1", "2"):
            shas = {record.get("git_sha") for record in all_records if record.get("partition") == number}
            if len(shas) > 1:
                problems.append(f"partition {number}: run records carry different git SHAs {sorted(map(str, shas))}")
    timeouts = set()
    want_timeout = prereg.get("episode_timeout_s") if (mode == "registered" and prereg) else None
    if mode == "dry-run":
        want_profiles = current_profiles(root)
        want_reviewer = reviewer_block(root)
    else:
        want_profiles = {name: (prereg.get("profiles", {}).get(name) or {}).get("sha256") for name in PROFILES} if prereg else {}
        want_reviewer = prereg.get("reviewer") if prereg else None
    want_manifest = forge_manifest_sha256(root)
    frozen_text = Path(root) / EVIDENCE_DIR / "frozen-code.txt"
    frozen_sha = sha256_file(frozen_text) if frozen_text.is_file() else None
    if mode == "registered" and frozen_sha is None:
        problems.append(f"{EVIDENCE_DIR}/frozen-code.txt: missing")
    revisions = set()
    binaries, images, configs = set(), set(), set()
    for record in all_records:
        label = f"run record {record.get('invocation')}"
        if record.get("population") != mode:
            problems.append(f"{label}: population {record.get('population')!r} != {mode}")
        if mode == "registered" and record.get("partition") not in (("1", "2") if partition == "all" else (partition,)):
            problems.append(f"{label}: partition {record.get('partition')!r}")
        if mode == "dry-run" and record.get("partition") != "all":
            problems.append(f"{label}: dry-run partition {record.get('partition')!r}")
        if record.get("profile_sha256") != want_profiles:
            problems.append(f"{label}: profile sha256 {record.get('profile_sha256')!r} != {want_profiles!r}")
        if record.get("route") != ROUTE:
            problems.append(f"{label}: route {record.get('route')!r} != {ROUTE}")
        revisions.add(record.get("model_revision"))
        if mode == "registered" and prereg and record.get("model_revision") != (prereg.get("model") or {}).get("revision"):
            problems.append(f"{label}: model revision differs from preregistration.json")
        if record.get("sampling") != SAMPLING:
            problems.append(f"{label}: sampling {record.get('sampling')!r}")
        if record.get("budget") != BUDGET:
            problems.append(f"{label}: budget {record.get('budget')!r}")
        if record.get("reviewer") != want_reviewer:
            problems.append(f"{label}: reviewer budget {record.get('reviewer')!r} != {want_reviewer!r}")
        if record.get("forge_manifest_sha256") != want_manifest:
            problems.append(f"{label}: forge manifest sha256 differs from runner/configs/forge-fixtures.json")
        elif mode == "registered" and prereg and record.get("forge_manifest_sha256") != prereg.get("forge_manifest_sha256"):
            problems.append(f"{label}: forge manifest sha256 differs from preregistration.json")
        timeout = record.get("episode_timeout_s")
        if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not timeout > 0:
            problems.append(f"{label}: episode timeout {timeout!r} is not a positive number of seconds")
        else:
            timeouts.add(float(timeout))
            if mode == "registered" and prereg and not _equal(float(timeout), want_timeout):
                problems.append(f"{label}: episode_timeout_s {timeout!r} != preregistration.json {want_timeout!r}")
        if record.get("checker_sha256") != checker_sha256():
            problems.append(f"{label}: checker sha256 differs from this checker")
        frozen = record.get("frozen_code_sha256")
        if not (isinstance(frozen, str) and HEX64.match(frozen)) or record.get("frozen_code_clean") is not True:
            problems.append(f"{label}: frozen code listing was not clean at admission")
        elif mode == "registered" and frozen_sha is not None and frozen != frozen_sha:
            problems.append(f"{label}: frozen_code_sha256 {frozen} != sha256 of frozen-code.txt {frozen_sha}")
        runner = record.get("runner")
        if not isinstance(runner, dict):
            problems.append(f"{label}: runner identity missing")
            continue
        binaries.add(runner.get("tree_binary_sha256"))
        images.add(runner.get("image"))
        configs.add(runner.get("shared_runner_json_sha256"))
        if runner.get("modes") not in ([], ["plain"]):
            problems.append(f"{label}: runner modes {runner.get('modes')!r} (E0-E3 use plain)")
        if mode == "registered":
            if runner.get("deployed_binary_sha256") != MEASUREMENT_DEPLOYED_SHA256:
                problems.append(f"{label}: deployed runner binary {runner.get('deployed_binary_sha256')!r} != "
                                f"{MEASUREMENT_DEPLOYED_SHA256} (phase-b5.md section 4.1)")
            leases = runner.get("unreleased_leases")
            slots = sorted(str(lease[0]) for lease in leases if isinstance(lease, list) and lease) if isinstance(leases, list) else None
            if slots != MEASUREMENT_LEASE_SLOTS or len(slots) != len(leases):
                problems.append(f"{label}: unreleased lease set {leases!r} is not only slot-001 (phase-b5.md section 4.1)")
    if len(timeouts) > 1:
        problems.append(f"run records differ in episode timeout: {sorted(timeouts)}")
    if len(revisions) > 1:
        problems.append(f"run records name different model revisions {sorted(map(str, revisions))}")
    for name, values in (("runner binary sha256", binaries), ("image", images), ("shared runner.json sha256", configs)):
        if len(values) > 1 or None in values:
            problems.append(f"run records differ in {name}: {sorted(map(str, values))}")


def _parse_sha256sum(text, problems):
    entries = []
    for number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        match = re.fullmatch(r"([0-9a-f]{64})  (\S.*)", line)
        if not match:
            problems.append(f"frozen.sha256 line {number}: malformed")
            continue
        entries.append((match.group(1), match.group(2)))
    return entries


def check_frozen(root, problems):
    path = Path(root) / EVIDENCE_DIR / "frozen.sha256"
    if not path.is_file():
        problems.append(f"{EVIDENCE_DIR}/frozen.sha256: missing")
        return
    entries = _parse_sha256sum(path.read_text(encoding="utf-8"), problems)
    listed = {name for _digest, name in entries}
    for name in FROZEN_REQUIRED:
        if name not in listed:
            problems.append(f"frozen.sha256: {name} not listed")
    for digest, name in entries:
        target = Path(root) / name
        if not target.is_file():
            problems.append(f"frozen file missing: {name}")
        elif sha256_file(target) != digest:
            problems.append(f"frozen file changed: {name}")


def check_prereg(directory, root, problems):
    directory = Path(directory)
    path = directory / "preregistration.json"
    if not path.is_file():
        problems.append(f"{path}: missing")
        return None
    try:
        prereg = _read_json(path)
    except (OSError, ValueError) as exc:
        problems.append(f"{path}: {exc}")
        return None
    if not isinstance(prereg, dict):
        problems.append("preregistration.json is not an object")
        return None
    if prereg.get("study") != RAW_STUDY:
        problems.append(f"preregistration study {prereg.get('study')!r}")
    profiles = prereg.get("profiles")
    current = current_profiles(root)
    for name in PROFILES:
        entry = profiles.get(name) if isinstance(profiles, dict) else None
        if not isinstance(entry, dict) or entry.get("path") != f"{PROFILE_DIR}/{name}.json" or entry.get("sha256") != current[name]:
            problems.append(f"preregistration profile {name}: path or sha256 differs from {PROFILE_DIR}/{name}.json")
    partitions = prereg.get("partitions")
    if partitions != {"1": list(PARTITION_1), "2": list(PARTITION_2)}:
        problems.append("preregistration partitions differ from the checker's task lists")
    if prereg.get("episode_ids") != {"1": episode_ids_for(PARTITION_1), "2": episode_ids_for(PARTITION_2)}:
        problems.append("preregistration episode_ids differ from the checker's registered ids")
    model = prereg.get("model")
    if not isinstance(model, dict) or model.get("route") != ROUTE or not (isinstance(model.get("revision"), str) and model["revision"]):
        problems.append("preregistration model: route qwen3-14b-awq with a revision is required")
    if prereg.get("sampling") != SAMPLING:
        problems.append("preregistration sampling must be temperature 0, seed 0")
    if prereg.get("budget") != BUDGET:
        problems.append("preregistration budget must be 60 model / 120 tool calls")
    if prereg.get("reviewer") != reviewer_block(root):
        problems.append("preregistration reviewer budget differs from E3.json")
    manifest = forge_manifest_sha256(root)
    if not (isinstance(prereg.get("forge_manifest_sha256"), str) and prereg["forge_manifest_sha256"] == manifest):
        problems.append(f"preregistration forge_manifest_sha256 {prereg.get('forge_manifest_sha256')!r} != "
                        f"runner/configs/forge-fixtures.json {manifest!r}")
    timeout = prereg.get("episode_timeout_s")
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not timeout > 0:
        problems.append(f"preregistration episode_timeout_s {timeout!r}: a positive number of seconds is required")
    metrics = prereg.get("metrics")
    for name in ("verified", "tokens", "model_calls", "tool_calls", "wall_s", "unknown_outcomes"):
        if not isinstance(metrics, dict) or not (isinstance(metrics.get(name), str) and metrics[name].strip()):
            problems.append(f"preregistration metric {name}: definition missing")
    statistics = prereg.get("statistics")
    if not isinstance(statistics, dict) or statistics.get("interval") != "wilson-95" or \
            statistics.get("test") != "mcnemar-exact-two-sided" or statistics.get("pairs") != [list(pair) for pair in PAIRS]:
        problems.append("preregistration statistics: wilson-95, mcnemar-exact-two-sided over the six pairs required")
    if not (isinstance(prereg.get("runner_identity"), str) and prereg["runner_identity"].strip()):
        problems.append("preregistration runner_identity rule missing")
    if prereg.get("checker_sha256") != checker_sha256():
        problems.append("preregistration checker_sha256 differs from this checker")
    frozen_text = directory / "frozen-code.txt"
    if not frozen_text.is_file():
        problems.append(f"{frozen_text}: missing")
    elif prereg.get("frozen_code_sha256") != sha256_file(frozen_text):
        problems.append("preregistration frozen_code_sha256 differs from frozen-code.txt")
    check_frozen(root, problems)
    return prereg


def check_runs(root, partition, mode):
    problems = []
    root = Path(root)
    path = summary_path(root, partition, mode)
    if mode == "dry-run" and partition != "all":
        problems.append("dry-run mode checks --partition all only")
        return problems
    if not path.is_file():
        problems.append(f"{path}: missing")
        return problems
    try:
        summary = _read_json(path)
    except (OSError, ValueError) as exc:
        problems.append(f"{path}: {exc}")
        return problems
    if not isinstance(summary, dict):
        problems.append(f"{path}: not an object")
        return problems
    prereg = None
    if mode == "registered":
        prereg = check_prereg(root / EVIDENCE_DIR, root, problems)
    if summary.get("population") != mode or summary.get("partition") != partition or summary.get("study") != RAW_STUDY:
        problems.append("summary study, population or partition does not match the command")
    loaded = _load_dirs(summary, problems)
    if mode == "dry-run":
        declared = summary.get("episode_ids")
        population = list(declared) if isinstance(declared, list) else []
        if not population:
            problems.append("dry-run summary declares no episode ids")
        elif sorted(population) != sorted(episode_ids_for(DRY_TASKS)):
            # Contract item 5: every profile on both dry-run tasks, nothing else.
            problems.append(f"dry-run population {sorted(map(str, population))} != the 8 dry-run episodes "
                            f"{sorted(episode_ids_for(DRY_TASKS))}")
        for episode in population:
            parsed = parse_episode(episode)
            if parsed is None:
                problems.append(f"{episode}: not an episode id")
            else:
                refusal = dry_run_refusal(parsed[0])
                if refusal:
                    problems.append(f"{episode}: {refusal}")
    else:
        population = episode_ids_for(registered_tasks(partition))
    _check_rows(loaded, population, partition, mode, problems)
    _check_records(loaded, root, mode, partition, prereg, problems)
    if loaded:
        expected = summarize(partition, mode, [item["path"] for item in loaded])
        expected["raw_output"] = [item["text"] for item in loaded]
        _compare(summary, expected, "", problems)
    return problems


def _finish(problems):
    for problem in problems:
        print(problem)
    print("OK" if not problems else f"{len(problems)} problem(s)")
    return 0 if not problems else 1


def main(argv=None):
    parser = argparse.ArgumentParser(prog="check_runs.py", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    runs = sub.add_parser("runs")
    runs.add_argument("--partition", required=True, choices=("1", "2", "all"))
    runs.add_argument("--root", required=True)
    runs.add_argument("--population", default="registered", choices=("registered", "dry-run"))
    prereg = sub.add_parser("prereg")
    prereg.add_argument("dir")
    prereg.add_argument("--root", default=".")
    summarize_cmd = sub.add_parser("summarize")
    summarize_cmd.add_argument("--partition", required=True, choices=("1", "2", "all"))
    summarize_cmd.add_argument("--population", required=True, choices=("registered", "dry-run"))
    summarize_cmd.add_argument("--out", required=True)
    summarize_cmd.add_argument("raw", nargs="+")
    args = parser.parse_args(argv)
    if args.command == "runs":
        return _finish(check_runs(args.root, args.partition, args.population))
    if args.command == "prereg":
        problems = []
        check_prereg(args.dir, args.root, problems)
        return _finish(problems)
    summarize(args.partition, args.population, args.raw, out=args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
