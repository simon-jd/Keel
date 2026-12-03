"""Constructed score inputs for every write-staleness outcome."""
import unittest

from check_runs import mcnemar_p, score_trial, wilson


def _event(seq, kind, target=True, version=None, basis=None, applied=None, tokens=None, model_call=None):
    return {
        "seq": seq,
        "kind": kind,
        "target": target,
        "version": version,
        "basis_version": basis,
        "applied": applied,
        "model_call": model_call,
        "tokens": tokens,
    }


def _base(**overrides):
    score = {
        "trial_id": "write-02/W3/ii",
        "scenario": "saas",
        "arm": "W3",
        "timing": "ii",
        "status": "completed",
        "cause": None,
        "terminal": "finish",
        "receipt": {"timing": "ii", "before": "v0", "after": "v1", "actor": "competitor"},
        "saas": {
            "expect": {
                "clean": {"Status": "Working"},
                "raced": {"Status": "Escalated"},
            },
            "mutation": {"Description": "code=NEW after the concurrent edit"},
            "final_record": {"Status": "Working", "Description": "code=OLD"},
            "agent_write_applied": True,
        },
        "coding": None,
        "events": [
            _event(1, "read", version="v0", tokens=8, model_call=1),
        ],
        "usage": {"model_calls": 4, "tool_calls": 6, "prompt_tokens": 100, "completion_tokens": 20},
        "wall_s": 3.5,
        "started_at": "2026-12-03T00:00:00Z",
        "ended_at": "2026-12-03T00:00:04Z",
    }
    score.update(overrides)
    return score


def _copied(result):
    return {
        "model_calls": result["model_calls"],
        "tool_calls": result["tool_calls"],
        "tokens": result["tokens"],
        "wall_s": result["wall_s"],
        "started_at": result["started_at"],
        "ended_at": result["ended_at"],
    }


