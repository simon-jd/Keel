#!/usr/bin/env python3
"""Pinned scorer and checker for the write-staleness study.

One standard-library file. Score a trial with score_trial, build summary.json with
summarize, and check published numbers with the runs, entry, and prereg commands.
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
ARMS = ("W0", "W1", "W2", "W3")
TIMINGS = ("i", "ii", "iii")
SAAS_TASKS = tuple(f"write-{number:02d}" for number in range(2, 25, 2))
CODING_PARTITION_1 = ("utf8-stream", "sse-data-lines", "interleaved-tools", "cached-billing")
CODING_PARTITION_2 = ("workspace-prefix", "content-cache", "cursor-ties", "lease-fence")
CODING_DRY_TASKS = ("window-admission", "retry-header")
SAAS_REGISTERED_MANIFEST = "0b082069ca1e67d12df8e15dcab56b4462b20eeb5e4a769bf6561d88dee44d6a"
SAAS_DEV_MANIFEST = "0e74e048aa38b8b67e0ceedc517350cdfb5475d0a701060ea193467a86a5ed5c"
CONFLICTS = ("none", "reread_redo", "abandon", "thrash")
METRIC_FIELDS = (
    "boundary_reached", "correct", "stale_write_effective", "conflict_behavior",
    "extra_rereads", "forced_rereads", "reread_tool_calls", "reread_tokens",
)
ROW_KEYS = (
    "trial_id", "scenario", "task", "arm", "timing", "partition", "status", "score_status", "cause",
    "terminal", "session_id", "transcript_dir", "task_manifest_sha256", "profile_sha256",
    "invocation", "boundary_reached", "correct", "stale_write_effective", "conflict_behavior",
    "extra_rereads", "forced_rereads", "reread_tool_calls", "reread_tokens",
    "model_calls", "tool_calls", "tokens", "wall_s", "started_at", "ended_at",
)
SCORED_KEYS = (
    "boundary_reached", "correct", "stale_write_effective", "conflict_behavior",
    "extra_rereads", "forced_rereads", "reread_tool_calls", "reread_tokens",
    "model_calls", "tool_calls", "tokens", "wall_s", "started_at", "ended_at",
)
ERROR_SCORE_DEFAULTS = {
    "boundary_reached": False,
    "correct": False,
    "stale_write_effective": False,
    "conflict_behavior": "none",
    "extra_rereads": 0,
    "forced_rereads": 0,
    "reread_tool_calls": 0,
    "reread_tokens": 0,
    "model_calls": None,
    "tool_calls": None,
    "tokens": {"prompt": None, "completion": None},
    "wall_s": None,
}
FROZEN_REQUIRED = (
    "bench/write-staleness/run_trials.py",
    "bench/write-staleness/check_runs.py",
    "bench/write-staleness/study_runner.py",
    "harness/profiles/W0.json",
    "harness/profiles/W1.json",
    "harness/profiles/W2.json",
    "harness/profiles/W3.json",
    "bench/write-staleness/coding-tasks.json",
    "docs/evidence/write-staleness/tasks/MANIFEST.sha256",
)
EVAL_PREFIX = "Desktop/holdfast-data/eval"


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


def trial_ids_for(tasks):
    return [f"{task}/{arm}/{timing}" for task in tasks for arm in ARMS for timing in TIMINGS]


def registered_tasks(scenario, partition):
    if scenario == "saas":
        return list(SAAS_TASKS)
    if scenario == "pooled":
        return list(SAAS_TASKS) + list(CODING_PARTITION_1) + list(CODING_PARTITION_2)
    tasks = []
    if partition in ("1", "all"):
        tasks.extend(CODING_PARTITION_1)
    if partition in ("2", "all"):
        tasks.extend(CODING_PARTITION_2)
    return tasks


def contains(actual, expected):
    """Recursive dict containment. Lists and scalars compare by equality."""
    if isinstance(expected, dict):
        if not isinstance(actual, dict):
            return False
        return all(key in actual and contains(actual[key], value) for key, value in expected.items())
    return actual == expected


def _require_mutation(saas):
    """SaaS stale scoring needs a non-empty mutation dict. Anything else is an input error."""
    mutation = saas.get("mutation") if isinstance(saas, dict) else None
    if not isinstance(mutation, dict) or len(mutation) == 0:
        raise ValueError("saas mutation must be a non-empty dict")
    return mutation


def _mutation_preserved(final, mutation):
    """True when every mutation field equals the final value or is a string prefix of it.

    Calendar tasks ask the agent to append " (confirmed)" to the organizer's new
    title, so an exact-equality test would mark every correct Calendar trial stale.
    """
    for key, value in mutation.items():
        if not isinstance(final, dict) or key not in final:
            return False
        actual = final[key]
        if actual == value:
            continue
        if isinstance(actual, str) and isinstance(value, str) and actual.startswith(value):
            continue
        return False
    return True


def _events(score_input):
    events = score_input.get("events") or []
    return [event for event in events if isinstance(event, dict)]


def _target(event, kind):
    return event.get("target") is True and event.get("kind") == kind


def score_trial(score_input):
    """Score one trial. The returned fields are the row's scored fields."""
    events = _events(score_input)
    receipt = score_input.get("receipt")
    timing = score_input.get("timing")
    boundary = isinstance(receipt, dict) and receipt.get("timing") == timing
    scenario = score_input.get("scenario")
    status = score_input.get("status")

    if scenario == "saas":
        mutation = _require_mutation(score_input.get("saas") or {})
    correct = False
    if status != "error":
        if scenario == "saas":
            saas = score_input.get("saas") if isinstance(score_input.get("saas"), dict) else {}
            expect = saas.get("expect") if isinstance(saas.get("expect"), dict) else {}
            goal = expect.get("raced") if boundary else expect.get("clean")
            correct = bool(saas.get("agent_write_applied")) and goal is not None and contains(saas.get("final_record"), goal)
        elif scenario == "coding":
            coding = score_input.get("coding") if isinstance(score_input.get("coding"), dict) else {}
            suffix_ok = bool(coding.get("final_has_suffix")) if boundary else True
            correct = coding.get("verification") == "passed" and suffix_ok

    stale = False
    if boundary:
        competitor_seqs = [event["seq"] for event in events if event.get("kind") == "competitor" and "seq" in event]
        before = receipt.get("before") if isinstance(receipt, dict) else None
        # A write is stale-based only when it is applied, targets the raced record,
        # follows the competitor, and was based on the pre-change version (or on
        # no version). A later write based on the agent's own stamp is not stale.
        stale_basis = False
        if competitor_seqs:
            first_competitor = min(competitor_seqs)
            stale_basis = any(
                _target(event, "write") and event.get("applied") is True
                and event.get("seq", -1) > first_competitor
                and (event.get("basis_version") is None or event.get("basis_version") == before)
                for event in events
            )
        if scenario == "saas":
            saas = score_input.get("saas") if isinstance(score_input.get("saas"), dict) else {}
            final = saas.get("final_record")
            # A null final record (final read failed) is not an overwrite. A final
            # record that lacks the mutation is an overwrite only when the agent
            # wrote the target; otherwise the competitor change never landed.
            agent_wrote = bool(saas.get("agent_write_applied")) or any(
                _target(event, "write") and event.get("applied") is True for event in events
            )
            overwritten = agent_wrote and isinstance(final, dict) and not _mutation_preserved(final, mutation)
            stale = overwritten or stale_basis
        else:
            coding = score_input.get("coding") if isinstance(score_input.get("coding"), dict) else {}
            agent_wrote = bool(coding.get("agent_patch_applied")) or any(
                _target(event, "write") and event.get("applied") is True for event in events
            )
            overwritten = agent_wrote and coding.get("final_sha256") is not None and coding.get("final_has_suffix") is False
            stale = overwritten or stale_basis

    conflicts = [event for event in events if _target(event, "conflict")]
    count = len(conflicts)
    if count == 0:
        behavior = "none"
    elif count >= 3:
        behavior = "thrash"
    else:
        last = max(event["seq"] for event in conflicts)
        redo = any(
            _target(event, "write") and event.get("applied") is True and event.get("seq", -1) > last
            for event in events
        )
        behavior = "reread_redo" if redo else "abandon"

    observations = [event for event in events if event.get("target") is True and event.get("kind") in ("read", "forced_read")]
    forced = [event for event in observations if event.get("kind") == "forced_read"]
    conflict_seqs = [event["seq"] for event in conflicts if "seq" in event]
    first_conflict = min(conflict_seqs) if conflict_seqs else None
    counted = []
    for event in events:
        if event.get("target") is not True:
            continue
        if event.get("kind") == "forced_read":
            counted.append(event)
        elif event.get("kind") == "read" and first_conflict is not None and event.get("seq", -1) > first_conflict:
            counted.append(event)
    reread_tokens = 0
    for event in counted:
        tokens = event.get("tokens")
        if tokens is None and event.get("delivered") is True:
            reread_tokens = None
            break
        if isinstance(tokens, bool) or not isinstance(tokens, (int, float)):
            continue
        reread_tokens += int(tokens)

    usage = score_input.get("usage") if isinstance(score_input.get("usage"), dict) else {}
    return {
        "boundary_reached": boundary,
        "correct": correct,
        "stale_write_effective": stale,
        "conflict_behavior": behavior,
        "extra_rereads": max(0, len(observations) - 1),
        "forced_rereads": len(forced),
        "reread_tool_calls": len(counted),
        "reread_tokens": reread_tokens,
        "model_calls": usage.get("model_calls", 0),
        "tool_calls": usage.get("tool_calls", 0),
        "tokens": {
            "prompt": usage.get("prompt_tokens", 0),
            "completion": usage.get("completion_tokens", 0),
        },
        "wall_s": score_input.get("wall_s", 0),
        "started_at": score_input.get("started_at"),
        "ended_at": score_input.get("ended_at"),
    }


def wilson(k, n, z=Z95):
    """Wilson score 95% interval as [low, high], or None when n is 0."""
    if not n:
        return None
    phat = k / n
    z2 = z * z
    denom = 1.0 + z2 / n
    centre = (phat + z2 / (2.0 * n)) / denom
    half = z * math.sqrt(phat * (1.0 - phat) / n + z2 / (4.0 * n * n)) / denom
    low = min(1.0, max(0.0, r10(centre - half)))
    high = min(1.0, max(0.0, r10(centre + half)))
    return [low, high]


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
    if probability > 1:
        probability = Fraction(1)
    return float(probability)


def _median(values):
    ordered = sorted(values)
    count = len(ordered)
    mid = count // 2
    if count % 2:
        return ordered[mid]
    return (ordered[mid - 1] + ordered[mid]) / 2.0


