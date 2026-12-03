"""Offline tests for materializing Forge fixtures and their runner entries.

A small fake Forge checkout stands in for the real one. Baseline collection
runs the real grader with this interpreter instead of Docker.
"""
import copy
import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
RUNNER = HERE.parents[1]
sys.path.insert(0, str(HERE))
import forge_fixtures as ff  # noqa: E402

SOURCE = "def add(a, b):\n    return a - b\n"
PUBLIC = "import unittest\nfrom calc import add\n\n\nclass PublicSmoke(unittest.TestCase):\n    def test_zero(self):\n        self.assertEqual(add(0, 0), 0)\n"
TARGET = textwrap.dedent('''\
    import unittest

    import calc


    class Targets(unittest.TestCase):
        def test_sum(self):
            self.assertEqual(calc.add(2, 3), 5)

        def test_double(self):
            self.assertEqual(calc.add(2, 2), 4)
    ''')
PATCH = "--- a/calc.py\n+++ b/calc.py\n@@ -1,2 +1,2 @@\n def add(a, b):\n-    return a - b\n+    return a + b\n"


def sha(data):
    return hashlib.sha256(data if isinstance(data, bytes) else data.encode()).hexdigest()


def local_collect(image, workspace, trusted):
    proc = subprocess.run([sys.executable, "-I", "-B", str(trusted / "grade.py"), "collect", "--workspace", str(workspace)],
                          capture_output=True, text=True, timeout=60)
    return ff.completion(proc.stdout, proc.returncode)


