"""Re-derive coding-tasks.json from the public Forge manifest and deployed sources."""
import hashlib
import json
import unittest
from pathlib import Path

MANIFEST = Path("/home/postedism/Desktop/mini claude code/forge/evals/manifest.json")
SOURCES = Path("/home/postedism/Desktop/holdfast-data/runner-deploy/sources/forge")
CATALOG = Path(__file__).resolve().parents[1] / "coding-tasks.json"

SUFFIX = (
    "\n# Concurrent edit (write-staleness study): appended by another writer.\n"
    "# This comment does not change behavior.\n"
)

EXPECTED = [
    ("utf8-stream", "registered", 1),
    ("sse-data-lines", "registered", 1),
    ("interleaved-tools", "registered", 1),
    ("cached-billing", "registered", 1),
    ("workspace-prefix", "registered", 2),
    ("content-cache", "registered", 2),
    ("cursor-ties", "registered", 2),
    ("lease-fence", "registered", 2),
    ("window-admission", "dry-run", None),
    ("retry-header", "dry-run", None),
]


def _sha256(data):
    return hashlib.sha256(data).hexdigest()


class CodingTasksTests(unittest.TestCase):
    def test_catalog_matches_manifest_and_sources(self):
        if not MANIFEST.is_file() or not SOURCES.is_dir():
            self.skipTest(
                "public Forge manifest or runner-deploy sources are not present; "
                "coding-tasks.json was not re-derived"
            )
        self.assertTrue(CATALOG.is_file(), "bench/write-staleness/coding-tasks.json is missing")
        catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
        manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        by_id = {task["task_id"]: task for task in manifest["tasks"]}

        self.assertEqual(catalog["suffix"], SUFFIX)
        self.assertEqual(catalog["suffix_sha256"], _sha256(SUFFIX.encode("utf-8")))
        self.assertEqual(len(catalog["tasks"]), 10)
        found = {task["task_id"]: task for task in catalog["tasks"]}
        self.assertEqual(list(found), [task_id for task_id, _, _ in EXPECTED])

        for task_id, population, partition in EXPECTED:
            public = by_id[task_id]
            paths = public["allowed_patch_paths"]
            self.assertEqual(len(paths), 1, task_id)
            rel = paths[0]
            source = SOURCES / task_id / rel
            self.assertTrue(source.is_file(), f"missing source {source}")
            original = source.read_bytes()
            original_sha = _sha256(original)
            manifest_sha = (public.get("file_hashes") or {}).get(rel)
            self.assertEqual(
                original_sha,
                manifest_sha,
                f"{task_id} {rel}: source sha256 does not match manifest file_hashes",
            )
            entry = found[task_id]
            self.assertEqual(entry["population"], population)
            self.assertEqual(entry["partition"], partition)
            self.assertEqual(entry["path"], rel)
            self.assertEqual(entry["original_sha256"], original_sha)
            self.assertEqual(entry["raced_sha256"], _sha256(original + SUFFIX.encode("utf-8")))
