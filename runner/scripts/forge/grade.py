"""Trusted grader for one Forge fixture. Mounted read-only at /holdfast-tests.

The runner's verify operation runs this file in the pinned image on a clean,
read-only candidate at /workspace:

    python -I -B /holdfast-tests/grade.py target|public

`target` runs the trusted target tests from this directory and the fixture's
public tests from the candidate. `public` runs only the public tests. `collect`
lists both suites without running them; the operator uses it once to record the
baseline test identities. Completion follows Forge's verifier: exactly one
completion line, every collected test executed, no failures, errors, skips,
expected failures or unexpected successes, and the same test identities as the
baseline. A changed test identity, an incomplete run or a change outside the
task's allowed paths makes the result unverified rather than failed.

The line `HOLDFAST_TEST_COMPLETION=<json>` is the only output on stdout. Test
output and anything the candidate prints go to stderr. Exit codes: 0 verified,
1 failed, 2 unverified, 64 usage. Candidate code runs in this interpreter, so
this guards against mistakes and accidental contamination, not against code
that deliberately attacks the grader process.
"""
import contextlib
import hashlib
import json
import os
import sys
import unittest
from pathlib import Path

MARKER = "HOLDFAST_TEST_COMPLETION="
EXIT = {"verified": 0, "failed": 1, "unverified": 2, "collected": 0}
COUNTS = ("failures", "errors", "skipped", "expected_failures", "unexpected_successes")
SUITES = {"target": ("target", "public"), "public": ("public",), "collect": ("target", "public")}
# The runner never publishes these directories into a candidate (readTree skips them).
IGNORED_DIRS = {".git", ".venv", "__pycache__", ".pytest_cache"}


def ids(suite):
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from ids(test)
        else:
            yield test.id()


def load(kind, trusted, workspace):
    loader = unittest.TestLoader()
    if kind == "target":
        start, pattern = trusted, "target_test.py"
    else:
        start, pattern = workspace / "tests", "test_public.py"
    if not start.is_dir():
        return unittest.TestSuite()
    try:
        suite = loader.discover(str(start), pattern=pattern, top_level_dir=str(start))
    except Exception as error:  # noqa: BLE001 -- any loader failure is recorded as a changed identity.
        print(f"cannot load {kind} tests: {error!r}", file=sys.stderr)
        return unittest.TestSuite()
    for failure in loader.errors:
        print(failure, file=sys.stderr)
    return suite


def run(suite, execute):
    report = {"collected": list(ids(suite)), "executed": []}
    report.update({key: 0 for key in COUNTS})
    if not execute:
        return report

    class Recording(unittest.TextTestResult):
        def startTest(self, test):
            report["executed"].append(test.id())
            super().startTest(test)

    result = unittest.TextTestRunner(stream=sys.stderr, verbosity=2, resultclass=Recording).run(suite)
    report.update(failures=len(result.failures), errors=len(result.errors), skipped=len(result.skipped),
                  expected_failures=len(result.expectedFailures), unexpected_successes=len(result.unexpectedSuccesses))
    return report


def tree(workspace, task):
    pristine = {item["path"]: item["sha256"] for item in task["files"]}
    current = {}
    for folder, dirs, files in os.walk(workspace, followlinks=False):
        dirs[:] = sorted(d for d in dirs if d not in IGNORED_DIRS or os.path.islink(os.path.join(folder, d)))
        for name in [*files, *(d for d in dirs if os.path.islink(os.path.join(folder, d)))]:
            if name.startswith(".forge-"):
                continue  # runner-private markers, never part of a published candidate
            path = Path(folder) / name
            rel = path.relative_to(workspace).as_posix()
            if path.is_symlink() or not path.is_file():
                current[rel] = "not-a-regular-file"
            else:
                current[rel] = hashlib.sha256(path.read_bytes()).hexdigest()
    changed = sorted(p for p in pristine.keys() | current.keys() if pristine.get(p) != current.get(p))
    allowed = set(task["allowed_patch_paths"])
    return {"changed": changed, "outside_allowed": [p for p in changed if p not in allowed]}


def judge(mode, suites, baseline, files):
    """Return (verdict, reasons). Shared rules for the target and public modes."""
    reasons = []
    if files["outside_allowed"]:
        reasons.append("changed_outside_allowed_paths")
    failed = False
    for kind in SUITES[mode]:
        suite = suites.get(kind)
        if suite is None:
            reasons.append("suite_missing")
            continue
        if sorted(suite["collected"]) != sorted(baseline[kind]):
            reasons.append("test_ids_changed")
        if sorted(suite["collected"]) != sorted(suite["executed"]):
            reasons.append("collected_not_executed")
        if suite["skipped"] or suite["expected_failures"] or suite["unexpected_successes"]:
            reasons.append("tests_skipped_or_expected")
        failed = failed or bool(suite["failures"] or suite["errors"])
    reasons = sorted(set(reasons))
    if reasons:
        return "unverified", reasons
    return ("failed" if failed else "verified"), []


def main(argv):
    if len(argv) not in (1, 3) or argv[0] not in SUITES or (len(argv) == 3 and argv[1] != "--workspace"):
        print("usage: grade.py target|public|collect [--workspace DIR]", file=sys.stderr)
        return 64
    mode = argv[0]
    trusted = Path(__file__).resolve().parent
    workspace = Path(argv[2] if len(argv) == 3 else "/workspace")
    task = json.loads((trusted / "task.json").read_text())
    record = {"version": 1, "task_id": task["task_id"], "mode": mode, "suites": {}}
    out = sys.stdout
    sys.path.insert(0, str(workspace))
    # Candidate prints and unittest output never reach the completion stream.
    with contextlib.redirect_stdout(sys.stderr):
        record["tree"] = tree(workspace, task)
        for kind in SUITES[mode]:
            record["suites"][kind] = run(load(kind, trusted, workspace), mode != "collect")
    if mode == "collect":
        target = record["suites"]["target"]["collected"]
        reasons = [] if len(target) == task["target_test_count"] == len(set(target)) else ["target_count_mismatch"]
        verdict = "unverified" if reasons else "collected"
    else:
        baseline = json.loads((trusted / "baseline.json").read_text())
        verdict, reasons = judge(mode, record["suites"], baseline, record["tree"])
    record.update(verdict=verdict, reasons=reasons, exit_code=EXIT[verdict])
    sys.stderr.flush()
    out.write("\n" + MARKER + json.dumps(record, sort_keys=True, separators=(",", ":")) + "\n")
    out.flush()
    return record["exit_code"]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
