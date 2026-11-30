"""Verify the archived 6 by 5 trial evidence. Run with /usr/bin/python3 -I."""

import argparse
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def load(path):
    with path.open() as stream:
        return json.load(stream)


def score(root):
    m = load(root / "matrix.json")
    trials = m["trials"]
    require(isinstance(trials, list) and len(trials) == 30, "expected 30 trials")
    schedule = m["schedule"]
    require(
        isinstance(schedule, list) and len(schedule) == 30,
        "missing original campaign schedule",
    )
    planned = {
        (entry["point"], entry["trial"]): entry["operation_id"] for entry in schedule
    }
    require(len(planned) == 30, "duplicate entry in original campaign schedule")
    ids, cells, reasons, times = set(), set(), Counter(), []
    duplicate = automatic = 0
    points = Counter()
    for t in trials:
        point, number, op = t["point"], t["trial"], t["operation_id"]
        require(
            type(point) is int
            and point in range(1, 7)
            and type(number) is int
            and number in range(1, 6),
            "invalid trial coordinates",
        )
        require((point, number) not in cells, "duplicate trial coordinates")
        cells.add((point, number))
        require(
            re.fullmatch("[a-f0-9]{64}", op) and op not in ids,
            "duplicate or invalid operation ID",
        )
        require(
            planned.get((point, number)) == op,
            "replacement for original campaign schedule",
        )
        ids.add(op)
        attempts, lines = t["attempts"], t["effect_lines"]
        require(
            isinstance(attempts, list)
            and 1 <= len(attempts) <= 3
            and attempts
            == [op] + [op + "-a" + str(i) for i in range(2, len(attempts) + 1)],
            "invalid attempt chain",
        )
        require(
            isinstance(lines, list) and all(isinstance(line, str) for line in lines),
            "invalid effect lines",
        )
        duplicate += len(lines) - min(1, lines.count(attempts[-1]))
        require(duplicate == 0, "duplicate side effect")
        outcome = t["outcome"]
        require(
            outcome in ("manual", "receipt", "resent"), "unknown or incomplete trial"
        )
        if outcome == "manual":
            require(
                isinstance(t.get("reason"), str) and t["reason"].strip(),
                "manual outcome lacks reason",
            )
            require(point in (3, 4), "manual outcome at automatic point")
            reasons[t["reason"]] += 1
        else:
            require(lines == [attempts[-1]], "automatic trial lacks its final effect")
            automatic += 1
            points[point] += 1
        exp = load(root / "explain" / (op + ".json"))
        require(
            exp["outcome"] == outcome
            and (outcome != "manual" or exp.get("reason") == t["reason"]),
            "explain outcome mismatch",
        )
        require(
            t.get("explain") == "explain/" + op + ".json", "incorrect explanation path"
        )
        inspections = {
            e["detail"]["operationId"]: e["detail"].get("status")
            for e in exp["timeline"]
            if e.get("plane") == "runner"
            and e.get("event") == "inspect"
            and isinstance(e.get("detail"), dict)
        }
        require(
            set(inspections) == set(attempts)
            and all(
                inspections[a] in ("UNKNOWN", "SUCCEEDED", "CANCELLED", "FAILED")
                for a in attempts
            ),
            "missing bound runner observation",
        )
        require(
            t.get("repeat_starts") == 0
            and [s["operationId"] for s in t["starts"]] == attempts,
            "unexpected start",
        )
        before = t["before"]
        d = t["death"]
        require(
            d["operation_id"] == op and d["point"] == point and d["trial"] == number,
            "death witness has wrong trial identity",
        )
        require(
            type(d["pid"]) is int
            and d["pid"] > 1
            and d["exit"] == (-9 if point in (1, 6) else 86),
            "missing confirmed process death",
        )
        ns, settled = d["monotonic_ns"], t["settled_ns"]
        require(
            type(ns) is int
            and type(settled) is int
            and 0 < ns <= settled <= ns + 120_000_000_000,
            "invalid recovery interval",
        )
        ms = t["recovery_ms"]
        require(
            type(ms) in (int, float)
            and math.isfinite(ms)
            and ms >= 0
            and math.isclose(ms, (settled - ns) / 1e6, rel_tol=0, abs_tol=0.001),
            "invalid recovery duration",
        )
        times.append(ms)
        stages = {
            2: "after_prepared",
            3: "after_start_intent",
            4: "after_docker_start",
            5: "after_terminal_commit",
            6: "after_reply_before_succeeded",
        }
        if point == 1:
            witness = t["kernel"]
            expected_cut = (
                "after_pending_commit" if number in (3, 4) else "after_paid_reservation"
            )
            require(
                outcome == "resent"
                and before["runner"] is None
                and not before["dispatched"]
                and d["stage"] == expected_cut
                and witness["profile"] == ("C0" if number in (2, 4) else "C1")
                and witness["paid_key"] == op
                and witness["paid_units_before"] == witness["paid_units_after"] == 1
                and witness["pre_crash_starts"] == witness["post_crash_approvals"] == 0
                and witness["explain_before_exit"] == 3
                and witness["reserved_attempts"]
                == int(expected_cut == "after_pending_commit")
                and witness["model_received_result"] is True
                and witness["status"] == "DONE",
                "invalid point-1 paid kernel witness",
            )
        else:
            require(d["stage"] == stages[point], "incorrect fault stage")
        if point == 2:
            require(
                before["runner"] == "PREPARED"
                and not before["dispatched"]
                and not before["start_intent"],
                "invalid PREPARED boundary",
            )
            require(
                outcome == "resent"
                and len(attempts) == 2
                and t["first_terminal"]["operationId"] == op
                and t["first_terminal"]["status"] == "CANCELLED"
                and t["first_terminal"]["result"].get("never_started") is True,
                "missing original cancellation proof",
            )
        if point == 3:
            require(
                before["start_intent"] is True
                and before["dispatched"] is True
                and before["runner"] == "RUNNING"
                and before["local"] in ("PENDING", "UNKNOWN"),
                "invalid start-intent boundary",
            )
            checkpoint = t["checkpoint"]
            require(
                checkpoint["status"] == "NEEDS_APPROVAL"
                and checkpoint["result"]["status"] == "NEEDS_APPROVAL"
                and checkpoint["result"]["errorCode"] == "ACTION_UNKNOWN",
                "invalid manual checkpoint",
            )
            kinds = ["reconciliation", "waiting_approval"]
            incidents = [e for e in t["events"] if e["type"] in kinds]
            timeline = [
                e
                for e in exp["timeline"]
                if e.get("plane") == "harness" and e.get("event") in kinds
            ]
            require(
                [e["type"] for e in incidents]
                == [e["event"] for e in timeline]
                == kinds
                and t["reason"] == "reconciliation_required",
                "invalid manual events",
            )
            for event, entry in zip(incidents, timeline):
                # The first archive projected only type and reason. Its scoped
                # explain still contains the original event's full identity.
                detail = entry["detail"]
                require(
                    event.get("reason") == detail.get("reason") == t["reason"]
                    and event.get("actionKey", op) == detail.get("actionKey") == op
                    and event.get("operationId", attempts[-1])
                    == detail.get("operationId")
                    == attempts[-1],
                    "invalid manual events",
                )
            require(
                outcome == "manual"
                and not lines
                and t.get("operator_resolution") == "operator_closed",
                "invalid point-3 resolution",
            )
        if point in (5, 6):
            receipt = before.get("receipt_sha256")
            require(
                before["runner"] == "SUCCEEDED"
                and before["local"] in ("PENDING", "UNKNOWN")
                and isinstance(receipt, str)
                and re.fullmatch("[a-f0-9]{64}", receipt)
                and (
                    before["terminal_replies"] == 0
                    if point == 5
                    else before["terminal_replies"] >= 1
                    and before["received_sha256"] == receipt
                ),
                "invalid terminal reply boundary",
            )
        if point == 4:
            w = t["rendezvous"]
            require(
                w["operation_id"] == op
                and w["container_id"] == w["held_container_id"]
                and re.fullmatch("[a-f0-9]{64}", w["container_id"])
                and w["ready_ns"] <= w["ack_ns"] < ns <= w["held_ns"] < w["release_ns"]
                and w["ready_ns"] > 0
                and lines == [op],
                "missing or misordered workload rendezvous",
            )
    require(all(points[p] == 5 for p in (1, 2, 5, 6)), "missing automatic recoveries")
    slots = m["free_slots"]
    require(
        type(slots["before"]) is int
        and slots["before"] > 0
        and slots["after"] == slots["before"]
        and slots["occupied_before"] == slots["occupied_after"],
        "pool occupancy changed",
    )
    times.sort()
    expected = {
        "denominator": 30,
        "duplicate_side_effects": duplicate,
        "automatic": automatic,
        "automatic_ratio": automatic / 30,
        "manual_by_reason": dict(reasons),
        "recovery_p50_ms": times[math.ceil(0.5 * 30) - 1],
        "recovery_p95_ms": times[math.ceil(0.95 * 30) - 1],
    }
    for key, value in expected.items():
        actual = m["totals"][key]
        equal = (
            type(actual) in (float, int)
            and math.isfinite(actual)
            and abs(actual - value) <= 1e-9
            if key == "automatic_ratio"
            else actual == value
        )
        require(equal, f"incorrect total {key}")
    return expected


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    try:
        print(json.dumps(score(parser.parse_args().directory), sort_keys=True))
    except (KeyError, TypeError, ValueError, OSError) as err:
        sys.exit(str(err))
