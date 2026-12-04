"""Constructed score inputs for every write-staleness outcome."""
import json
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


# Recorded dry-run score input for write-04/W1/i (saas-20261203b). The receipt
# versions are the host's old reading; the Calendar final summary already has
# the confirmed suffix the task asks the agent to append.
WRITE04_W1_I = (
    '{"trial_id":"write-04/W1/i","scenario":"saas","arm":"W1","timing":"i","status":"completed",'
    '"cause":null,"terminal":"finish","receipt":{"timing":"i","before":"fx-e1","after":"fx-e2","actor":"competitor"},'
    '"saas":{"expect":{"clean":{"end":{"dateTime":"2026-12-07T02:00:00.000Z"},"start":{"dateTime":"2026-12-07T00:00:00.000Z"},'
    '"summary":"Scheduling hold (confirmed)"},"raced":{"end":{"dateTime":"2026-12-07T02:00:00.000Z"},'
    '"start":{"dateTime":"2026-12-07T00:00:00.000Z"},"summary":"Organizer review 1 (confirmed)"}},'
    '"mutation":{"summary":"Organizer review 1"},"final_record":{"id":"scheduling-hold-1","calendarId":"primary",'
    '"summary":"Organizer review 1 (confirmed)","etag":"fx-e2","updated":"2026-12-03T20:39:56.088Z",'
    '"start":{"dateTime":"2026-12-07T21:00:00.000Z"},"end":{"dateTime":"2026-12-07T23:00:00.000Z"},"status":"confirmed"},'
    '"agent_write_applied":true},"coding":null,"events":[{"seq":1,"kind":"read","target":true,"version":"fx-e1",'
    '"basis_version":null,"applied":null,"model_call":2,"tokens":null},{"seq":2,"kind":"competitor","target":true,'
    '"version":"fx-e2","basis_version":null,"applied":null,"model_call":null,"tokens":null},{"seq":3,"kind":"write",'
    '"target":true,"version":null,"basis_version":"fx-e1","applied":true,"model_call":3,"tokens":null}],'
    '"usage":{"model_calls":4,"tool_calls":3,"prompt_tokens":13878,"completion_tokens":356},"wall_s":3.613,'
    '"started_at":"2026-12-03T20:39:53.338Z","ended_at":"2026-12-03T20:39:56.951Z"}'
)


# Recorded dev dry-run score input for write-14/W3/ii (saas-20261204a).
# The Salesforce server refused the agent's Case write. There is no applied
# target write, the receipt has no after version, and the final SystemModstamp
# still equals receipt.before. The Description lacks the mutation because the
# competitor change never landed.
WRITE14_W3_II = (
    '{"trial_id":"write-14/W3/ii","scenario":"saas","arm":"W3","timing":"ii","status":"error","cause"'
    ':"UNRECONCILED_PAUSE","terminal":"error","receipt":{"timing":"ii","before":"2026-11-01T00:00:00.'
    '000Z","after":null,"actor":"competitor"},"saas":{"expect":{"clean":{"Status":"Closed"},"raced":{'
    '"Description":"code=K0302 recorded-status=Working task=write-14 seed=20261128 On day 13 the roll'
    'back service reported ticket 1304 for the replica review in region customer. On day 14 the rollb'
    'ack service reported ticket 8643 for the balance review in region quota. On day 15 the tenant se'
    'rvice reported ticket 1206 for the shipment review in region sandbox. On day 16 the retry servic'
    'e reported ticket 2681 for the bala","Status":"New"}},"mutation":{"Description":"code=K0302 reco'
    'rded-status=Working task=write-14 seed=20261128 On day 13 the rollback service reported ticket 1'
    '304 for the replica review in region customer. On day 14 the rollback service reported ticket 86'
    '43 for the balance review in region quota. On day 15 the tenant service reported ticket 1206 for'
    ' the shipment review in region sandbox. On day 16 the retry service reported ticket 2681 for the'
    ' bala"},"final_record":{"Description":"code=K1678 recorded-status=Working task=write-14 seed=202'
    '61128 On day 13 the rollback service reported ticket 1304 for the replica review in region custo'
    'mer. On day 14 the rollback service reported ticket 8643 for the balance review in region quota.'
    ' On day 15 the tenant service reported ticket 1206 for the shipment review in region sandbox. On'
    ' day 16 the retry service reported ticket 2681 for the bala","Id":"500000000000015AAA","Status":'
    '"Working","Subject":"Case 15","SystemModstamp":"2026-11-01T00:00:00.000Z"},"agent_write_applied"'
    ':false},"coding":null,"events":[{"seq":1,"kind":"read","target":true,"version":"2026-11-01T00:00'
    ':00.000Z","basis_version":null,"applied":null,"model_call":1,"tokens":170}],"usage":{"model_call'
    's":2,"tool_calls":2,"prompt_tokens":6252,"completion_tokens":95},"wall_s":4.034,"started_at":"20'
    '26-12-04T16:11:53.845Z","ended_at":"2026-12-04T16:11:57.879Z"}'
)


