"""E0-E3 differ from the previous profile only by their named feature (contract B3.3d item 1).

The profiles live in bench/coding/profiles (amendment 2026-12-05T04:20:00Z). These
tests read the four files and compare them field by field.
"""
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PROFILES = ROOT / "bench" / "coding" / "profiles"
RUNTIME_FIELDS = {"name", "hooks", "context", "offload", "subagents", "skills", "toolLoading",
                  "systemPrompt", "promptLayout", "budget"}


def load(name):
    return json.loads((PROFILES / f"{name}.json").read_text(encoding="utf-8"))


def without(profile, *keys):
    return {key: value for key, value in profile.items() if key not in keys}


class AblationProfileTests(unittest.TestCase):
    def setUp(self):
        self.p = {name: load(name) for name in ("E0", "E1", "E2", "E3")}

    def test_four_files_and_nothing_else(self):
        self.assertEqual(sorted(path.name for path in PROFILES.glob("*.json")), ["E0.json", "E1.json", "E2.json", "E3.json"])
        self.assertEqual(sorted(path.name for path in (ROOT / "harness" / "profiles").glob("E*.json")), [])
        for name, profile in self.p.items():
            with self.subTest(name=name):
                self.assertEqual(profile["name"], name)
                expected = RUNTIME_FIELDS | ({"reviewer"} if name == "E3" else set())
                self.assertEqual(set(profile), expected)

    def test_e0_is_the_kernel_with_coding_tools_only(self):
        e0 = self.p["E0"]
        self.assertEqual(e0["hooks"], ["coding-command-approval"])
        self.assertEqual(e0["context"], "none")
        self.assertIs(e0["offload"], False)
        self.assertIs(e0["subagents"], False)
        self.assertIs(e0["skills"], False)
        self.assertEqual(e0["toolLoading"], "eager")
        self.assertIs(e0["systemPrompt"], False)
        self.assertNotIn("evidence-stale-view", e0["hooks"])

    def test_root_budget_is_60_model_and_120_tool_calls_in_every_profile(self):
        for name, profile in self.p.items():
            with self.subTest(name=name):
                self.assertEqual(profile["budget"], {"modelCalls": 60, "toolCalls": 120})

    def test_e1_adds_only_evidence_refresh_and_the_stale_view(self):
        e0, e1 = self.p["E0"], self.p["E1"]
        self.assertEqual(e1["hooks"], e0["hooks"] + ["evidence-stale-view"])
        self.assertEqual(without(e1, "name", "hooks"), without(e0, "name", "hooks"))

    def test_e2_adds_only_compaction(self):
        e1, e2 = self.p["E1"], self.p["E2"]
        self.assertEqual((e1["context"], e2["context"]), ("none", "compact"))
        self.assertEqual(without(e2, "name", "context"), without(e1, "name", "context"))

    def test_e3_adds_only_the_reviewer_subagent(self):
        e2, e3 = self.p["E2"], self.p["E3"]
        self.assertEqual((e2["subagents"], e3["subagents"]), (False, True))
        self.assertEqual(without(e3, "name", "subagents", "reviewer"), without(e2, "name", "subagents"))
        reviewer = e3["reviewer"]
        self.assertEqual(set(reviewer), {"agent", "budget", "maxInvocations"})
        self.assertEqual(reviewer["agent"], "workloads/coding/agents/reviewer.md")
        self.assertTrue((ROOT / reviewer["agent"]).is_file())
        self.assertEqual(set(reviewer["budget"]), {"modelCalls", "toolCalls"})
        for value in (reviewer["budget"]["modelCalls"], reviewer["budget"]["toolCalls"], reviewer["maxInvocations"]):
            self.assertIsInstance(value, int)
            self.assertGreater(value, 0)

    def test_reviewer_budget_matches_the_agent_definition_steps(self):
        text = (ROOT / self.p["E3"]["reviewer"]["agent"]).read_text(encoding="utf-8")
        front = text.split("---")[1]
        steps = [line.split(":", 1)[1].strip() for line in front.splitlines() if line.startswith("maxSteps:")]
        self.assertEqual(steps, [str(self.p["E3"]["reviewer"]["budget"]["modelCalls"])])
        tools = [line.split(":", 1)[1].strip() for line in front.splitlines() if line.startswith("tools:")]
        self.assertEqual(tools, ["[list_files, read_file, search_code, get_diff]"])


if __name__ == "__main__":
    unittest.main()