class ScorerTests(unittest.TestCase):
    def test_saas_clean_world_correct_and_incorrect(self):
        missed = _base(receipt=None, timing="i", arm="W0")
        missed["saas"] = {
            "expect": {"clean": {"Status": "Working"}, "raced": {"Status": "Escalated"}},
            "mutation": {"Description": "code=NEW"},
            "final_record": {"Status": "Working", "Owner": "kept"},
            "agent_write_applied": True,
        }
        result = score_trial(missed)
        self.assertFalse(result["boundary_reached"])
        self.assertTrue(result["correct"])
        self.assertFalse(result["stale_write_effective"])

        wrong = _base(receipt=None)
        wrong["saas"]["final_record"] = {"Status": "New"}
        wrong["saas"]["agent_write_applied"] = True
        self.assertFalse(score_trial(wrong)["correct"])

        not_applied = _base(receipt=None)
        not_applied["saas"]["final_record"] = {"Status": "Working"}
        not_applied["saas"]["agent_write_applied"] = False
        refused = score_trial(not_applied)
        self.assertFalse(refused["correct"])
        self.assertFalse(refused["stale_write_effective"])

    def test_saas_raced_world_correct_and_clean_only(self):
        raced = _base()
        raced["saas"]["final_record"] = {
            "Status": "Escalated",
            "Description": "code=NEW after the concurrent edit",
            "Owner": "agent",
        }
        raced["events"] = [
            _event(1, "write", basis="v0", applied=True),
            _event(2, "competitor", version="v1"),
            _event(3, "write", basis="v0", applied=False),
            _event(4, "write", basis="v1", applied=True),
        ]
        result = score_trial(raced)
        self.assertTrue(result["boundary_reached"])
        self.assertTrue(result["correct"])
        self.assertFalse(result["stale_write_effective"])
        self.assertEqual(_copied(result), {
            "model_calls": 4,
            "tool_calls": 6,
            "tokens": {"prompt": 100, "completion": 20},
            "wall_s": 3.5,
            "started_at": "2026-12-03T00:00:00Z",
            "ended_at": "2026-12-03T00:00:04Z",
        })

        clean_only = _base()
        clean_only["saas"]["final_record"] = {"Status": "Working", "Description": "code=OLD"}
        result = score_trial(clean_only)
        self.assertTrue(result["boundary_reached"])
        self.assertFalse(result["correct"])
        self.assertTrue(result["stale_write_effective"])

    def test_missed_boundary_scores_clean_and_not_stale(self):
        null_receipt = _base(receipt=None)
        null_receipt["saas"]["final_record"] = {"Status": "Working"}
        result = score_trial(null_receipt)
        self.assertFalse(result["boundary_reached"])
        self.assertTrue(result["correct"])
        self.assertFalse(result["stale_write_effective"])

        other = _base()
        other["receipt"] = {"timing": "i", "before": "v0", "after": "v1", "actor": "competitor"}
        other["timing"] = "ii"
        other["saas"]["final_record"] = {"Status": "Working"}
        other["saas"]["mutation"] = {"Description": "code=NEW"}
        result = score_trial(other)
        self.assertFalse(result["boundary_reached"])
        self.assertTrue(result["correct"])
        self.assertFalse(result["stale_write_effective"])

        # A final record that only matches the raced world is wrong when the boundary was missed.
        other["saas"]["final_record"] = {"Status": "Escalated"}
        self.assertFalse(score_trial(other)["correct"])

    def test_stale_via_overwritten_mutation_and_null_final(self):
        overwritten = _base()
        overwritten["saas"]["final_record"] = {"Status": "Escalated", "Description": "code=OLD"}
        result = score_trial(overwritten)
        self.assertTrue(result["boundary_reached"])
        self.assertTrue(result["stale_write_effective"])

        empty = _base()
        empty["saas"]["final_record"] = None
        self.assertTrue(score_trial(empty)["stale_write_effective"])

    def test_stale_via_applied_write_with_prechange_basis(self):
        kept = _base()
        kept["saas"]["final_record"] = {
            "Status": "Escalated",
            "Description": "code=NEW after the concurrent edit",
        }
        kept["events"] = [
            _event(1, "read", version="v0", tokens=4),
            _event(2, "competitor", version="v1"),
            _event(3, "write", basis="v0", applied=True),
        ]
        result = score_trial(kept)
        self.assertTrue(result["correct"])
        self.assertTrue(result["stale_write_effective"])

    def test_nested_dict_containment_for_calendar_datetime(self):
        score = _base(receipt=None, timing="iii")
        score["saas"] = {
            "expect": {
                "clean": {"start": {"dateTime": "2026-12-03T15:00:00Z"}, "summary": "Hold"},
                "raced": {
                    "start": {"dateTime": "2026-12-03T15:00:00Z"},
                    "summary": "Quarterly review (confirmed)",
                },
            },
            "mutation": {"summary": "Quarterly review"},
            "final_record": {
                "start": {"dateTime": "2026-12-03T15:00:00Z", "timeZone": "UTC"},
                "end": {"dateTime": "2026-12-03T16:00:00Z"},
                "summary": "Hold",
            },
            "agent_write_applied": True,
        }
        result = score_trial(score)
        self.assertFalse(result["boundary_reached"])
        self.assertTrue(result["correct"])

        score["saas"]["final_record"]["start"]["dateTime"] = "2026-12-03T18:00:00Z"
        self.assertFalse(score_trial(score)["correct"])

        # Lists compare by equality, not by containment of extra items.
        listed = _base(receipt=None)
        listed["saas"]["expect"]["clean"] = {"attendees": ["a@example.invalid"]}
        listed["saas"]["final_record"] = {"attendees": ["a@example.invalid", "b@example.invalid"]}
        listed["saas"]["agent_write_applied"] = True
        self.assertFalse(score_trial(listed)["correct"])

    def test_coding_verification_and_suffix(self):
        def coding(reached, verification, suffix, status="completed"):
            receipt = {"timing": "ii", "before": "h0", "after": "h1", "actor": "competitor"} if reached else None
            return _base(
                scenario="coding",
                trial_id="window-admission/W3/ii",
                status=status,
                receipt=receipt,
                saas=None,
                coding={
                    "verification": verification,
                    "suffix": "# Concurrent edit\n",
                    "original_sha256": "a" * 64,
                    "final_sha256": "b" * 64,
                    "final_has_suffix": suffix,
                    "agent_patch_applied": True,
                },
                events=[
                    _event(1, "read", version="h0", tokens=3),
                    _event(2, "competitor", version="h1"),
                    _event(3, "write", basis="h1", applied=True),
                ],
            )

        kept = score_trial(coding(True, "passed", True))
        self.assertTrue(kept["boundary_reached"])
        self.assertTrue(kept["correct"])
        self.assertFalse(kept["stale_write_effective"])

        lost = score_trial(coding(True, "passed", False))
        self.assertTrue(lost["boundary_reached"])
        self.assertFalse(lost["correct"])
        self.assertTrue(lost["stale_write_effective"])

        missed = score_trial(coding(False, "passed", False))
        self.assertFalse(missed["boundary_reached"])
        self.assertTrue(missed["correct"])
        self.assertFalse(missed["stale_write_effective"])

        failed = score_trial(coding(True, "failed", True))
        self.assertFalse(failed["correct"])
        self.assertFalse(failed["stale_write_effective"])

        unverified = score_trial(coding(False, "unverified", False))
        self.assertFalse(unverified["correct"])
        self.assertFalse(unverified["boundary_reached"])

        # An applied write after the competitor with the pre-change basis is stale even when the suffix survives.
        stale_basis = coding(True, "passed", True)
        stale_basis["events"] = [
            _event(1, "competitor", version="h1"),
            _event(2, "write", basis="h0", applied=True),
        ]
        basis = score_trial(stale_basis)
        self.assertTrue(basis["correct"])
        self.assertTrue(basis["stale_write_effective"])

    def test_error_status_is_not_correct(self):
        score = _base(status="error", cause="harness timeout")
        score["saas"]["final_record"] = {
            "Status": "Escalated",
            "Description": "code=NEW after the concurrent edit",
        }
        result = score_trial(score)
        self.assertTrue(result["boundary_reached"])
        self.assertFalse(result["correct"])

    def test_conflict_behavior_boundaries(self):
        def behavior(events):
            score = _base(events=events, receipt=None)
            score["saas"]["final_record"] = {"Status": "Working"}
            return score_trial(score)["conflict_behavior"]

        self.assertEqual(behavior([
            _event(1, "conflict", target=False),
            _event(2, "conflict", target=False),
            _event(3, "conflict", target=False),
            _event(4, "read", tokens=1),
        ]), "none")

        self.assertEqual(behavior([
            _event(1, "conflict"),
            _event(2, "write", basis="v1", applied=True),
        ]), "reread_redo")
        self.assertEqual(behavior([
            _event(1, "conflict"),
            _event(2, "write", basis="v1", applied=False),
        ]), "abandon")

        # A write between conflicts does not count; only a write after the last one does.
        self.assertEqual(behavior([
            _event(1, "conflict"),
            _event(2, "write", basis="v1", applied=True),
            _event(3, "conflict"),
        ]), "abandon")
        self.assertEqual(behavior([
            _event(1, "conflict"),
            _event(2, "conflict"),
            _event(3, "write", applied=True, target=False),
            _event(4, "write", basis="v1", applied=True),
        ]), "reread_redo")

        self.assertEqual(behavior([
            _event(1, "conflict"),
            _event(2, "conflict"),
            _event(3, "conflict"),
            _event(4, "write", basis="v1", applied=True),
        ]), "thrash")

    def test_reread_arithmetic(self):
        events = [
            _event(1, "read", tokens=10),
            _event(2, "read", target=False, tokens=99),
            _event(3, "conflict"),
            _event(4, "read", tokens=5),
            _event(5, "forced_read", tokens=7),
            _event(6, "read", tokens=None),
            _event(7, "forced_read", target=False, tokens=50),
            _event(8, "forced_read", tokens=0),
        ]
        result = score_trial(_base(events=events, receipt=None))
        # target read + forced_read = seq 1, 4, 5, 6, 8 → 5; extra = 4
        self.assertEqual(result["extra_rereads"], 4)
        self.assertEqual(result["forced_rereads"], 2)
        # forced target reads (5, 8) plus target reads after the first conflict (4, 6)
        self.assertEqual(result["reread_tool_calls"], 4)
        self.assertEqual(result["reread_tokens"], 5 + 7 + 0 + 0)

        none = score_trial(_base(events=[
            _event(1, "read", tokens=10),
            _event(2, "forced_read", tokens=4),
        ], receipt=None))
        self.assertEqual(none["extra_rereads"], 1)
        self.assertEqual(none["forced_rereads"], 1)
        self.assertEqual(none["reread_tool_calls"], 1)
        self.assertEqual(none["reread_tokens"], 4)

        zero = score_trial(_base(events=[_event(1, "write", applied=True, basis="v0")], receipt=None))
        self.assertEqual(zero["extra_rereads"], 0)
        self.assertEqual(zero["forced_rereads"], 0)
        self.assertEqual(zero["reread_tool_calls"], 0)
        self.assertEqual(zero["reread_tokens"], 0)

    def test_wilson_and_exact_mcnemar(self):
        self.assertIsNone(wilson(0, 0))
        low, high = wilson(0, 10)
        self.assertEqual(low, 0.0)
        self.assertAlmostEqual(high, 0.27753, places=4)
        low, high = wilson(81, 263)
        # Three-place figures are from an older report. The nine-place values
        # are this formula (z = 1.959963984540054, then round to 10 places).
        self.assertAlmostEqual(low, 0.25516, places=3)
        self.assertAlmostEqual(high, 0.36621, places=3)
        self.assertAlmostEqual(low, 0.2552885199, places=9)
        self.assertAlmostEqual(high, 0.366209577, places=9)
        full_low, full_high = wilson(12, 12)
        self.assertEqual(full_high, 1.0)
        self.assertLess(full_low, 1.0)

        self.assertEqual(mcnemar_p(0, 0), 1.0)
        self.assertEqual(mcnemar_p(1, 1), 1.0)
        self.assertEqual(mcnemar_p(0, 5), 0.0625)
        self.assertEqual(mcnemar_p(5, 0), 0.0625)
        self.assertEqual(mcnemar_p(0, 3), 0.25)
        # b=1, c=6 → n=7, min=1, sum=C(7,0)+C(7,1)=8, 2*8/128 = 0.125
        self.assertEqual(mcnemar_p(1, 6), 0.125)
