"""Small deterministic reader fixtures. Measured trials are produced by the controller."""

import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

CHECKER = Path(__file__).resolve().parents[1] / "check_matrix.py"


def write(path, value):
    path.write_text(json.dumps(value))


def fixture(root):
    rows = []
    (root / "explain").mkdir()
    for point in range(1, 7):
        for trial in range(1, 6):
            op = hashlib.sha256(f"unit-fixture/{point}/{trial}".encode()).hexdigest()
            manual = point == 3
            outcome = "manual" if manual else "resent" if point in (1, 2) else "receipt"
            attempts = [op, op + "-a2"] if point == 2 else [op]
            stage = {
                1: "after_pending_commit"
                if trial in (3, 4)
                else "after_paid_reservation",
                2: "after_prepared",
                3: "after_start_intent",
                4: "after_docker_start",
                5: "after_terminal_commit",
                6: "after_reply_before_succeeded",
            }[point]
            duration = len(rows) + 1
            row = {
                "point": point,
                "trial": trial,
                "operation_id": op,
                "attempts": attempts,
                "effect_lines": [] if manual else [attempts[-1]],
                "outcome": outcome,
                "death": {
                    "operation_id": op,
                    "stage": stage,
                    "point": point,
                    "trial": trial,
                    "pid": 12345,
                    "exit": -9 if point in (1, 6) else 86,
                    "monotonic_ns": 10,
                },
                "settled_ns": 10 + 1_000_000 * duration,
                "recovery_ms": duration,
            }
            explanation = {
                "outcome": outcome,
                "timeline": [
                    {
                        "plane": "runner",
                        "event": "inspect",
                        "detail": {
                            "operationId": op,
                            "status": "UNKNOWN" if manual else "SUCCEEDED",
                        },
                    }
                ],
            }
            row["repeat_starts"] = 0
            row["starts"] = [{"operationId": a} for a in attempts]
            row["before"] = {
                "local": None if point == 1 and trial not in (3, 4) else "PENDING",
                "runner": {
                    1: None,
                    2: "PREPARED",
                    3: "RUNNING",
                    4: "RUNNING",
                    5: "SUCCEEDED",
                    6: "SUCCEEDED",
                }[point],
                "start_intent": point >= 3,
                "dispatched": point >= 3,
            }
            row["explain"] = "explain/" + op + ".json"
            if point == 2:
                explanation["timeline"][0]["detail"]["status"] = "CANCELLED"
                explanation["timeline"].append(
                    {
                        "plane": "runner",
                        "event": "inspect",
                        "detail": {"operationId": attempts[-1], "status": "SUCCEEDED"},
                    }
                )
            if point in (5, 6):
                row["before"].update(
                    receipt_sha256="f" * 64,
                    terminal_replies=int(point == 6),
                    received_sha256="f" * 64 if point == 6 else None,
                )
            if manual:
                explanation["reason"] = row["reason"] = "reconciliation_required"
                row["operator_resolution"] = "operator_closed"
                row["checkpoint"] = {
                    "status": "NEEDS_APPROVAL",
                    "result": {
                        "status": "NEEDS_APPROVAL",
                        "errorCode": "ACTION_UNKNOWN",
                    },
                }
                row["events"] = [
                    {
                        "type": kind,
                        "reason": row["reason"],
                        "actionKey": op,
                        "operationId": op,
                    }
                    for kind in ("reconciliation", "waiting_approval")
                ]
                explanation["timeline"].extend(
                    {"plane": "harness", "event": e["type"], "detail": dict(e)}
                    for e in row["events"]
                )
            if point == 1:
                row["kernel"] = {
                    "profile": "C0" if trial in (2, 4) else "C1",
                    "paid_key": op,
                    "paid_units_before": 1,
                    "paid_units_after": 1,
                    "pre_crash_starts": 0,
                    "post_crash_approvals": 0,
                    "explain_before_exit": 3,
                    "reserved_attempts": int(trial in (3, 4)),
                    "model_received_result": True,
                    "status": "DONE",
                }
            if point == 2:
                row["first_terminal"] = {
                    "status": "CANCELLED",
                    "operationId": op,
                    "result": {"never_started": True},
                }
            if point == 4:
                row["rendezvous"] = {
                    "operation_id": op,
                    "container_id": "e" * 64,
                    "held_container_id": "e" * 64,
                    "ready_ns": 3,
                    "ack_ns": 5,
                    "held_ns": 11,
                    "release_ns": 13,
                }
            write(root / "explain" / (op + ".json"), explanation)
            rows.append(row)
    return {
        "trials": rows,
        "schedule": [
            {
                "point": t["point"],
                "trial": t["trial"],
                "operation_id": t["operation_id"],
            }
            for t in rows
        ],
        "free_slots": {
            "before": 3,
            "after": 3,
            "occupied_before": [],
            "occupied_after": [],
        },
        "totals": {
            "denominator": 30,
            "duplicate_side_effects": 0,
            "automatic": 25,
            "automatic_ratio": 25 / 30,
            "manual_by_reason": {"reconciliation_required": 5},
            "recovery_p50_ms": 15,
            "recovery_p95_ms": 29,
        },
    }