class Materialize(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="hfdev-b3-2-fixtures-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.forge = self.root / "forge"
        self.private = self.root / "data/forge-private"
        self.deploy = self.root / "deploy"
        (self.root / "data").mkdir()
        # Like ~/Desktop/holdfast-data: a default ACL that new directories inherit.
        subprocess.run(["/usr/bin/setfacl", "-d", "-m", f"u::rwx,g::r-x,o::r-x,u:{os.getuid()}:r-x", str(self.root / "data")], check=True)
        (self.deploy / "sources").mkdir(parents=True)
        tasks = []
        for task_id, split in (("toy-dev", "dev"), ("toy-held", "heldout")):
            fixture = self.forge / "evals/fixtures" / task_id
            (fixture / "tests").mkdir(parents=True)
            (fixture / "calc.py").write_text(SOURCE)
            (fixture / "tests/test_public.py").write_text(PUBLIC)
            spec = {"task_id": task_id, "target_source": TARGET, "target_test_count": 2, "reference_patch": PATCH,
                    "author_note": "toy"}
            raw = json.dumps(spec).encode()
            private = self.forge / ".forge/private-evals"
            private.mkdir(parents=True, exist_ok=True)
            (private / f"{task_id}.json").write_bytes(raw)
            tasks.append({"task_id": task_id, "split": split, "fixture_dir": f"fixtures/{task_id}",
                          "file_hashes": {"calc.py": sha(SOURCE), "tests/test_public.py": sha(PUBLIC)},
                          "allowed_patch_paths": ["calc.py"], "private_spec_sha256": sha(raw)})
        manifest = json.dumps({"version": "toy", "tasks": tasks}).encode()
        (self.forge / "evals/manifest.json").write_bytes(manifest)
        self.config = json.loads((RUNNER / "configs/forge-fixtures.json").read_text())
        self.config["forge"]["manifest_sha256"] = sha(manifest)
        self.config["tasks"] = [{"task_id": t["task_id"], "split": t["split"], "source_id": "forge-" + t["task_id"],
                                 "profile_id": "forge-" + t["task_id"]} for t in tasks]
        self.config_path = self.root / "config.json"
        self.config_path.write_text(json.dumps(self.config))

    def layout(self, **changes):
        base = dict(config=self.config_path, forge=self.forge, private=self.private, deploy=self.deploy,
                    collect=local_collect, verify_commit=False)
        base.update(changes)
        return ff.Layout(**base)

    def test_materialize_writes_sources_trusted_dirs_and_gold_trees(self):
        index = ff.materialize(self.layout())
        self.assertEqual(stat.S_IMODE(self.private.stat().st_mode), 0o700)
        self.assertTrue(set(os.listxattr(self.root / "data")) & {"system.posix_acl_default"})
        for path in (self.private, self.private / "tests", self.private / "gold", self.private / "index.json"):
            self.assertFalse(set(os.listxattr(path)) & {"system.posix_acl_access", "system.posix_acl_default"}, path)
        for task_id in ("toy-dev", "toy-held"):
            source = self.deploy / "sources/forge" / task_id
            self.assertEqual((source / "calc.py").read_text(), SOURCE)
            trusted = self.private / "tests" / task_id
            self.assertEqual(stat.S_IMODE(trusted.stat().st_mode), 0o755)
            self.assertEqual((trusted / "grade.py").read_bytes(), (HERE / "grade.py").read_bytes())
            self.assertEqual((trusted / "target_test.py").read_text(), TARGET)
            for name in ("grade.py", "target_test.py", "task.json", "baseline.json"):
                self.assertEqual(stat.S_IMODE((trusted / name).stat().st_mode), 0o644)
            self.assertEqual(json.loads((trusted / "baseline.json").read_text()),
                             {"public": ["test_public.PublicSmoke.test_zero"],
                              "target": ["target_test.Targets.test_double", "target_test.Targets.test_sum"]})
            task = json.loads((trusted / "task.json").read_text())
            self.assertEqual(task["allowed_patch_paths"], ["calc.py"])
            self.assertEqual(task["target_test_count"], 2)
            gold = self.private / "gold" / task_id
            self.assertEqual((gold / "tree/calc.py").read_text(), "def add(a, b):\n    return a + b\n")
            self.assertEqual(json.loads((gold / "changes.json").read_text()),
                             [{"path": "calc.py", "before_sha256": sha(SOURCE), "after_sha256": sha("def add(a, b):\n    return a + b\n")}])
            entry = index["tasks"][task_id]
            self.assertEqual(entry["source_tree_sha256"], ff.runner_tree_hash(source))
            self.assertEqual(entry["baseline"], {"public": 1, "target": 2})
        self.assertEqual(ff.check(self.layout()), [])

    def test_rerun_is_idempotent_and_a_changed_grader_archives_the_old_directory(self):
        ff.materialize(self.layout())
        ff.materialize(self.layout())
        self.assertFalse((self.private / "archive").exists())
        grader = self.root / "grade.py"
        grader.write_bytes((HERE / "grade.py").read_bytes() + b"\n# changed\n")
        ff.materialize(self.layout(grader=grader))
        archived = sorted((self.private / "archive").glob("*/tests/toy-dev/grade.py"))
        self.assertEqual(len(archived), 1)
        self.assertEqual(archived[0].read_bytes(), (HERE / "grade.py").read_bytes())
        self.assertEqual(ff.check(self.layout(grader=grader)), [])
        self.assertIn("grader", " ".join(ff.check(self.layout())))

    def test_check_reports_tampering(self):
        ff.materialize(self.layout())
        (self.private / "tests/toy-held/target_test.py").write_text(TARGET + "# edited\n")
        (self.deploy / "sources/forge/toy-dev/calc.py").write_text(SOURCE + "# edited\n")
        problems = " ".join(ff.check(self.layout()))
        self.assertIn("toy-held trusted directory changed", problems)
        self.assertIn("toy-dev source changed", problems)

    def test_check_reports_a_private_root_that_is_no_longer_owner_only(self):
        ff.materialize(self.layout())
        self.assertEqual(ff.check(self.layout()), [])
        os.chmod(self.private, 0o750)
        self.assertIn("private root is not owner-only", ff.check(self.layout()))
        os.chmod(self.private, 0o700)
        self.assertEqual(ff.check(self.layout()), [])
        # An access ACL whose mask keeps the mode bits at 0700 is still reported.
        subprocess.run(["/usr/bin/setfacl", "-m", f"u:{os.getuid()}:r-x,m::---", str(self.private)], check=True)
        self.assertEqual(stat.S_IMODE(self.private.lstat().st_mode), 0o700)
        self.assertIn("private root is not owner-only", ff.check(self.layout()))

    def test_check_without_materialization_names_the_command(self):
        problems = ff.check(self.layout())
        self.assertEqual(len(problems), 1)
        self.assertIn("forge_fixtures.py materialize", problems[0])

    def refuses(self, message, **changes):
        with self.assertRaises(SystemExit) as raised:
            ff.materialize(self.layout(**changes))
        self.assertIn(message, str(raised.exception))
        self.assertFalse((self.private / "index.json").exists())

    def test_refuses_a_different_manifest(self):
        manifest = self.forge / "evals/manifest.json"
        manifest.write_bytes(manifest.read_bytes() + b"\n")
        self.refuses("manifest sha256")

    def test_refuses_a_changed_fixture_file(self):
        (self.forge / "evals/fixtures/toy-held/calc.py").write_text(SOURCE + "\n")
        self.refuses("toy-held fixture differs from the manifest")

    def test_refuses_an_extra_fixture_file(self):
        (self.forge / "evals/fixtures/toy-dev/extra.py").write_text("x = 1\n")
        self.refuses("toy-dev fixture differs from the manifest")

    def test_refuses_a_changed_private_spec(self):
        path = self.forge / ".forge/private-evals/toy-dev.json"
        path.write_bytes(path.read_bytes() + b" ")
        self.refuses("toy-dev private spec differs from the manifest")

    def test_refuses_a_reference_patch_outside_the_allowed_paths(self):
        manifest = self.forge / "evals/manifest.json"
        doc = json.loads(manifest.read_text())
        doc["tasks"][0]["allowed_patch_paths"] = ["other.py"]
        manifest.write_text(json.dumps(doc))
        self.config["forge"]["manifest_sha256"] = sha(manifest.read_bytes())
        self.config_path.write_text(json.dumps(self.config))
        self.refuses("toy-dev reference patch changes paths outside allowed_patch_paths")

    def test_refuses_a_target_count_that_does_not_match_the_collection(self):
        def short(image, workspace, trusted):
            record = local_collect(image, workspace, trusted)
            record["suites"]["target"]["collected"] = record["suites"]["target"]["collected"][:1]
            return record
        self.refuses("toy-dev gold collection", collect=short)

    def test_refuses_a_config_task_list_that_differs_from_the_manifest(self):
        self.config["tasks"] = self.config["tasks"][:1]
        self.config_path.write_text(json.dumps(self.config))
        self.refuses("task list differs")


class RunnerEntries(unittest.TestCase):
    def test_committed_config_covers_thirty_pinned_fixtures(self):
        config = ff.load_config(RUNNER / "configs/forge-fixtures.json")
        splits = [task["split"] for task in config["tasks"]]
        self.assertEqual((len(splits), splits.count("dev"), splits.count("heldout")), (30, 10, 20))
        sources, profiles = ff.runner_entries(config, Path("/deploy"), Path("/private"))
        self.assertEqual(len(sources), 30)
        self.assertEqual(sorted(sources), sorted(profiles))
        for task in config["tasks"]:
            profile = profiles[task["profile_id"]]
            self.assertEqual(sources[task["source_id"]], "/deploy/sources/forge/" + task["task_id"])
            self.assertEqual(profile["id"], task["profile_id"])
            self.assertRegex(profile["image"], r"^hfdev-forge-runner@sha256:[0-9a-f]{64}$")
            self.assertEqual(profile["trusted_tests_dir"], "/private/tests/" + task["task_id"])
            self.assertEqual(profile["target_command"][-2:], ["/holdfast-tests/grade.py", "target"])
            self.assertEqual(profile["verify_command"][-2:], ["/holdfast-tests/grade.py", "public"])
            self.assertNotIn(profile["user"].split(":")[0], ("0", "root"))
            for key in ("memory_bytes", "workspace_quota_bytes", "cpus", "pids"):
                self.assertGreater(profile[key], 0)

    def test_config_validation_rejects_unpinned_images_and_bad_ids(self):
        config = json.loads((RUNNER / "configs/forge-fixtures.json").read_text())
        for mutate in (lambda c: c["image"].update(reference="hfdev-forge-runner:20261202"),
                       lambda c: c["tasks"][0].update(source_id="clamp"),
                       lambda c: c["tasks"].append(dict(c["tasks"][0])),
                       lambda c: c["tasks"][1].update(task_id="bad id")):
            broken = copy.deepcopy(config)
            mutate(broken)
            with self.subTest(mutate), self.assertRaises(SystemExit):
                ff.validate_config(broken)

    def test_tree_hash_matches_the_runner(self):
        # Deployment digest of runner/testdata/repairs/clamp/source, as read by the Go runner.
        self.assertEqual(ff.runner_tree_hash(RUNNER / "testdata/repairs/clamp/source"),
                         "66ee6f4ae415b0735c6eb4d0645f5a8d72d33e7946d0219e319aa9158a375659")

    def test_completion_requires_exactly_one_record(self):
        line = ff.MARKER + json.dumps({"exit_code": 0, "verdict": "collected"})
        self.assertEqual(ff.completion("noise\n" + line + "\n", 0)["verdict"], "collected")
        for stdout, code in (("", 0), (line + "\n" + line, 0), (line, 2)):
            with self.subTest(stdout=stdout, code=code), self.assertRaises(SystemExit):
                ff.completion(stdout, code)


if __name__ == "__main__":
    unittest.main()