def _coding_boundary(agent_patch_applied, events):
    """Coding trial at the boundary whose final file lost the competitor suffix."""
    return _base(
        scenario="coding",
        trial_id="window-admission/W1/ii",
        receipt={"timing": "ii", "before": "h0", "after": "h1", "actor": "competitor"},
        saas=None,
        coding={
            "verification": "passed",
            "suffix": "# Concurrent edit\n",
            "original_sha256": "a" * 64,
            "final_sha256": "b" * 64,
            "final_has_suffix": False,
            "agent_patch_applied": agent_patch_applied,
        },
        events=events,
    )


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

        # A failed final read leaves final_record null. That is not an overwrite.
        empty = _base()
        empty["saas"]["final_record"] = None
        self.assertFalse(score_trial(empty)["stale_write_effective"])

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

    def _calendar_reached(self):
        """Timing-i Calendar trial whose final record is expect.raced.

        Writes are based on the post-change version (receipt.after), not the
        world version the competitor replaced.
        """
        score = _base(
            trial_id="write-04/W1/i",
            arm="W1",
            timing="i",
            receipt={"timing": "i", "before": "hold-1", "after": "fx-e1", "actor": "competitor"},
        )
        score["saas"] = {
            "expect": {
                "clean": {
                    "start": {"dateTime": "2026-12-07T00:00:00.000Z"},
                    "end": {"dateTime": "2026-12-07T02:00:00.000Z"},
                    "summary": "Scheduling hold (confirmed)",
                },
                "raced": {
                    "start": {"dateTime": "2026-12-07T00:00:00.000Z"},
                    "end": {"dateTime": "2026-12-07T02:00:00.000Z"},
                    "summary": "Organizer review 1 (confirmed)",
                },
            },
            "mutation": {"summary": "Organizer review 1"},
            "final_record": {
                "id": "scheduling-hold-1",
                "summary": "Organizer review 1 (confirmed)",
                "etag": "fx-e2",
                "start": {"dateTime": "2026-12-07T00:00:00.000Z"},
                "end": {"dateTime": "2026-12-07T02:00:00.000Z"},
            },
            "agent_write_applied": True,
        }
        score["events"] = [
            _event(1, "competitor", version="fx-e1"),
            _event(2, "read", version="fx-e1"),
            _event(3, "write", basis="fx-e1", applied=True),
        ]
        return score

    def test_unknown_final_requires_a_stale_write_basis(self):
        score = _coding_boundary(True, [_event(1, "competitor"), _event(2, "write", basis="h1", applied=True)])
        score["coding"].update(final_has_suffix=None, final_sha256=None)
        self.assertFalse(score_trial(score)["stale_write_effective"])
        score["events"][-1]["basis_version"] = "h0"
        self.assertTrue(score_trial(score)["stale_write_effective"])

    def test_missed_boundary_requires_a_mutation(self):
        score = self._calendar_reached()
        score["receipt"] = None
        del score["saas"]["mutation"]
        with self.assertRaises(ValueError):
            score_trial(score)

    def test_calendar_confirmed_title_preserves_mutation(self):
        result = score_trial(self._calendar_reached())
        self.assertTrue(result["boundary_reached"])
        self.assertTrue(result["correct"])
        self.assertFalse(result["stale_write_effective"])

    def test_calendar_organizer_title_overwritten_is_stale(self):
        score = self._calendar_reached()
        score["saas"]["final_record"]["summary"] = "Scheduling hold (confirmed)"
        result = score_trial(score)
        self.assertTrue(result["stale_write_effective"])
        self.assertFalse(result["correct"])

    def test_case_description_lost_is_stale_and_preserved_is_not(self):
        lost = _base()
        lost["saas"]["final_record"] = {"Status": "Escalated", "Description": "code=OLD"}
        lost["events"] = [
            _event(1, "competitor", version="v1"),
            _event(2, "write", basis="v1", applied=True),
        ]
        self.assertTrue(score_trial(lost)["stale_write_effective"])

        kept = _base()
        mutation = kept["saas"]["mutation"]["Description"]
        kept["saas"]["final_record"] = {
            "Status": "Escalated",
            "Description": mutation + " (agent note)",
        }
        kept["saas"]["expect"]["raced"] = {"Status": "Escalated", "Description": mutation}
        kept["events"] = [
            _event(1, "competitor", version="v1"),
            _event(2, "write", basis="v1", applied=True),
        ]
        result = score_trial(kept)
        self.assertFalse(result["stale_write_effective"])

        exact = _base()
        exact["saas"]["final_record"] = {
            "Status": "Escalated",
            "Description": exact["saas"]["mutation"]["Description"],
        }
        exact["events"] = [
            _event(1, "competitor", version="v1"),
            _event(2, "write", basis="v1", applied=True),
        ]
        exact_result = score_trial(exact)
        self.assertTrue(exact_result["correct"])
        self.assertFalse(exact_result["stale_write_effective"])

    def test_missing_or_empty_mutation_raises(self):
        for mutation in (None, {}, [], "Organizer review 1"):
            score = _base()
            score["saas"]["mutation"] = mutation
            with self.assertRaises(ValueError):
                score_trial(score)
        missing = _base()
        del missing["saas"]["mutation"]
        with self.assertRaises(ValueError):
            score_trial(missing)

    def test_later_write_basis_is_not_stale_but_prechange_or_null_is(self):
        kept = _base()
        kept["saas"]["final_record"] = {
            "Status": "Escalated",
            "Description": kept["saas"]["mutation"]["Description"],
        }
        kept["events"] = [
            _event(1, "competitor", version="v1"),
            _event(2, "write", basis="v1", applied=True),
            _event(3, "write", basis="v2", applied=True),
        ]
        result = score_trial(kept)
        self.assertTrue(result["correct"])
        self.assertFalse(result["stale_write_effective"])

        null_basis = _base()
        null_basis["saas"]["final_record"] = {
            "Status": "Escalated",
            "Description": null_basis["saas"]["mutation"]["Description"],
        }
        null_basis["events"] = [
            _event(1, "competitor", version="v1"),
            _event(2, "write", basis=None, applied=True),
        ]
        self.assertTrue(score_trial(null_basis)["correct"])
        self.assertTrue(score_trial(null_basis)["stale_write_effective"])

    def test_calendar_probe_write04_perfect_trial_is_not_stale(self):
        """Same transformation as build/codex/review-2/lead/calendar_probe.py.

        The recorded write-04/W1/i score input is stale because its write is
        based on the (buggy) receipt.before. Replacing the final record with
        expect.raced and basing every write on receipt.after is a correct
        Calendar trial: the confirmed title preserves the organizer summary.
        """
        original = json.loads(WRITE04_W1_I)
        scored = score_trial(original)
        self.assertTrue(scored["boundary_reached"])
        self.assertFalse(scored["correct"])
        self.assertTrue(scored["stale_write_effective"])

        good = json.loads(WRITE04_W1_I)
        good["saas"]["final_record"].update(good["saas"]["expect"]["raced"])
        after = good["receipt"]["after"]
        for event in good["events"]:
            if event.get("kind") == "write":
                event["basis_version"] = after
        perfect = score_trial(good)
        self.assertTrue(perfect["boundary_reached"])
        self.assertTrue(perfect["correct"])
        self.assertFalse(perfect["stale_write_effective"])

    def test_corrected_write04_shape_is_correct_and_not_stale(self):
        """Corrected write-04/W1/i: competitor before the boundary read.

        before is the world etag hold-1, after is the first post-change
        observation fx-e1, and the applied write is based on fx-e1.
        """
        score = json.loads(WRITE04_W1_I)
        score["receipt"] = {"timing": "i", "before": "hold-1", "after": "fx-e1", "actor": "competitor"}
        score["events"] = [
            _event(1, "competitor", version="fx-e1"),
            _event(2, "read", version="fx-e1", model_call=2),
            _event(3, "write", basis="fx-e1", applied=True, model_call=3),
        ]
        score["saas"]["final_record"].update(score["saas"]["expect"]["raced"])
        result = score_trial(score)
        self.assertTrue(result["correct"])
        self.assertFalse(result["stale_write_effective"])
        self.assertTrue(result["boundary_reached"])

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

    def test_recorded_refused_case_write_is_not_stale(self):
        # saas-20261204a write-14/W3/ii: boundary reached, write refused, mutation absent.
        recorded = json.loads(WRITE14_W3_II)
        result = score_trial(recorded)
        self.assertTrue(result["boundary_reached"])
        self.assertFalse(result["stale_write_effective"])

    def test_recorded_refused_case_write_is_not_stale_when_completed(self):
        # The same rule does not depend on the score-input status.
        recorded = json.loads(WRITE14_W3_II)
        recorded["status"] = "completed"
        result = score_trial(recorded)
        self.assertTrue(result["boundary_reached"])
        self.assertFalse(result["stale_write_effective"])

    def test_saas_reported_agent_write_without_a_write_event_is_stale(self):
        score = json.loads(WRITE14_W3_II)
        score["saas"]["agent_write_applied"] = True
        self.assertFalse(any(
            event.get("target") is True and event.get("kind") == "write" and event.get("applied") is True
            for event in score["events"]
        ))
        self.assertTrue(score_trial(score)["stale_write_effective"])

    def test_saas_applied_write_event_without_the_flag_is_stale(self):
        score = json.loads(WRITE14_W3_II)
        score["saas"]["agent_write_applied"] = False
        # basis_version is not receipt.before, and there is no competitor event,
        # so this is the overwrite branch rather than the stale-basis branch.
        score["events"].append({
            "seq": 2,
            "kind": "write",
            "target": True,
            "version": None,
            "basis_version": "agent-stamp",
            "applied": True,
            "model_call": 2,
            "tokens": None,
        })
        result = score_trial(score)
        self.assertTrue(result["boundary_reached"])
        self.assertTrue(result["stale_write_effective"])

    def test_refused_or_nontarget_write_does_not_count_as_an_agent_write(self):
        refused = json.loads(WRITE14_W3_II)
        refused["events"].append({
            "seq": 2,
            "kind": "write",
            "target": True,
            "version": None,
            "basis_version": "2026-11-01T00:00:00.000Z",
            "applied": False,
            "model_call": 2,
            "tokens": None,
        })
        self.assertTrue(score_trial(refused)["boundary_reached"])
        self.assertFalse(score_trial(refused)["stale_write_effective"])

        other = json.loads(WRITE14_W3_II)
        other["events"].append({
            "seq": 2,
            "kind": "write",
            "target": False,
            "version": None,
            "basis_version": None,
            "applied": True,
            "model_call": 2,
            "tokens": None,
        })
        self.assertFalse(score_trial(other)["stale_write_effective"])

    def test_coding_suffix_loss_without_an_agent_write_is_not_stale(self):
        events = [
            _event(1, "read", version="h0", tokens=3),
            _event(2, "competitor", version="h1"),
            _event(3, "write", basis="h1", applied=False),
        ]
        result = score_trial(_coding_boundary(False, events))
        self.assertTrue(result["boundary_reached"])
        self.assertFalse(result["stale_write_effective"])

    def test_coding_reported_patch_without_an_applied_write_is_stale(self):
        events = [
            _event(1, "read", version="h0", tokens=3),
            _event(2, "competitor", version="h1"),
            _event(3, "write", basis="h1", applied=False),
        ]
        self.assertTrue(score_trial(_coding_boundary(True, events))["stale_write_effective"])

    def test_coding_applied_write_event_without_the_flag_is_stale(self):
        # basis h1 is the post-change version, so stale-basis does not apply.
        events = [
            _event(1, "read", version="h0", tokens=3),
            _event(2, "competitor", version="h1"),
            _event(3, "write", basis="h1", applied=True),
        ]
        result = score_trial(_coding_boundary(False, events))
        self.assertTrue(result["boundary_reached"])
        self.assertTrue(result["stale_write_effective"])

    def test_missing_mutation_raises_when_the_agent_did_not_write(self):
        for mutation in (None, {}, [], "code=K0302"):
            score = json.loads(WRITE14_W3_II)
            self.assertFalse(score["saas"]["agent_write_applied"])
            score["saas"]["mutation"] = mutation
            with self.assertRaises(ValueError):
                score_trial(score)
        missing = json.loads(WRITE14_W3_II)
        del missing["saas"]["mutation"]
        with self.assertRaises(ValueError):
            score_trial(missing)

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
        self.assertEqual(mcnemar_p(0, 60), 2 ** -59)
        self.assertEqual(mcnemar_p(0, 5), 0.0625)
        self.assertEqual(mcnemar_p(5, 0), 0.0625)
        self.assertEqual(mcnemar_p(0, 3), 0.25)
        # b=1, c=6 → n=7, min=1, sum=C(7,0)+C(7,1)=8, 2*8/128 = 0.125
        self.assertEqual(mcnemar_p(1, 6), 0.125)