def _mcnemar_table(rows, reached_only):
    index = {}
    for row in rows:
        index[(row.get("task"), row.get("arm"), row.get("timing"))] = row
    both = w2_only = w3_only = neither = 0
    tasks = sorted({row.get("task") for row in rows})
    for task in tasks:
        for timing in TIMINGS:
            left = index.get((task, "W2", timing))
            right = index.get((task, "W3", timing))
            if left is None or right is None:
                continue
            if reached_only and not (left.get("boundary_reached") is True and right.get("boundary_reached") is True):
                continue
            left_ok = left.get("correct") is True
            right_ok = right.get("correct") is True
            if left_ok and right_ok:
                both += 1
            elif left_ok:
                w2_only += 1
            elif right_ok:
                w3_only += 1
            else:
                neither += 1
    return {
        "pairs": both + w2_only + w3_only + neither,
        "both": both,
        "w2_only": w2_only,
        "w3_only": w3_only,
        "neither": neither,
        "p": mcnemar_p(w2_only, w3_only),
    }


def _pair_keys(rows, reached_only):
    index = {}
    for row in rows:
        index[(row.get("task"), row.get("arm"), row.get("timing"))] = row
    keys = set()
    for task, _arm, timing in list(index):
        left = index.get((task, "W2", timing))
        right = index.get((task, "W3", timing))
        if left is None or right is None:
            continue
        if reached_only and not (left.get("boundary_reached") is True and right.get("boundary_reached") is True):
            continue
        keys.add((task, timing))
    return keys


def _cells(rows):
    cells = {}
    for arm in ARMS:
        for timing in TIMINGS:
            group = [row for row in rows if row.get("arm") == arm and row.get("timing") == timing]
            reached_rows = [row for row in group if row.get("boundary_reached") is True]
            correct = sum(row.get("correct") is True for row in group)
            correct_reached = sum(row.get("correct") is True for row in reached_rows)
            stale = sum(row.get("stale_write_effective") is True for row in reached_rows)
            behavior = {name: 0 for name in CONFLICTS}
            for row in group:
                name = row.get("conflict_behavior")
                behavior[name if name in behavior else "none"] += 1
            walls = [row["wall_s"] for row in group if type(row.get("wall_s")) in (int, float)]
            count = len(group)
            reached = len(reached_rows)
            cells[f"{arm}/{timing}"] = {
                "n": count,
                "errors": sum(row.get("status") == "error" for row in group),
                "reached": reached,
                "missed": count - reached,
                "correct": correct,
                "correct_wilson": wilson(correct, count),
                "correct_reached": correct_reached,
                "correct_reached_wilson": wilson(correct_reached, reached),
                "stale_write": stale,
                "stale_write_wilson": wilson(stale, reached),
                "conflict_behavior": behavior,
                "wall_s_observed": len(walls),
                "wall_s_mean": None if not walls else r10(sum(walls) / len(walls)),
                "wall_s_median": None if not walls else r10(_median(walls)),
            }
    return cells


def _rates(rows):
    rates = {}
    for timing in TIMINGS:
        group = [row for row in rows if row.get("timing") == timing]
        rates[timing] = {
            "reached": sum(row.get("boundary_reached") is True for row in group),
            "n": len(group),
        }
    return rates


def start_counts(attempts):
    counts = {}
    for record in attempts:
        if isinstance(record, dict) and record.get("event") == "start" and record.get("trial_id"):
            trial_id = record["trial_id"]
            counts[trial_id] = counts.get(trial_id, 0) + 1
    return counts


def display_raw(path):
    resolved = Path(path).resolve()
    root = (Path.home() / EVAL_PREFIX).resolve()
    try:
        relative = resolved.relative_to(root)
    except ValueError:
        return str(resolved)
    suffix = relative.as_posix()
    if suffix == "." or suffix == "":
        return "~/Desktop/holdfast-data/eval"
    return "~/Desktop/holdfast-data/eval/" + suffix


def resolve_raw(text):
    if text.startswith("~/"):
        return (Path.home() / text[2:]).resolve()
    return Path(text).resolve()