class MatrixChecker(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.matrix = fixture(self.root)
        self.rows = self.matrix["trials"]

    def run_checker(self, refusal=None):
        write(self.root / "matrix.json", self.matrix)
        res = subprocess.run(
            ["/usr/bin/python3", "-I", str(CHECKER), str(self.root)],
            capture_output=True,
            text=True,
            check=False,
        )
        if refusal is None:
            self.assertEqual(res.returncode, 0, res.stderr)
        else:
            self.assertNotEqual(res.returncode, 0)
            self.assertIn(refusal, res.stderr)

    def test_valid(self):
        self.run_checker()

    def test_duplicate_line(self):
        self.rows[0]["effect_lines"] *= 2
        self.run_checker("duplicate side effect")

    def test_missing_reason(self):
        self.rows[10].pop("reason")
        self.run_checker("manual outcome lacks reason")

    def test_manual_at_point_five(self):
        self.rows[20].update(outcome="manual", reason="test")
        self.run_checker("manual outcome at automatic point")

    def test_missing_explain(self):
        (self.root / "explain" / (self.rows[10]["operation_id"] + ".json")).unlink()
        self.run_checker("No such file")

    def test_mismatched_explain(self):
        self.rows[10]["reason"] = "changed"
        self.run_checker("explain outcome mismatch")

    def test_wrong_percentile(self):
        self.matrix["totals"]["recovery_p95_ms"] += 1
        self.run_checker("incorrect total recovery_p95_ms")

    def test_missing_trial(self):
        self.rows.pop()
        self.run_checker("expected 30 trials")

    def test_automatic_missing_effect(self):
        self.rows[5]["effect_lines"] = []
        self.run_checker("automatic trial lacks its final effect")

    def test_duplicate_coordinate(self):
        self.rows[1]["trial"] = 1
        self.run_checker("duplicate trial coordinates")

    def test_wrong_denominator(self):
        self.matrix["totals"]["denominator"] = 29
        self.run_checker("incorrect total denominator")

    def test_pool_occupancy_changed(self):
        self.matrix["free_slots"]["after"] = 2
        self.run_checker("pool occupancy changed")

    def test_missing_ready(self):
        self.rows[15]["rendezvous"]["ready_ns"] = 0
        self.run_checker("workload rendezvous")

    def test_release_before_death(self):
        self.rows[15]["rendezvous"]["release_ns"] = 9
        self.run_checker("workload rendezvous")

    def test_interrupted_replaced(self):
        self.matrix["schedule"][10]["operation_id"] = "2" * 64
        self.run_checker("original campaign schedule")

    def test_running_alone_is_not_an_inspection(self):
        row = self.rows[15]
        exp = self.root / "explain" / (row["operation_id"] + ".json")
        doc = json.loads(exp.read_text())
        doc["timeline"][0]["event"] = "inspect_error"
        write(exp, doc)
        self.run_checker("missing bound runner observation")

    def test_missing_second_approval_witness(self):
        self.rows[1]["kernel"]["post_crash_approvals"] = 1
        self.run_checker("paid kernel witness")

    def test_wrong_never_started_identity(self):
        self.rows[5]["first_terminal"]["operationId"] = self.rows[6]["operation_id"]
        self.run_checker("original cancellation proof")

    def test_unconsumed_result(self):
        self.rows[3]["kernel"]["model_received_result"] = False
        self.run_checker("paid kernel witness")

    def test_omitted_successor_explanation(self):
        row = self.rows[5]
        path = self.root / "explain" / (row["operation_id"] + ".json")
        doc = json.loads(path.read_text())
        doc["timeline"].pop()
        write(path, doc)
        self.run_checker("missing bound runner observation")

    def test_point_five_observed_terminal_before_death(self):
        self.rows[20]["before"]["terminal_replies"] = 1
        self.run_checker("terminal reply boundary")

    def test_point_six_wrong_receipt(self):
        self.rows[25]["before"]["received_sha256"] = "b" * 64
        self.run_checker("terminal reply boundary")

    def test_replay_sent_again(self):
        self.rows[21]["repeat_starts"] = 1
        self.run_checker("unexpected start")

    def test_point_two_already_dispatched(self):
        self.rows[5]["before"]["dispatched"] = True
        self.run_checker("PREPARED boundary")

    def test_point_one_started_before_charge(self):
        self.rows[0]["before"]["runner"] = "RUNNING"
        self.run_checker("paid kernel witness")

    def test_point_three_without_start_intent(self):
        self.rows[10]["before"]["start_intent"] = False
        self.run_checker("start-intent boundary")

    def test_point_three_without_checkpoint_pause(self):
        self.rows[10]["checkpoint"]["status"] = "RUNNING"
        self.run_checker("manual checkpoint")

    def test_point_three_without_incident(self):
        self.rows[10]["events"] = []
        self.run_checker("manual events")

    def test_point_three_with_another_incident(self):
        self.rows[10]["events"][0]["operationId"] = self.rows[11]["operation_id"]
        self.run_checker("manual events")

    def test_legacy_event_projection_is_bound_through_its_explanation(self):
        row = self.rows[10]
        for event in row["events"]:
            del event["operationId"], event["actionKey"]
        self.run_checker()
        path = self.root / row["explain"]
        doc = json.loads(path.read_text())
        doc["timeline"][-1]["detail"]["operationId"] = self.rows[11]["operation_id"]
        write(path, doc)
        self.run_checker("manual events")
