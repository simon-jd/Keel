import json
import sys
import tempfile
import unittest
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from campaign import Campaign, digest, make_schedule, persist


class CampaignTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.c = Campaign(self.root, str(uuid.uuid4()))
        self.schedule = make_schedule(self.c.id)
        self.occupied = {"slot-1": "external-before"}
        self.c.start(
            {"id": self.c.id, "schedule": self.schedule, "occupied": self.occupied}
        )
        self.close_args = {
            "normal_ready": True,
            "outstanding": [],
            "exported": True,
            "measurement_ok": True,
            "failures": [],
        }

    def test_coordinates_and_identities_are_fixed_before_any_effect(self):
        self.assertEqual(len(self.schedule), 30)
        for key in ("run_id", "operation_id", "workspace", "receiver", "assignment"):
            self.assertEqual(len({r[key] for r in self.schedule}), 30)
        self.assertEqual(make_schedule(self.c.id), self.schedule)
        for path in [
            self.c.pointer,
            self.c.dir / "manifest.json",
            self.c.dir / "state.json",
        ]:
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_unreleased_or_unverified_resources_retain_pointer(self):
        for changes in (
            {"normal_ready": False},
            {"exported": False},
            {"outstanding": ["bound-workspace"]},
        ):
            with (
                self.subTest(changes=changes),
                self.assertRaisesRegex(RuntimeError, "incomplete"),
            ):
                self.c.close(
                    final_occupancy=self.occupied, **{**self.close_args, **changes}
                )
            self.assertEqual(Campaign.active(self.root).id, self.c.id)
            self.assertFalse((self.c.dir / "terminal.json").exists())

    def test_foreign_replacement_archives_failure_even_with_full_count(self):
        self.c.update(completed=list(range(30)))
        result = self.c.close(
            final_occupancy={"slot-1": "external-after"}, **self.close_args
        )
        self.assertTrue(result["foreign_change"])
        self.assertEqual(result["state"], "closed_failed")
        self.assertEqual(result["schedule"], self.schedule)
        self.assertIsNone(Campaign.active(self.root))
        replacement = Campaign(self.root, str(uuid.uuid4()))
        replacement.start(
            {
                "id": replacement.id,
                "occupied": {"slot-1": "external-after"},
                "schedule": make_schedule(replacement.id),
            }
        )
        self.assertEqual(Campaign.active(self.root).id, replacement.id)

    def test_restart_at_terminal_archive_preserves_original_bytes(self):
        pointer = self.c.pointer.read_bytes()
        self.c.update(completed=list(range(30)))
        self.c.close(final_occupancy=self.occupied, **self.close_args)
        before = digest(self.c.dir / "terminal.json")
        persist(self.c.pointer, json.loads(pointer), immutable=True)
        recovered = Campaign.active(self.root)
        self.assertEqual(
            recovered.close(final_occupancy=self.occupied, **self.close_args)["state"],
            "closed_passed",
        )
        self.assertEqual(before, digest(self.c.dir / "terminal.json"))
        self.assertIsNone(Campaign.active(self.root))

    def test_failed_trial_cannot_be_promoted_on_repair(self):
        self.c.close(final_occupancy=self.occupied, **self.close_args)
        self.c.update(completed=list(range(30)))
        retry = self.c.close(final_occupancy=self.occupied, **self.close_args)
        self.assertEqual(retry["state"], "closed_failed")