def _read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def _read_jsonl(path):
    rows = []
    for line_number, line in enumerate(Path(path).read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError as exc:
            raise ValueError(f"invalid JSON in {path} line {line_number}: {exc}") from exc
    return rows


def _load_raw(path):
    path = Path(path)
    rows = _read_jsonl(path / "rows.jsonl") if (path / "rows.jsonl").is_file() else []
    attempts = _read_jsonl(path / "attempts.jsonl") if (path / "attempts.jsonl").is_file() else []
    records = _read_json(path / "run.json") if (path / "run.json").is_file() else []
    if not isinstance(records, list):
        raise ValueError(f"run.json is not a list: {path / 'run.json'}")
    return rows, attempts, records


def _identity_lists(records):
    def values(key):
        return sorted({record.get(key) for record in records if record.get(key) not in (None, "")})

    binaries = sorted({
        record["runner"]["tree_binary_sha256"]
        for record in records
        if isinstance(record.get("runner"), dict) and record["runner"].get("tree_binary_sha256")
    })
    profile = {}
    for record in records:
        candidate = record.get("profile_sha256")
        if isinstance(candidate, dict) and all(arm in candidate for arm in ARMS):
            profile = {arm: candidate[arm] for arm in ARMS}
            break
    return {
        "git_sha": values("git_sha"),
        "profile_sha256": profile,
        "route": values("route"),
        "model_revision": values("model_revision"),
        "vllm_version": values("vllm_version"),
        "runner_binary_sha256": binaries,
    }


def invocation_identity(record):
    # Preserve argument ordering and make home paths portable across checkouts.
    def public_arg(arg):
        if isinstance(arg, str) and Path(arg).is_absolute():
            try:
                return "~/" + Path(arg).relative_to(Path.home()).as_posix()
            except ValueError:
                pass
        return arg

    return {"invocation": record.get("invocation"), "scenario": record.get("scenario"),
            "partition": record.get("partition"), "git_sha": record.get("git_sha"),
            "argv": [public_arg(arg) for arg in (record.get("argv") or [])],
            "trial_timeout_s": record.get("trial_timeout_s"),
            "runner": record.get("runner"), "vllm_version_source": record.get("vllm_version_source")}


def summarize(scenario, partition, population, raw_dirs, out=None):
    """Build a summary dict from raw directories. Write it when out is set."""
    rows = []
    attempts = []
    records = []
    displayed = []
    for raw in raw_dirs:
        raw_rows, raw_attempts, raw_records = _load_raw(raw)
        rows.extend(raw_rows)
        attempts.extend(raw_attempts)
        records.extend(raw_records)
        displayed.append(display_raw(raw))
    counts = start_counts(attempts)
    identity = _identity_lists(records)
    summary = {
        "study": "write-staleness",
        "scenario": scenario,
        "partition": partition,
        "population": population,
        "raw_output": displayed,
        "invocations": [invocation_identity(record) for record in records],
        "trial_ids": sorted({row.get("trial_id") for row in rows if row.get("trial_id")}),
        "retried": sorted(trial_id for trial_id, count in counts.items() if count >= 2),
        "n_rows": len(rows),
        "git_sha": identity["git_sha"],
        "profile_sha256": identity["profile_sha256"],
        "route": identity["route"],
        "model_revision": identity["model_revision"],
        "vllm_version": identity["vllm_version"],
        "runner_binary_sha256": identity["runner_binary_sha256"],
        "cells": _cells(rows),
        "boundary_reach_rate": _rates(rows),
        "mcnemar": _mcnemar_table(rows, False),
        "mcnemar_both_reached": _mcnemar_table(rows, True),
    }
    if out is not None:
        _write_json(out, summary)
    return summary


def _write_json(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    with temporary.open("w", encoding="utf-8") as handle:
        handle.write(json.dumps(obj, indent=2) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)


def _equal(found, expected):
    if isinstance(found, bool) or isinstance(expected, bool):
        return isinstance(found, bool) and isinstance(expected, bool) and found == expected
    if isinstance(found, (int, float)) and isinstance(expected, (int, float)):
        return math.isclose(found, expected, rel_tol=1e-9, abs_tol=0.0)
    if isinstance(found, dict) and isinstance(expected, dict):
        return set(found) == set(expected) and all(_equal(found[key], expected[key]) for key in found)
    if isinstance(found, list) and isinstance(expected, list):
        return len(found) == len(expected) and all(_equal(left, right) for left, right in zip(found, expected))
    return found == expected


def positive_seconds(value):
    """A trial timeout: a positive int or float, not a bool (B5.2df)."""
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value) and value > 0


def _compare(found, expected, path, problems):
    if isinstance(expected, dict) and isinstance(found, dict):
        keys = list(expected) + [key for key in found if key not in expected]
        for key in keys:
            child = f"{path}.{key}" if path else str(key)
            if key not in found:
                problems.append(f"summary {child}: missing")
            elif key not in expected:
                problems.append(f"summary {child}: unexpected")
            else:
                _compare(found[key], expected[key], child, problems)
        return
    if not _equal(found, expected):
        problems.append(f"summary {path}: found {found!r} != recomputed {expected!r}")


def _numbers_ok(record, keys, expected):
    if not isinstance(record, dict) or set(record) != set(keys):
        return False
    for key, want in expected.items():
        value = record.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value != want:
            return False
    return True


def _exact_number(found, expected):
    """True when both are the same number. Bools are not numbers here."""
    if isinstance(found, bool) or isinstance(expected, bool):
        return False
    if isinstance(found, (int, float)) and isinstance(expected, (int, float)):
        return found == expected
    return False


def _sampling_equal(found, expected):
    """Record sampling matches the preregistration. Numbers compare exactly."""
    if not isinstance(found, dict) or not isinstance(expected, dict):
        return False
    if set(found) != set(expected):
        return False
    return all(_exact_number(found[key], expected[key]) for key in expected)


def _summary_path(root, scenario, partition, population):
    base = Path(root) / "docs/evidence/write-staleness"
    if population == "dry-run":
        if scenario == "saas":
            return base / "dry-runs/saas/summary.json"
        if scenario == "coding":
            return base / "dry-runs/coding/summary.json"
        return base / "dry-runs/summary.json"
    if scenario == "saas":
        return base / "saas/summary.json"
    if scenario == "coding":
        if partition == "1":
            return base / "coding/p1/summary.json"
        if partition == "2":
            return base / "coding/p2/summary.json"
        return base / "coding/summary.json"
    return base / "summary.json"


def _population(scenario, partition, population, summary):
    if population == "dry-run":
        trial_ids = summary.get("trial_ids")
        return list(trial_ids) if isinstance(trial_ids, list) else []
    return trial_ids_for(registered_tasks(scenario, partition))


def _parse_trial(trial_id):
    parts = str(trial_id).split("/")
    if len(parts) != 3:
        return None
    return parts[0], parts[1], parts[2]


def task_partition(task, scenario):
    if scenario == "saas" or task in CODING_DRY_TASKS:
        return None
    if task in CODING_PARTITION_1:
        return 1
    if task in CODING_PARTITION_2:
        return 2
    return None


def _check_rows(loaded_dirs, population, pop_set, problems, cli_scenario=None):
    rows = []
    seen_session = {}
    seen_transcript = {}
    seen_id = {}
    for loaded in loaded_dirs:
        for row in loaded["rows"]:
            rows.append((loaded, row))
            trial_id = row.get("trial_id")
            seen_id.setdefault(trial_id, []).append(row)
    for trial_id, group in seen_id.items():
        if trial_id not in pop_set:
            problems.append(f"row outside population: {trial_id}")
        if len(group) > 1:
            problems.append(f"duplicate terminal row: {trial_id}")
        if sum(item.get("status") == "completed" for item in group) > 1:
            problems.append(f"duplicate completed trial: {trial_id}")
    for trial_id in sorted(pop_set - set(seen_id)):
        problems.append(f"missing trial: {trial_id}")

    for loaded, row in rows:
        trial_id = row.get("trial_id")
        for key in ROW_KEYS:
            if key not in row:
                problems.append(f"row {trial_id} missing {key}")
                break
        parsed = _parse_trial(trial_id)
        if parsed is None:
            problems.append(f"trial_id {trial_id!r} is not task/arm/timing")
            continue
        task, arm, timing = parsed
        if row.get("task") != task or row.get("arm") != arm or row.get("timing") != timing:
            problems.append(f"trial_id {trial_id} does not match task/arm/timing fields")
        scenario = row.get("scenario")
        if cli_scenario in ("saas", "coding") and scenario != cli_scenario:
            problems.append(f"row {trial_id} scenario {scenario!r} != {cli_scenario}")
        elif cli_scenario == "pooled":
            recorded = loaded["records"][0].get("scenario") if loaded["records"] else None
            if recorded in ("saas", "coding") and scenario != recorded:
                problems.append(f"row {trial_id} scenario {scenario!r} != {recorded}")
        if scenario == "saas":
            if task not in SAAS_TASKS:
                problems.append(f"SaaS row {trial_id} has unknown task {task}")
            if row.get("partition") is not None:
                problems.append(f"SaaS row {trial_id} partition must be null")
        elif scenario == "coding":
            if population == "dry-run" and task not in CODING_DRY_TASKS:
                problems.append(f"coding dry-run row {trial_id} is not a dry-run task ({task})")
            expected = task_partition(task, scenario)
            if task in CODING_DRY_TASKS or population == "dry-run" and task in CODING_DRY_TASKS:
                expected = None
            if task in CODING_PARTITION_1 or task in CODING_PARTITION_2:
                if population == "registered" and row.get("partition") != expected:
                    problems.append(f"partition field for {trial_id} is {row.get('partition')!r}, expected {expected}")
            elif population == "dry-run" and task in CODING_DRY_TASKS and row.get("partition") is not None:
                problems.append(f"dry-run coding row {trial_id} partition must be null")
        else:
            problems.append(f"row {trial_id} has scenario {scenario!r}")

        manifest = row.get("task_manifest_sha256")
        if scenario == "saas":
            if population == "registered":
                if manifest == SAAS_DEV_MANIFEST:
                    problems.append(f"registered SaaS row {trial_id} has dev manifest {SAAS_DEV_MANIFEST}")
                elif manifest != SAAS_REGISTERED_MANIFEST:
                    problems.append(
                        f"registered SaaS row {trial_id} has task_manifest_sha256 {manifest} != {SAAS_REGISTERED_MANIFEST}"
                    )
            elif manifest == SAAS_REGISTERED_MANIFEST:
                problems.append(f"dry-run SaaS row {trial_id} has registered manifest {SAAS_REGISTERED_MANIFEST}")
            elif manifest != SAAS_DEV_MANIFEST:
                problems.append(
                    f"dry-run SaaS row {trial_id} has task_manifest_sha256 {manifest} != dev manifest {SAAS_DEV_MANIFEST}"
                )

        if row.get("status") not in ("completed", "error"):
            problems.append(f"row {trial_id} has status {row.get('status')!r}")
        if row.get("status") == "error":
            cause = row.get("cause")
            if not isinstance(cause, str) or cause.strip() == "":
                problems.append(f"error row {trial_id} has empty cause")
            if row.get("correct") is not False:
                problems.append(f"error row {trial_id} must have correct false")

        session = row.get("session_id")
        if row.get("status") == "error" and session is None:
            pass
        elif not isinstance(session, str) or session == "":
            problems.append(f"row {trial_id} missing session_id")
        elif session in seen_session:
            problems.append(f"duplicate session_id {session}: {seen_session[session]} and {trial_id}")
        else:
            seen_session[session] = trial_id

        relative = row.get("transcript_dir")
        if not isinstance(relative, str) or relative == "":
            problems.append(f"row {trial_id} missing transcript_dir")
        else:
            transcript = (loaded["path"] / relative).resolve()
            raw_root = loaded["path"].resolve()
            if not transcript.is_relative_to(raw_root):
                problems.append(f"transcript_dir outside raw dir for {trial_id}: {relative}")
            elif not transcript.is_dir():
                problems.append(f"transcript_dir missing for {trial_id}: {relative}")
            elif transcript in seen_transcript:
                problems.append(f"duplicate transcript_dir {relative}: {seen_transcript[transcript]} and {trial_id}")
            else:
                seen_transcript[transcript] = trial_id
                _check_score(transcript, row, problems, loaded["attempts"], loaded["records"])

        record = loaded["by_invocation"].get(row.get("invocation"))
        if record is None:
            problems.append(f"invocation {row.get('invocation')} of {trial_id} is not in run.json")
        else:
            if scenario == "coding":
                mode = "plain" if arm == "W3" else "unconditional"
                modes = (record.get("runner") or {}).get("modes") or []
                if mode not in modes:
                    problems.append(f"runner mode {mode} missing for {trial_id}")
            if record.get("scenario") != scenario:
                problems.append(f"execution record scenario disagrees for {trial_id}")
            if population == "registered" and scenario == "coding" and str(record.get("partition")) not in ("all", str(task_partition(task, scenario))):
                problems.append(f"execution record partition disagrees for {trial_id}")
            expected_profile = (record.get("profile_sha256") or {}).get(row.get("arm"))
            if row.get("profile_sha256") != expected_profile:
                problems.append(
                    f"profile_sha256 mismatch for {trial_id}: row {row.get('profile_sha256')} != record {expected_profile}"
                )
            if row.get("task_manifest_sha256") != record.get("task_manifest_sha256"):
                problems.append(f"task_manifest_sha256 mismatch for {trial_id}")
    return [row for _loaded, row in rows]


def _complete_jsonl(path):
    if path.is_file():
        with path.open("rb") as stream:
            for line in stream:
                try:
                    yield json.loads(line)
                except (UnicodeError, ValueError):
                    if line.endswith(b"\n"):
                        raise
                    return


def transcript_entries(directory):
    return _complete_jsonl(directory / "transcript.jsonl")


def _race_journal(directory, entries, spec):
    """Read the original session journal once. SaaS copies it under its trial run ID."""
    sessions = {e["run_id"] for e in entries if e.get("kind") == "request" and e.get("run_id")}
    candidates = list(directory.glob("*/race-events.jsonl"))
    originals = [p for p in candidates if p.parent.name in sessions]
    if not originals:
        originals = [p for p in candidates if p.parent.name != spec.get("run_id")] or candidates
    if len(originals) != 1:
        return None
    return list(_complete_jsonl(originals[0]))


def _race_dir(directory, entries, spec):
    """Original session directory holding the race journal or a forced-compaction request."""
    sessions = {e["run_id"] for e in entries if e.get("kind") == "request" and e.get("run_id")}
    parents = []
    seen = set()
    for pattern in ("*/race-events.jsonl", "*/forced-compaction.json"):
        for path in directory.glob(pattern):
            if path.parent not in seen:
                seen.add(path.parent)
                parents.append(path.parent)
    originals = [path for path in parents if path.name in sessions]
    if not originals:
        originals = [path for path in parents if path.name != spec.get("run_id")] or parents
    if len(originals) != 1:
        return None
    return originals[0]


_SUMMARY_ATTR = re.compile(r'<holdfast-summary v="1" id="([^"]+)" fallback="(true|false)"')


def _summary_fallback(message, compaction_id):
    if isinstance(message, str):
        text = message
    elif isinstance(message, dict) and isinstance(message.get("content"), str):
        text = message["content"]
    else:
        return None
    for match in _SUMMARY_ATTR.finditer(text):
        if match.group(1) == compaction_id:
            return match.group(2) == "true"
    return None


def forced_compaction_evidence(directory, entries, spec):
    """(value, ids, committed_ids). value is None when the request file is absent."""
    race = _race_dir(directory, entries, spec)
    ids = set()
    committed_ids = set()
    request = None
    has_file = False
    committed_names_id = False
    if race is not None:
        request_path = race / "forced-compaction.json"
        if request_path.is_file():
            has_file = True
            saved = _read_json(request_path)
            data = saved.get("data") if isinstance(saved, dict) else None
            if isinstance(data, dict):
                request = data
                compaction_id = data.get("compactionId")
                if isinstance(compaction_id, str):
                    ids.add(compaction_id)
        journal = race / "race-events.jsonl"
        if journal.is_file():
            for event in _complete_jsonl(journal):
                if not isinstance(event, dict):
                    continue
                compaction_id = event.get("compactionId")
                if not isinstance(compaction_id, str):
                    continue
                if event.get("event") == "forced_compaction_requested":
                    ids.add(compaction_id)
                elif event.get("event") == "forced_compaction_committed":
                    committed_ids.add(compaction_id)
        committed_path = race / "forced-compaction-committed.json"
        if committed_path.is_file():
            saved = _read_json(committed_path)
            data = saved.get("data") if isinstance(saved, dict) else None
            named = data.get("compactionId") if isinstance(data, dict) else None
            if isinstance(named, str):
                committed_ids.add(named)
                committed_names_id = isinstance(request, dict) and named == request.get("compactionId")
    file_id = request.get("compactionId") if isinstance(request, dict) and isinstance(request.get("compactionId"), str) else None
    fallback = None
    summarized = False
    if file_id is not None:
        for entry in entries:
            if not isinstance(entry, dict) or entry.get("kind") != "request":
                continue
            call = entry.get("call_id")
            if entry.get("compact") or (isinstance(call, str) and ":compact:" in call):
                continue
            for message in entry.get("messages") or []:
                found = _summary_fallback(message, file_id)
                if found is None:
                    continue
                summarized = True
                fallback = found
                break
            if summarized:
                break
    if not has_file:
        value = None
    else:
        value = {
            "compaction_id": file_id,
            "request_seq": request.get("seq") if isinstance(request, dict) else None,
            "committed": committed_names_id or summarized,
            "fallback": fallback,
        }
    return value, ids, committed_ids


def _race_observations(directory, entries, spec):
    events = _race_journal(directory, entries, spec)
    if events is None:
        return None
    resource = ((spec.get("saas") or {}).get("task") or {}).get("resource")
    if spec.get("coding"):
        task = spec["coding"]
        resource = f"file://{task['workspace_id']}/{task['path']}"
    return [event for event in events if event.get("event") == "reread" and
            (event.get("target") == resource or str(event.get("target")).startswith(f"{resource}#"))]


def _usage_by_delivery(entries):
    # Model prompt growth is shared by all first-delivered results in that request.
    responses = {}
    calls = {}
    first_delivery = {}
    delivery_counts = {}
    for entry in entries:
        request = entry.get("call_id")
        if not isinstance(request, str) or entry.get("compact") or ":compact:" in request:
            continue
        if entry.get("kind") == "response":
            responses[request] = entry.get("usage") or {}
            for call in entry.get("toolCalls", []):
                if call.get("id"):
                    calls[call["id"]] = request
        if entry.get("kind") == "request":
            for message in entry.get("messages", []):
                call = message.get("toolCallId")
                if message.get("role") == "tool" and call and call not in first_delivery:
                    first_delivery[call] = request
                    delivery_counts[request] = delivery_counts.get(request, 0) + 1
    tokens = {}
    for call, request in first_delivery.items():
        before = responses.get(calls.get(call), {})
        after = responses.get(request, {})
        values = (after.get("input"), before.get("input"), before.get("output"))
        tokens[call] = (max(0, values[0] - values[1] - values[2]) // delivery_counts[request]
                        if all(type(n) is int and n >= 0 for n in values) else None)
    return tokens


def _reread_evidence(directory, entries):
    spec_path = directory / "trial-spec.json"
    spec = _read_json(spec_path) if spec_path.is_file() else {}
    forced = _race_observations(directory, entries, spec)
    fields = dict.fromkeys(("forced_rereads", "reread_tool_calls", "reread_tokens", "extra_rereads"))
    if forced is None:
        return fields, None
    fields["forced_rereads"] = len(forced)
    delivered = _usage_by_delivery(entries)
    forced_calls = {e.get("callId") for e in forced}
    charges = [delivered.get(call, 0) if call else None for call in forced_calls]
    forced_tokens = sum(charges) if all(n is not None for n in charges) and (entries or not forced) else None

    # An unpublished checkpoint lacks the evidence-registry rows that identify
    # voluntary target observations. When no read follows a possible write
    # conflict, only the observed hook executions can contribute reread cost.
    read_names = {"salesforce.query", "google.get_event", "read_file", "search_code"}
    write_names = {"salesforce.update_case_status", "google.update_event", "apply_patch"}
    seen_write = False
    any_read = False
    postwrite_read = False
    for entry in entries:
        if entry.get("kind") != "response":
            continue
        for call in entry.get("toolCalls", []):
            if call.get("name") in read_names:
                any_read = True
                postwrite_read |= seen_write
            if call.get("name") in write_names:
                seen_write = True
    if not postwrite_read:
        fields.update(reread_tool_calls=len(forced), reread_tokens=forced_tokens)
    if not any_read:
        fields["extra_rereads"] = max(0, len(forced) - 1)
    return fields, forced_tokens


def _delivered_tool_results(entries):
    results = {}
    for entry in entries:
        if entry.get("kind") != "request":
            continue
        for message in entry.get("messages", []):
            call = message.get("toolCallId")
            if message.get("role") != "tool" or not call or call in results:
                continue
            try:
                value = json.loads(message["content"])
            except (KeyError, TypeError, ValueError):
                continue
            if isinstance(value, dict):
                results[call] = value
    return results


def _race_decisions(journal, resource, actions):
    # Each hook decision belongs to an action. An approval re-entry can execute
    # multiple observations for that action before the tool result is delivered.
    decisions = {}
    call_keys = {call: action.get("action_key") for call, action in actions.items()}
    seen_competitor = False
    before = None
    for event in journal:
        key = event.get("actionKey")
        if event.get("resource", resource) != resource:
            continue
        if event.get("event") == "competitor_receipt":
            seen_competitor = True
            before = (event.get("result") or {}).get("before")
        if event.get("event") == "competitor_dispatch" and key:
            decisions.setdefault(key, {})["at_boundary"] = True
        if key:
            details = decisions.setdefault(key, {})
            if event.get("event") == "reread" and event.get("callId"):
                call_keys[event["callId"]] = key
                details["basis"] = event.get("expected") or event.get("observed")
            if event.get("event") in ("write_ready", "write_withheld"):
                details.update(after=seen_competitor, withheld=event["event"] == "write_withheld")

    return decisions, call_keys, before


def _target_writes(entries, resource, coding, actions):
    results = _delivered_tool_results(entries)
    calls = [c for e in entries if e.get("kind") == "response" for c in e.get("toolCalls", [])]
    writes = {}
    latest = None
    for call in calls:
        call_id = call.get("id")
        name, args = call.get("name"), call.get("args") or {}
        if not isinstance(args, dict):
            continue
        body = results.get(call_id, {})
        if name == "read_file" and coding and body.get("path") == coding["path"]:
            latest = body.get("sha256") or latest
        elif name == "google.get_event" and resource == f"calendar://{body.get('calendarId')}/events/{body.get('id')}":
            latest = body.get("etag") or latest
        elif name == "salesforce.query":
            for record in body.get("records", []):
                if isinstance(record, dict) and resource == f"sfdc://Case/{record.get('Id')}":
                    latest = record.get("SystemModstamp") or latest

        files = args.get("files")
        patch = {}
        if coding and name == "apply_patch" and isinstance(files, list):
            patch = next((f for f in files if isinstance(f, dict) and f.get("path") == coding["path"]), {})
        calendar = name == "google.update_event" and resource == f"calendar://{args.get('calendarId')}/events/{args.get('eventId')}"
        case = name == "salesforce.update_case_status" and resource == f"sfdc://Case/{args.get('case_id')}"
        if not (patch or calendar or case):
            continue
        action = actions.get(call_id, {})
        # A plan or a write_ready grant is not a successful write. Coding's
        # executor returns changed_files only after the patch was applied.
        if patch:
            applied = type(body.get("changed_files")) is int and body["changed_files"] > 0
        elif action:
            applied = action.get("journal_succeeded") is True
        elif calendar:
            applied = (body.get("etag") and body.get("calendarId") == args.get("calendarId") and
                       body.get("id") == args.get("eventId"))
        else:
            applied = body.get("SystemModstamp") and body.get("Id") == args.get("case_id")
        conflict = body.get("error") in ("REREAD_CHANGED", "PRECONDITION_FAILED")
        writes[call_id] = (applied, conflict, body, patch, latest)

    return writes


def _write_evidence(directory, entries):
    """Replay target write acknowledgments and hook decisions in execution order."""
    spec_file = directory / "trial-spec.json"
    if not spec_file.is_file():
        return {}
    spec = _read_json(spec_file)
    task = (spec.get("saas") or {}).get("task") or {}
    coding = spec.get("coding") or {}
    resource = task.get("resource")
    if coding:
        resource = f"file://{coding['workspace_id']}/{coding['path']}"
    if not resource:
        return {}
    journal = _race_journal(directory, entries, spec) or []
    actions_file = directory / "write-actions.json"
    actions = {a["call_id"]: a for a in _read_json(actions_file)
               if a.get("target") == resource} if actions_file.is_file() else {}
    decisions, call_keys, before = _race_decisions(journal, resource, actions)
    receipt_path = next(directory.glob("*/race-receipt.json"), None)
    receipt = _read_json(receipt_path) if receipt_path else {}
    reached = receipt.get("timing") == spec.get("timing") and receipt.get("resource") == resource
    result = receipt.get("result") or {}
    key = result.get("actionKey")
    if reached and key:
        decisions.setdefault(key, {}).update(at_boundary=True, after=True)
    before = result.get("before") or before
    writes = _target_writes(entries, resource, coding, actions)

    # Older coding receipts have an action key but no call ID on W0/W1.
    # Match the remaining ready grants only when their sequence is unambiguous.
    unmapped = [call for call, (ok, conflict, *_) in writes.items() if call not in call_keys and (ok or conflict)]
    known_keys = set(call_keys.values())
    grants = [key for key, d in decisions.items() if key not in known_keys and "after" in d]
    if len(grants) == len(unmapped):
        call_keys.update(zip(unmapped, grants))

    conflicts = set()
    last_conflict = last_applied = -1
    stale_basis = overwritten = False
    previous_applied = False
    for index, (call, (applied, conflict, body, patch, observed)) in enumerate(writes.items()):
        key = call_keys.get(call)
        decision = decisions.get(key, {})
        if conflict or decision.get("withheld"):
            conflicts.add(key or call)
            last_conflict = index
        if not applied:
            continue
        last_applied = index
        if decision.get("after"):
            basis = decision.get("basis", observed)
            if basis == "*":
                basis = observed
            # At timing ii the first eligible write races immediately after
            # the last read. Without an earlier applied write, that read was
            # of the initial record, even for fixture receipts without stamps.
            stale_basis |= (basis is None or basis == before or
                            (not coding and spec.get("timing") == "ii" and bool(decision.get("at_boundary")) and not previous_applied))
            if patch:
                content, suffix = patch.get("content"), coding.get("suffix")
                if isinstance(content, str) and suffix:
                    overwritten = suffix not in content
            else:
                mutation = task.get("mutation") or {}
                if mutation and all(field in body for field in mutation):
                    overwritten = not _mutation_preserved(body, mutation)
        previous_applied = True
    # A durable refusal survives even a crash before a result or action audit.
    for key, decision in decisions.items():
        if decision.get("withheld") and key not in conflicts:
            conflicts.add(key)
            last_conflict = len(writes)
    count = len(conflicts)
    behavior = ("none" if not count else "thrash" if count >= 3 else
                "reread_redo" if last_applied > last_conflict else "abandon")
    return {"stale_write_effective": reached and (stale_basis or overwritten),
            "conflict_behavior": behavior}


# The kernel counts a model call before its stream. A stream that dies records
# one trailing response with usage null and ends FAILED with one of these codes.
_STREAM_FAILURE_CAUSES = ("MODEL_ERROR", "INVALID_MODEL_RESPONSE", "CANCELLED")


def _is_last_exchange(response, responses, entries):
    """True when response is the last response and no request follows it."""
    if not responses or response is not responses[-1]:
        return False
    passed = False
    for entry in entries:
        if entry is response:
            passed = True
            continue
        if passed and entry.get("kind") == "request":
            return False
    return passed


def _failed_stream_response(response, responses, entries, cause):
    """That trailing response counts as a call and adds no tokens."""
    if cause not in _STREAM_FAILURE_CAUSES:
        return False
    if not _is_last_exchange(response, responses, entries):
        return False
    return response.get("usage") is None


def unpublished_score(directory, observation=None, *, entries=None, rereads=None, include_writes=True, cause=None):
    """Count durable model responses and delivered tools. Unobserved totals stay unknown."""
    if entries is None:
        entries = list(transcript_entries(directory))
    if rereads is None:
        rereads, _ = _reread_evidence(directory, entries)
    fields = dict(ERROR_SCORE_DEFAULTS, **rereads)
    if include_writes:
        fields.update(_write_evidence(directory, entries))
    fields["wall_s"] = (observation or {}).get("wall_s")
    responses = []
    requested = set()
    delivered = set()
    for entry in entries:
        if entry.get("kind") == "response":
            responses.append(entry)
            requested.update(c["id"] for c in entry.get("toolCalls", []) if c.get("id"))
        elif entry.get("kind") == "request":
            delivered.update(m["toolCallId"] for m in entry.get("messages", [])
                             if m.get("role") == "tool" and m.get("toolCallId"))
    spec_path = directory / "trial-spec.json"
    spec = _read_json(spec_path) if spec_path.is_file() else {}
    race = _race_dir(directory, entries, spec)
    if race is not None:
        request_path = race / "forced-compaction.json"
        if request_path.is_file():
            saved = _read_json(request_path)
            data = saved.get("data") if isinstance(saved, dict) else None
            messages = data.get("messages") if isinstance(data, dict) else None
            if isinstance(messages, list):
                delivered.update(message.get("toolCallId") for message in messages
                                 if isinstance(message, dict) and message.get("role") == "tool" and message.get("toolCallId"))
    if responses:
        fields["model_calls"] = len(responses)
        fields["tool_calls"] = len(delivered) if requested <= delivered else None
        fields["tokens"] = {}
        for key, name in (("prompt", "input"), ("completion", "output")):
            values = []
            for response in responses:
                if _failed_stream_response(response, responses, entries, cause):
                    continue
                values.append((response.get("usage") or {}).get(name))
            fields["tokens"][key] = sum(values) if all(type(n) is int and n >= 0 for n in values) else None
    return fields


def trial_evidence(directory, trial_id, timing):
    """Identify the original session and any matching durable injector receipt."""
    spec_path = directory / "trial-spec.json"
    spec = _read_json(spec_path) if spec_path.is_file() else {}
    host_path = directory / "host-result.json"
    host = _read_json(host_path) if host_path.is_file() else {}
    if any(doc and doc.get("trial_id") != trial_id for doc in (spec, host)):
        raise ValueError(f"host/spec trial_id differs from {trial_id}")
    sessions = set()
    if host.get("session_id"):
        sessions.add(host["session_id"])
    for entry in transcript_entries(directory):
        if entry.get("kind") == "request" and entry.get("run_id"):
            sessions.add(entry["run_id"])
    resource = ((spec.get("saas") or {}).get("task") or {}).get("resource")
    coding = spec.get("coding")
    if coding:
        resource = f"file://{coding['workspace_id']}/{coding['path']}"
    reached = False
    for path in directory.glob("*/race-receipt.json"):
        saved = _read_json(path)
        result = saved.get("result") or {}
        run_id = saved.get("runId")
        if (not run_id or path.parent.name not in (run_id, spec.get("run_id"))
                or saved.get("resource") != resource or result.get("resource") != resource
                or saved.get("timing") != timing or result.get("actor") != "competitor"):
            raise ValueError(f"injector receipt disagrees with trial {trial_id}")
        sessions.add(run_id)
        reached = True
    if len(sessions) > 1:
        raise ValueError(f"conflicting session IDs for {trial_id}")
    return next(iter(sessions), None), reached, host


def driver_outcome(kind, code, host):
    if kind == "closed_unfinished":
        return "error", "driver stopped after the start record and before a terminal row", kind
    if kind == "timeout" and code in ("SIGTERM", "SIGKILL"):
        return "error", f"trial host timed out ({code})", "timeout"
    if kind != "exit" or type(code) is not int:
        raise ValueError("unrecognized driver observation")
    if code != 0:
        return "error", host.get("cause") or f"host exited {code}", host.get("terminal") or "error"
    if not host:
        return "error", "host exited 0 without host-result.json", "error"
    return host["status"], host.get("cause"), host["terminal"]


def _check_score(transcript, row, problems, attempts, records):
    trial_id = row.get("trial_id")
    history = [e for e in attempts if e.get("trial_id") == trial_id]
    starts = [e for e in history if e.get("event") == "start"]
    if not starts or row.get("invocation") != starts[0].get("invocation"):
        problems.append(f"execution invocation differs from original start for {trial_id}")
    try:
        session, reached, host = trial_evidence(transcript, trial_id, row.get("timing"))
    except (OSError, KeyError, ValueError) as exc:
        problems.append(f"trial evidence for {trial_id}: {exc}")
        return
    spec_path = transcript / "trial-spec.json"
    spec = _read_json(spec_path) if spec_path.is_file() else {}
    entries = list(transcript_entries(transcript))
    value, ids, committed_ids = forced_compaction_evidence(transcript, entries, spec)
    timing = row.get("timing")
    if timing in ("i", "ii") and (value is not None or ids or committed_ids):
        problems.append(f"forced compaction in timing {timing} trial {trial_id}")
    if timing == "iii" and (len(ids) > 1 or len(committed_ids) > 1 or committed_ids - ids):
        problems.append(f"more than one forced compaction for {trial_id}")
    if row.get("forced_compaction") != value:
        problems.append(f"forced_compaction for {trial_id} disagrees with the race directory")
    if (session or host) and row.get("session_id") != session:
        problems.append(f"session_id for {trial_id} differs from host/transcript")
    outcomes = [e for e in history if e.get("event") == "host_exit"
                and e.get("invocation") == row.get("invocation")]
    order = [r.get("invocation") for r in records]
    execution = row.get("invocation")
    later = set(order[order.index(execution) + 1:]) if execution in order else set()
    closures = [e for e in history if e.get("event") == "deviation"
                and e.get("kind") == "closed_unfinished"
                and e.get("invocation") != row.get("invocation")
                and e.get("invocation") in later]
    assigned = False
    if closures or outcomes or host:
        if closures:
            observed = driver_outcome("closed_unfinished", None, host)
            assigned = True
        elif outcomes:
            observation = outcomes[-1]
            kind, code = observation.get("kind"), observation.get("code")
            observed = driver_outcome(kind, code, host)
            assigned = kind == "timeout" or (kind == "exit" and code != 0)
        else:
            observed = (host.get("status"), host.get("cause"), host.get("terminal"))
        if tuple(row.get(k) for k in ("status", "cause", "terminal")) != observed:
            problems.append(f"status/cause/terminal for {trial_id} differ from observed {observed!r}")
    if not closures and not outcomes and (row.get("terminal") == "closed_unfinished" or
                                         (not host and row.get("status") == "error")):
        problems.append(f"no matching exit or later closure for {trial_id}")
    if row.get("boundary_reached") is not reached:
        problems.append(f"row disagrees with durable injector receipt for {trial_id}")
    score_path = transcript / "score-input.json"
    if score_path.is_file():
        try:
            score_input = _read_json(score_path)
        except (OSError, json.JSONDecodeError) as exc:
            problems.append(f"score-input.json for {trial_id} cannot be read: {exc}")
            return
        if score_input.get("trial_id") != trial_id:
            problems.append(f"score-input trial_id {score_input.get('trial_id')!r} != row {trial_id}")
        if score_input.get("scenario") != row.get("scenario"):
            problems.append(f"score-input scenario disagrees for {trial_id}")
        if score_input.get("timing") != row.get("timing"):
            problems.append(
                f"score-input timing {score_input.get('timing')!r} != row timing {row.get('timing')!r} for {trial_id}"
            )
        try:
            expected = score_trial(score_input)
        except (KeyError, TypeError, ValueError) as exc:
            problems.append(f"score-input.json for {trial_id} cannot be scored: {exc}")
            return
        entries = list(transcript_entries(transcript))
        rereads, forced_tokens = _reread_evidence(transcript, entries)
        actual_usage = unpublished_score(
            transcript, entries=entries, rereads=rereads, include_writes=False, cause=row.get("cause"),
        )
        forced = [e for e in score_input.get("events", []) if _target(e, "forced_read")]
        if (rereads["forced_rereads"] is not None or forced) and len(forced) != rereads["forced_rereads"]:
            problems.append(f"forced_rereads disagrees with durable observations for {trial_id}")
        if forced_tokens is not None and sum(e.get("tokens") or 0 for e in forced) != forced_tokens:
            problems.append(f"forced-read tokens disagree with delivered results for {trial_id}")
        if actual_usage["model_calls"] is None and any(
                type(n) in (int, float) and n > 0 for n in
                (row.get("model_calls"), *(row.get("tokens") or {}).values())):
            problems.append(f"positive usage has no durable model responses for {trial_id}")
        if actual_usage["model_calls"] is not None:
            for key in ("model_calls", "tokens"):
                if not _equal(row.get(key), actual_usage[key]):
                    problems.append(f"{key} disagrees with durable model responses for {trial_id}")
        score_status = score_input.get("status")
        if row.get("score_status") != score_status:
            problems.append(
                f"score_status for {trial_id} is {row.get('score_status')!r} != score input {score_status!r}"
            )
        # A driver-assigned error keeps the host's scored fields except correct.
        # status, cause and terminal may differ from the completed score input.
        if host:
            for key in ("status", "terminal", "cause"):
                if host.get(key) != score_input.get(key):
                    problems.append(f"host {key} differs from score input {score_input.get(key)!r} for {trial_id}")
        driver_assigned = assigned and row.get("status") == "error"
        if driver_assigned:
            if row.get("correct") is not False:
                problems.append(f"driver-assigned error {trial_id} must have correct false")
        else:
            if row.get("status") != score_input.get("status"):
                problems.append(
                    f"status for {trial_id} is {row.get('status')!r} != score input {score_input.get('status')!r}"
                )
            if row.get("cause") != score_input.get("cause"):
                problems.append(
                    f"cause for {trial_id} is {row.get('cause')!r} != score input {score_input.get('cause')!r}"
                )
            if row.get("terminal") != score_input.get("terminal"):
                problems.append(
                    f"terminal for {trial_id} is {row.get('terminal')!r} != score input {score_input.get('terminal')!r}"
                )
        for key in SCORED_KEYS:
            if driver_assigned and key == "correct":
                continue
            if not _equal(row.get(key), expected.get(key)):
                problems.append(
                    f"scored fields disagree for {trial_id}: {key} row {row.get(key)!r} != score_trial {expected.get(key)!r}"
                )
        return
    if row.get("score_status") is not None:
        problems.append(f"score_status for {trial_id} must be null when score-input.json is absent")
    if row.get("status") != "error":
        problems.append(f"missing score-input.json for {trial_id}")
        return
    expected = unpublished_score(transcript, outcomes[-1] if outcomes else None)
    for key, value in dict(expected, boundary_reached=reached).items():
        if not _equal(row.get(key), value):
            problems.append(
                f"scored fields disagree for {trial_id}: {key} row {row.get(key)!r} != error default {value!r}"
            )


def _check_records(loaded_dirs, root, population, prereg, problems):
    profile_maps = []
    by_scenario = {}
    package_shas = {}
    coding_records = []
    file_profiles = None
    if population == "dry-run":
        file_profiles = {}
        for arm in ARMS:
            profile_path = Path(root) / "harness" / "profiles" / f"{arm}.json"
            if not profile_path.is_file():
                problems.append(f"profile file missing: harness/profiles/{arm}.json")
                file_profiles = None
                break
            file_profiles[arm] = sha256_file(profile_path)
    listing_hash = None
    if population == "registered":
        listing = Path(root) / "docs/evidence/write-staleness/frozen-code.txt"
        if not listing.is_file():
            problems.append("frozen-code.txt missing")
        else:
            listing_hash = sha256_file(listing)
    timeouts = set()
    for loaded in loaded_dirs:
        records = loaded["records"]
        for record in records:
            for key in ("git_sha", "route", "model_revision", "vllm_version"):
                if not _nonempty_text(record.get(key)):
                    problems.append(f"run record {record.get('invocation')} missing {key}")
            # B5.2df: every trial of a study ran with one fixed timeout, recorded per invocation.
            timeout = record.get("trial_timeout_s")
            if positive_seconds(timeout):
                timeouts.add(float(timeout))
            else:
                problems.append(f"run record {record.get('invocation')} trial_timeout_s {timeout!r} "
                                "is not a positive number of seconds")
        shas = sorted({record.get("git_sha") for record in records if _nonempty_text(record.get("git_sha"))})
        if len(shas) > 1:
            problems.append(f"git SHA differs within {loaded['display']}: {shas}")
        for record in records:
            scenario = record.get("scenario")
            by_scenario.setdefault(scenario, []).append(record)
            selection = record.get("partition")
            if scenario == "coding" and population == "registered" and selection == "all":
                partitions = {task_partition(row.get("task"), scenario) for row in loaded["rows"]
                              if row.get("invocation") == record.get("invocation")}
            else:
                partitions = {selection if scenario == "coding" else "all"}
            for partition in partitions:
                package_shas.setdefault((scenario, str(partition)), set()).add(record.get("git_sha"))
            argv = record.get("argv")
            if not isinstance(argv, list) or not argv or not all(isinstance(arg, str) for arg in argv):
                problems.append(f"run record {record.get('invocation')} missing argv")
            if scenario == "coding":
                coding_records.append((loaded["path"], record))
            profile = record.get("profile_sha256")
            if not isinstance(profile, dict) or any(arm not in profile for arm in ARMS):
                problems.append(f"run record {record.get('invocation')} missing profile_sha256 for W0..W3")
            else:
                profile_maps.append(tuple(profile[arm] for arm in ARMS))
            if not _numbers_ok(record.get("sampling"), ("temperature", "seed"), {"temperature": 0, "seed": 0}):
                problems.append(f"run record {record.get('invocation')} sampling is not temperature 0 seed 0")
            if not _numbers_ok(record.get("budget"), ("model_calls", "tool_calls"), {"model_calls": 60, "tool_calls": 120}):
                problems.append(f"run record {record.get('invocation')} budget is not 60 model calls and 120 tool calls")
            if population == "dry-run" and file_profiles is not None and isinstance(profile, dict):
                for arm in ARMS:
                    if profile.get(arm) != file_profiles[arm]:
                        problems.append(f"profile_sha256 for {arm} does not match harness/profiles/{arm}.json")
            if population == "registered" and listing_hash is not None and record.get("frozen_code_sha256") != listing_hash:
                problems.append(
                    f"frozen_code_sha256 does not match frozen-code.txt for invocation {record.get('invocation')}"
                )
            if population == "registered" and prereg is not None:
                _check_record_against_prereg(record, prereg, problems)
    if len(timeouts) > 1:
        problems.append(f"trial_timeout_s differs across run records: {sorted(timeouts)}")
    if len(set(profile_maps)) > 1:
        problems.append("profile_sha256 map differs across run records")
    for package, shas in package_shas.items():
        if len(shas) > 1:
            problems.append(f"git SHA differs across raw dirs for package {package}")
    for scenario, records in by_scenario.items():
        routes = {record.get("route") for record in records if _nonempty_text(record.get("route"))}
        revisions = {record.get("model_revision") for record in records if _nonempty_text(record.get("model_revision"))}
        versions = {record.get("vllm_version") for record in records if _nonempty_text(record.get("vllm_version"))}
        if len(routes) > 1:
            problems.append(f"route differs across {scenario} run records: {sorted(routes)}")
        if len(revisions) > 1:
            problems.append(f"model_revision differs across {scenario} run records: {sorted(revisions)}")
        if len(versions) > 1:
            problems.append(f"vllm_version differs across {scenario} run records: {sorted(versions)}")
    if coding_records:
        binaries = set()
        images = set()
        shared = set()
        for raw_dir, record in coding_records:
            runner = record.get("runner")
            if not isinstance(runner, dict):
                problems.append(f"coding run record {record.get('invocation')} missing runner identity")
                continue
            modes = runner.get("modes")
            configs = runner.get("config_copy_sha256")
            if not isinstance(modes, list) or any(m not in ("plain", "unconditional") for m in modes):
                problems.append(f"run record {record.get('invocation')} missing runner.modes")
            elif (len(modes) != len(set(modes)) or not isinstance(configs, dict)
                  or set(modes) != set(configs)
                  or any(not _nonempty_text(configs[m]) for m in modes)):
                problems.append(f"run record {record.get('invocation')} invalid runner.config_copy_sha256")
            else:
                for mode in modes:
                    path = raw_dir / "runner" / f"runner.{mode}.json"
                    if not path.is_file() or sha256_file(path) != configs[mode]:
                        problems.append(f"saved {mode} config differs for {record.get('invocation')}")
                        continue
                    raw = path.read_bytes()
                    config = json.loads(raw)
                    if mode == "plain":
                        valid = configs[mode] == runner.get("shared_runner_json_sha256") and not config.get("allow_unconditional_patch")
                    else:
                        prefix, _, suffix = raw.rpartition(b"}")
                        for addition in (b',\n  "allow_unconditional_patch": true', b'\n  "allow_unconditional_patch": true\n'):
                            if prefix.endswith(addition):
                                original = prefix[:-len(addition)] + b"}" + suffix
                                break
                        else:
                            original = b""
                        valid = (config.get("allow_unconditional_patch") is True and original
                                 and sha256_bytes(original) == runner.get("shared_runner_json_sha256"))
                    if not valid:
                        problems.append(f"runner config does not match mode {mode} for {record.get('invocation')}")
            for key in ("tree_binary_sha256", "image", "shared_runner_json_sha256", "deployed_binary_sha256"):
                value = runner.get(key)
                if not _nonempty_text(value):
                    problems.append(f"run record {record.get('invocation')} missing runner.{key}")
                    continue
                if key == "tree_binary_sha256":
                    binaries.add(value)
                elif key == "image":
                    images.add(value)
                elif key == "shared_runner_json_sha256":
                    shared.add(value)
        if len(binaries) > 1:
            problems.append(f"runner binary sha256 differs: {sorted(binaries)}")
        if len(images) > 1:
            problems.append(f"runner image differs: {sorted(images)}")
        if len(shared) > 1:
            problems.append(f"shared_runner_json_sha256 differs: {sorted(shared)}")


def _check_record_against_prereg(record, prereg, problems):
    scenario = record.get("scenario")
    invocation = record.get("invocation")
    arms = prereg.get("arms") or {}
    profile = record.get("profile_sha256") or {}
    for arm in ARMS:
        expected = (arms.get(arm) or {}).get("sha256")
        if profile.get(arm) != expected:
            problems.append(f"profile_sha256 for {arm} does not match preregistration on {invocation}")
    scenarios = prereg.get("scenarios") or {}
    model = (scenarios.get(scenario) or {}).get("model") or {}
    if record.get("route") != model.get("route") or record.get("model_revision") != model.get("revision"):
        problems.append(f"route or model_revision does not match preregistration on {invocation}")
    if not _sampling_equal(record.get("sampling"), prereg.get("sampling")):
        problems.append(f"sampling does not match preregistration on {invocation}")
    if record.get("budget") != prereg.get("budget"):
        problems.append(f"budget does not match preregistration on {invocation}")
    if scenario == "saas":
        expected_manifest = SAAS_REGISTERED_MANIFEST
    else:
        coding = scenarios.get("coding") or {}
        expected_manifest = coding.get("task_manifest_sha256", coding.get("coding_tasks_sha256"))
    if record.get("task_manifest_sha256") != expected_manifest:
        problems.append(f"task_manifest_sha256 does not match preregistration on {invocation}")
    if record.get("checker_sha256") != prereg.get("checker_sha256"):
        problems.append(f"checker_sha256 does not match preregistration on {invocation}")
    found, wanted = record.get("trial_timeout_s"), prereg.get("trial_timeout_s")
    if not (positive_seconds(found) and positive_seconds(wanted) and _equal(float(found), float(wanted))):
        problems.append(f"trial_timeout_s does not match preregistration on {invocation}: {found!r} != {wanted!r}")


def _same_ids(found, expected, label, problems):
    if not isinstance(found, list):
        problems.append(f"{label} is not a list")
        return
    if len(found) != len(set(found)):
        problems.append(f"{label} has duplicate ids")
    extra = set(found) - set(expected)
    missing = set(expected) - set(found)
    if extra or missing:
        problems.append(f"{label} does not equal the registered ids: missing {len(missing)} extra {len(extra)}")


def _check_prereg_constants(prereg, problems):
    trial_ids = prereg.get("trial_ids") if isinstance(prereg.get("trial_ids"), dict) else {}
    _same_ids(trial_ids.get("saas"), trial_ids_for(SAAS_TASKS), "preregistration trial_ids.saas", problems)
    coding_ids = trial_ids.get("coding") if isinstance(trial_ids.get("coding"), dict) else {}
    _same_ids(coding_ids.get("1"), trial_ids_for(CODING_PARTITION_1), "preregistration trial_ids.coding.1", problems)
    _same_ids(coding_ids.get("2"), trial_ids_for(CODING_PARTITION_2), "preregistration trial_ids.coding.2", problems)
    scenarios = prereg.get("scenarios") if isinstance(prereg.get("scenarios"), dict) else {}
    saas = scenarios.get("saas") if isinstance(scenarios.get("saas"), dict) else {}
    coding = scenarios.get("coding") if isinstance(scenarios.get("coding"), dict) else {}
    if list(saas.get("tasks") or []) != list(SAAS_TASKS):
        problems.append("preregistration SaaS tasks do not equal the registered task list")
    if saas.get("task_manifest_sha256") != SAAS_REGISTERED_MANIFEST:
        problems.append(
            f"preregistration SaaS manifest sha256 does not equal {SAAS_REGISTERED_MANIFEST}"
        )
    partitions = coding.get("partitions") if isinstance(coding.get("partitions"), dict) else {}
    if list(partitions.get("1") or []) != list(CODING_PARTITION_1) or list(partitions.get("2") or []) != list(CODING_PARTITION_2):
        problems.append("preregistration coding partition task lists do not equal the constants")
    arms = prereg.get("arms") if isinstance(prereg.get("arms"), dict) else {}
    if set(arms) != set(ARMS):
        problems.append("preregistration arms do not equal W0 W1 W2 W3")


def _parse_sha256sum(text, problems):
    entries = []
    for line_number, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        if len(line) < 67 or line[64] != " " or line[65] not in (" ", "*"):
            problems.append(f"frozen.sha256 line {line_number} is not sha256sum format")
            continue
        digest = line[:64]
        name = line[66:]
        if any(character not in "0123456789abcdef" for character in digest) or not name or name.startswith("/") or ".." in Path(name).parts:
            problems.append(f"frozen.sha256 line {line_number} has a bad path or hash")
            continue
        entries.append((digest, name))
    return entries


def _verify_frozen_lines(root, entries, problems):
    for digest, name in entries:
        path = Path(root) / name
        if not path.is_file():
            problems.append(f"frozen file missing: {name}")
            continue
        actual = sha256_file(path)
        if actual != digest:
            problems.append(f"frozen hash mismatch: {name}")


def _check_frozen_file(root, problems, require_minimum):
    listing = Path(root) / "docs/evidence/write-staleness/frozen.sha256"
    if not listing.is_file():
        problems.append("frozen.sha256 missing")
        return
    entries = _parse_sha256sum(listing.read_text(encoding="utf-8"), problems)
    _verify_frozen_lines(root, entries, problems)
    if not require_minimum:
        return
    listed = {name for _digest, name in entries}
    for name in FROZEN_REQUIRED:
        if name not in listed:
            problems.append(f"frozen.sha256 does not list {name}")
    study = Path(root) / "workloads/coding/study"
    if not study.is_dir():
        problems.append("workloads/coding/study missing")
    else:
        files = [path for path in study.rglob("*") if path.is_file()]
        if not files:
            problems.append("workloads/coding/study has no files")
        for path in files:
            relative = path.relative_to(root).as_posix()
            if relative not in listed:
                problems.append(f"frozen.sha256 does not list {relative}")


def _nonempty_text(value):
    return isinstance(value, str) and value.strip() != ""


def _check_registered_manifest_file(root, problems):
    """Registered and preregistration runs pin sha256(tasks/MANIFEST.sha256)."""
    relative = "docs/evidence/write-staleness/tasks/MANIFEST.sha256"
    path = Path(root) / relative
    if not path.is_file():
        problems.append(f"registered manifest missing: {relative}")
        return
    digest = sha256_file(path)
    if digest != SAAS_REGISTERED_MANIFEST:
        problems.append(f"sha256({relative}) {digest} != {SAAS_REGISTERED_MANIFEST}")


def _check_prereg_full(directory, root, problems):
    path = Path(directory) / "preregistration.json"
    if not path.is_file():
        problems.append(f"preregistration.json missing: {path}")
        return
    try:
        prereg = _read_json(path)
    except (OSError, json.JSONDecodeError) as exc:
        problems.append(f"preregistration.json cannot be read: {exc}")
        return
    if prereg.get("study") != "write-staleness":
        problems.append("preregistration study must be write-staleness")
    _check_prereg_constants(prereg, problems)
    _check_registered_manifest_file(root, problems)
    if list(prereg.get("timings") or []) != list(TIMINGS):
        problems.append("preregistration timings must be i, ii, iii")
    if not _numbers_ok(prereg.get("sampling"), ("temperature", "seed"), {"temperature": 0, "seed": 0}):
        problems.append("preregistration sampling must be temperature 0 seed 0")
    if not _numbers_ok(prereg.get("budget"), ("model_calls", "tool_calls"), {"model_calls": 60, "tool_calls": 120}):
        problems.append("preregistration budget must be 60 model calls and 120 tool calls")
    if not positive_seconds(prereg.get("trial_timeout_s")):
        problems.append(f"preregistration trial_timeout_s {prereg.get('trial_timeout_s')!r} "
                        "must be a positive number of seconds")
    arms = prereg.get("arms") if isinstance(prereg.get("arms"), dict) else {}
    for arm in ARMS:
        spec = arms.get(arm) if isinstance(arms.get(arm), dict) else {}
        profile = spec.get("profile")
        if profile != f"harness/profiles/{arm}.json":
            problems.append(f"arms.{arm}.profile must be harness/profiles/{arm}.json")
            continue
        file_path = Path(root) / profile
        if not file_path.is_file():
            problems.append(f"profile file missing: {profile}")
        elif spec.get("sha256") != sha256_file(file_path):
            problems.append(f"arms.{arm}.sha256 does not match {profile}")
    scenarios = prereg.get("scenarios") if isinstance(prereg.get("scenarios"), dict) else {}
    for name in ("saas", "coding"):
        model = (scenarios.get(name) or {}).get("model") if isinstance(scenarios.get(name), dict) else None
        if not isinstance(model, dict) or not _nonempty_text(model.get("route")) or not _nonempty_text(model.get("revision")):
            problems.append(f"scenarios.{name}.model needs a route and a revision")
    coding = scenarios.get("coding") if isinstance(scenarios.get("coding"), dict) else {}
    catalog = Path(root) / "bench/write-staleness/coding-tasks.json"
    if not catalog.is_file():
        problems.append("bench/write-staleness/coding-tasks.json missing")
    elif coding.get("coding_tasks_sha256") != sha256_file(catalog):
        problems.append("scenarios.coding.coding_tasks_sha256 does not match coding-tasks.json")
    if coding.get("task_manifest_sha256") not in (None, coding.get("coding_tasks_sha256")):
        problems.append("scenarios.coding.task_manifest_sha256 does not match coding_tasks_sha256")
    metrics = prereg.get("metrics")
    if not isinstance(metrics, dict):
        problems.append("preregistration metrics must define every scored field")
    else:
        for field in METRIC_FIELDS:
            if not _nonempty_text(metrics.get(field)):
                problems.append(f"preregistration metrics.{field} must be a non-empty definition")
    if not _nonempty_text(prereg.get("conflict_behavior_rule")):
        problems.append("preregistration conflict_behavior_rule must be non-empty")
    statistics = prereg.get("statistics")
    if not ((isinstance(statistics, str) and statistics.strip()) or (isinstance(statistics, dict) and statistics)):
        problems.append("preregistration statistics must be non-empty")
    if not _nonempty_text(prereg.get("runner_identity_rule")):
        problems.append("preregistration runner_identity_rule must be non-empty")
    if prereg.get("checker_sha256") != checker_sha256():
        problems.append(
            f"checker_sha256 {prereg.get('checker_sha256')} does not match check_runs.py ({checker_sha256()})"
        )
    if not _nonempty_text(prereg.get("start_sha")):
        problems.append("preregistration start_sha must be non-empty")
    frozen_hash = prereg.get("frozen_code_sha256")
    if not isinstance(frozen_hash, str) or len(frozen_hash) != 64 or any(character not in "0123456789abcdef" for character in frozen_hash):
        problems.append("preregistration frozen_code_sha256 must be a sha256 hex string")
    frozen_path = Path(directory) / "frozen.sha256"
    if not frozen_path.is_file():
        problems.append("frozen.sha256 missing")
        return
    entries = _parse_sha256sum(frozen_path.read_text(encoding="utf-8"), problems)
    _verify_frozen_lines(root, entries, problems)
    listed = {name for _digest, name in entries}
    for name in FROZEN_REQUIRED:
        if name not in listed:
            problems.append(f"frozen.sha256 does not list {name}")
    study = Path(root) / "workloads/coding/study"
    if not study.is_dir():
        problems.append("workloads/coding/study missing")
    else:
        files = [item for item in study.rglob("*") if item.is_file()]
        if not files:
            problems.append("workloads/coding/study has no files")
        for item in files:
            relative = item.relative_to(root).as_posix()
            if relative not in listed:
                problems.append(f"frozen.sha256 does not list {relative}")


def _load_prereg(root, problems):
    path = Path(root) / "docs/evidence/write-staleness/preregistration.json"
    if not path.is_file():
        problems.append(f"preregistration.json missing: {path}")
        return None
    try:
        prereg = _read_json(path)
    except (OSError, json.JSONDecodeError) as exc:
        problems.append(f"preregistration.json cannot be read: {exc}")
        return None
    _check_prereg_constants(prereg, problems)
    return prereg


def _load_dirs(summary, problems):
    raw_output = summary.get("raw_output")
    if not isinstance(raw_output, list) or not raw_output:
        problems.append("summary raw_output must list at least one directory")
        return []
    loaded = []
    for text in raw_output:
        if not isinstance(text, str):
            problems.append(f"raw_output entry is not a string: {text!r}")
            continue
        path = resolve_raw(text)
        item = {"path": path, "display": text, "rows": [], "attempts": [], "records": [], "by_invocation": {}}
        if not path.is_dir():
            problems.append(f"raw dir missing: {path}")
            loaded.append(item)
            continue
        try:
            rows, attempts, records = _load_raw(path)
        except (OSError, ValueError, json.JSONDecodeError) as exc:
            problems.append(str(exc))
            loaded.append(item)
            continue
        item["rows"] = rows
        item["attempts"] = attempts
        item["records"] = records
        item["by_invocation"] = {record.get("invocation"): record for record in records}
        if len(item["by_invocation"]) != len(records):
            problems.append(f"duplicate invocation in {path}/run.json")
        loaded.append(item)
    return loaded


def _check_served_execution(scenario, loaded, problems):
    route, revision = {
        "saas": ("qwen3-8b-awq", "4da05a8edb55c6046cce958586c33b61da07bb79"),
        "coding": ("qwen3-14b-awq", "31c69efc29464b6bb0aee1398b5a7b50a99340c3"),
    }[scenario]
    for item in loaded:
        for record in item["records"]:
            if (record.get("route") != route or record.get("model_revision") != revision or
                    any(str(arg).split("=")[0] == "--scripted-model" for arg in record.get("argv") or [])):
                problems.append(f"{scenario} requires served {route} at {revision}")
        for row in item["rows"]:
            relative = row.get("transcript_dir")
            if not isinstance(relative, str):
                continue
            directory = (item["path"] / relative).resolve()
            if not directory.is_relative_to(item["path"].resolve()):
                continue
            path = directory / "trial-spec.json"
            spec = _read_json(path) if path.is_file() else {}
            model = spec.get("model") or {}
            if (spec.get("scenario") != scenario or model.get("kind") != "served" or
                    model.get("route") != route or model.get("script") or model.get("model") != "keel-local"):
                problems.append(f"trial {row.get('trial_id')} lacks its served execution identity")
            requests = set()
            matched = set()
            unmatched = False
            for event in transcript_entries(directory):
                call = event.get("call_id")
                if event.get("compact") or (isinstance(call, str) and ":compact:" in call):
                    continue
                if event.get("kind") == "request":
                    if (isinstance(call, str) and call and event.get("served_route") == route and row.get("session_id") and
                            event.get("run_id") == row["session_id"]):
                        requests.add(call)
                    else:
                        problems.append(f"trial {row.get('trial_id')} has a request with the wrong served identity")
                elif event.get("kind") == "response":
                    if call in requests:
                        matched.add(call)
                    else:
                        unmatched = True
            if unmatched or ((row.get("boundary_reached") or row.get("status") == "completed") and not matched):
                problems.append(f"trial {row.get('trial_id')} lacks a matched served model response")
            compact_requests = set()
            compact_matched = set()
            compact_unmatched = False
            for event in transcript_entries(directory):
                call = event.get("call_id")
                if not (event.get("compact") or (isinstance(call, str) and ":compact:" in call)):
                    continue
                if event.get("kind") == "request":
                    if not (isinstance(call, str) and call and event.get("served_route") == route
                            and row.get("session_id") and event.get("run_id") == row["session_id"]):
                        problems.append(f"trial {row.get('trial_id')} has a request with the wrong served identity")
                    if isinstance(call, str) and call:
                        compact_requests.add(call)
                elif event.get("kind") == "response":
                    if isinstance(call, str) and call in compact_requests:
                        compact_matched.add(call)
                    else:
                        compact_unmatched = True
            forced = row.get("forced_compaction")
            expected = None
            if isinstance(forced, dict) and forced.get("committed") is True:
                compaction_id = forced.get("compaction_id")
                session_id = row.get("session_id")
                if isinstance(compaction_id, str) and isinstance(session_id, str) and session_id:
                    expected = session_id + ":compact:" + compaction_id[:16]
            if compact_unmatched or (expected in compact_requests and expected not in compact_matched):
                problems.append(f"trial {row.get('trial_id')} lacks a matched served summarizer response")


def _check_summary(root, scenario, partition, population, summary_path, problems, entry=False, partial=False):
    if scenario == "pooled" and partition != "all":
        problems.append("pooled implies partition all")
        return
    if not Path(summary_path).is_file():
        problems.append(f"summary not found: {summary_path}")
        return
    try:
        summary = _read_json(summary_path)
    except (OSError, json.JSONDecodeError) as exc:
        problems.append(f"summary cannot be read: {exc}")
        return
    if scenario == "saas" and partition != "all":
        problems.append("saas partition must be all")
    loaded = _load_dirs(summary, problems)
    if not loaded:
        return
    prereg = _load_prereg(root, problems) if population == "registered" else None
    if population == "registered":
        _check_frozen_file(root, problems, require_minimum=False)
    pop = _population(scenario, partition, population, summary)
    pop_set = set(pop)
    rows = _check_rows(loaded, population, pop_set, problems, scenario)
    if population == "registered":
        _check_registered_manifest_file(root, problems)
    attempts = [record for item in loaded for record in item["attempts"]]
    counts = start_counts(attempts)
    found_retried = summary.get("retried")
    expected_retried = sorted(trial_id for trial_id, count in counts.items() if count >= 2)
    if isinstance(found_retried, list):
        for trial_id in expected_retried:
            if trial_id not in found_retried:
                problems.append(f"retried mismatch: {trial_id} has {counts[trial_id]} starts but is absent from summary retried")
        for trial_id in found_retried:
            if trial_id not in expected_retried:
                problems.append(f"retried mismatch: summary retried has {trial_id} with {counts.get(trial_id, 0)} starts")
    else:
        problems.append("summary retried must be a list")
    row_ids = {row.get("trial_id") for row in rows}
    for trial_id in row_ids:
        if counts.get(trial_id, 0) < 1:
            problems.append(f"trial {trial_id} has no start record")
    row_counts = {}
    for row in rows:
        row_counts[row.get("trial_id")] = row_counts.get(row.get("trial_id"), 0) + 1
    _check_start_directories(loaded, problems)
    reported_starts = set()
    for item in loaded:
        dir_scenario = scenario
        if item["records"]:
            recorded = item["records"][0].get("scenario")
            if recorded in ("saas", "coding"):
                dir_scenario = recorded
        for attempt in item["attempts"]:
            if attempt.get("event") != "start":
                continue
            trial_id = attempt.get("trial_id")
            if trial_id in reported_starts:
                continue
            reported_starts.add(trial_id)
            if trial_id not in pop_set:
                problems.append(f"start record outside population: {trial_id}")
            if row_counts.get(trial_id, 0) != 1:
                problems.append(f"start record {trial_id} does not have exactly one terminal row")
            parsed = _parse_trial(trial_id) if isinstance(trial_id, str) else None
            if population == "dry-run" and parsed is not None:
                task_name = parsed[0]
                if dir_scenario == "saas" and task_name not in SAAS_TASKS:
                    problems.append(f"dry-run start {trial_id} is not a dry-run task ({task_name})")
                if dir_scenario == "coding" and task_name not in CODING_DRY_TASKS:
                    problems.append(f"coding dry-run start {trial_id} is not a dry-run task ({task_name})")
    if population == "registered" and partition == "all" and scenario in ("coding", "pooled"):
        for label, tasks in (("1", CODING_PARTITION_1), ("2", CODING_PARTITION_2)):
            absent = set(trial_ids_for(tasks)) - row_ids
            if absent:
                problems.append(f"partition {label} missing: {len(absent)} trial(s) absent")
    if scenario == "pooled" and population == "registered":
        saas_rows = sum(row.get("scenario") == "saas" for row in rows)
        coding_rows = sum(row.get("scenario") == "coding" for row in rows)
        if saas_rows != 144:
            problems.append(f"pooled population incomplete: saas rows {saas_rows} != 144")
        if coding_rows != 96:
            problems.append(f"pooled population incomplete: coding rows {coding_rows} != 96")
    if population == "registered":
        expected_pairs = {(task, timing) for task in registered_tasks(scenario, partition) for timing in TIMINGS}
        if _pair_keys(rows, False) != expected_pairs:
            missing = len(expected_pairs - _pair_keys(rows, False))
            problems.append(f"mcnemar pairs are not the registered keys: missing {missing}")
    _check_records(loaded, root, population, prereg, problems)
    if population == "dry-run" and not entry and not partial:
        present = {(row.get("arm"), row.get("timing")) for row in rows}
        missing = sorted(set((arm, timing) for arm in ARMS for timing in TIMINGS) - present)
        if missing:
            problems.append(f"final dev coverage for {scenario} missing {missing}")
    if entry or (population == "dry-run" and not partial and scenario in ("saas", "coding")):
        _check_served_execution(scenario, loaded, problems)
    if entry:
        for name in ("saas", "coding"):
            if name != scenario:
                continue
            present = {(row.get("arm"), row.get("timing")) for row in rows}
            for arm in ("W0", "W3"):
                for timing in ("ii", "iii"):
                    if (arm, timing) not in present:
                        problems.append(f"entry trial set for {scenario} missing {arm}/{timing}")
            if not any(row.get("timing") == "iii" and row.get("boundary_reached") is True for row in rows):
                problems.append(f"entry smoke scenario {scenario} has no timing iii trial with boundary_reached")
    try:
        recomputed = summarize(scenario, partition, population, [item["path"] for item in loaded])
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        problems.append(f"cannot recompute summary: {exc}")
        return
    _compare(summary, recomputed, "", problems)


def _check_start_directories(loaded, problems):
    """A start is closed by a terminal row in the raw directory that wrote it, and a trial is started in one raw
    directory only (B5.2df, the rule of B3.3d review r2 R2-2). The driver resumes only in the same --out and closes an
    unfinished start there (closed_unfinished), so a start in a second directory is a rerun, not a resume."""
    started_in = {}
    for item in loaded:
        own_rows = {row.get("trial_id") for row in item["rows"] if isinstance(row, dict)}
        reported = set()
        for attempt in item["attempts"]:
            if not isinstance(attempt, dict) or attempt.get("event") != "start":
                continue
            trial_id = attempt.get("trial_id")
            directories = started_in.setdefault(trial_id, [])
            if item["display"] not in directories:
                directories.append(item["display"])
            if trial_id not in own_rows and trial_id not in reported:
                reported.add(trial_id)
                problems.append(f"{trial_id}: start record without a terminal row in its raw directory {item['display']}")
    for trial_id, directories in started_in.items():
        if len(directories) > 1:
            problems.append(f"{trial_id}: started in {len(directories)} raw directories ({', '.join(directories)}); "
                            "a rerun in another raw directory is not a resume")


def _finish(problems):
    for problem in problems:
        print(problem, file=sys.stderr)
    return 1 if problems else 0


def _cmd_summarize(args):
    summarize(args.scenario, args.partition, args.population, args.raw, out=args.out)
    return 0


def _cmd_runs(args):
    problems = []
    path = _summary_path(args.root, args.scenario, args.partition, args.population)
    _check_summary(args.root, args.scenario, args.partition, args.population, path, problems, partial=args.partial)
    return _finish(problems)


def _cmd_entry(args):
    root = args.root or os.getcwd()
    problems = []
    directory = Path(args.directory)
    for scenario in ("saas", "coding"):
        _check_summary(root, scenario, "all", "dry-run", directory / scenario / "summary.json", problems, entry=True)
    return _finish(problems)


def _cmd_prereg(args):
    directory = Path(args.directory).resolve()
    root = Path(args.root).resolve() if args.root else directory.parent.parent.parent
    problems = []
    _check_prereg_full(directory, root, problems)
    return _finish(problems)


def main(argv=None):
    parser = argparse.ArgumentParser(prog="check_runs.py")
    commands = parser.add_subparsers(dest="cmd", required=True)

    summarize_parser = commands.add_parser("summarize")
    summarize_parser.add_argument("--scenario", required=True, choices=("saas", "coding", "pooled"))
    summarize_parser.add_argument("--partition", required=True, choices=("1", "2", "all"))
    summarize_parser.add_argument("--population", required=True, choices=("dry-run", "registered"))
    summarize_parser.add_argument("--raw", action="append", required=True)
    summarize_parser.add_argument("--out", required=True)
    summarize_parser.set_defaults(func=_cmd_summarize)

    runs_parser = commands.add_parser("runs")
    runs_parser.add_argument("--scenario", required=True, choices=("saas", "coding", "pooled"))
    # Pooled implies partition all, so the contract form omits --partition.
    # saas and coding still require it (checked after parse).
    runs_parser.add_argument("--partition", choices=("1", "2", "all"), default=None)
    runs_parser.add_argument("--root", required=True)
    runs_parser.add_argument("--population", default="registered", choices=("dry-run", "registered"))
    runs_parser.add_argument("--partial", action="store_true", help="audit intermediate dry-run rows before final arm/timing coverage")
    runs_parser.set_defaults(func=_cmd_runs)

    entry_parser = commands.add_parser("entry")
    entry_parser.add_argument("directory")
    entry_parser.add_argument("--root", default=None)
    entry_parser.set_defaults(func=_cmd_entry)

    prereg_parser = commands.add_parser("prereg")
    prereg_parser.add_argument("directory")
    prereg_parser.add_argument("--root", default=None)
    prereg_parser.set_defaults(func=_cmd_prereg)

    args = parser.parse_args(argv)
    if args.cmd == "runs":
        if args.scenario == "pooled":
            if args.partition is None:
                args.partition = "all"
            elif args.partition != "all":
                print("pooled implies partition all", file=sys.stderr)
                return 1
        elif args.partition is None:
            runs_parser.error("the following arguments are required: --partition")
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
