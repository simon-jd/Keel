"""Materialize Forge's 30 fixtures for the deployment runner.

    /usr/bin/python3 -IB runner/scripts/forge/forge_fixtures.py materialize
    /usr/bin/python3 -IB runner/scripts/forge/forge_fixtures.py check

`materialize` reads the pinned Forge manifest, checks every fixture and private
spec against it, and writes:
- the public fixture sources to <deploy>/sources/forge/<task>;
- one trusted test directory per task to <private>/tests/<task> (grade.py, the
  hidden target tests, task.json and baseline.json), mounted read-only at
  /holdfast-tests by the task's runner profile;
- the reference fix to <private>/gold/<task> for requalification.
The private root stays owner-only and outside git: it holds content derived
from the held-out tasks. Baseline test identities come from the grader's
`collect` mode in the pinned image, run once on the reference fix and once on
the original snapshot. `check` confirms the deployed copies still match the
index. deploy-config.py refuses to write runner entries until it passes.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

HERE = Path(__file__).resolve().parent
RUNNER = HERE.parents[1]
HOME = Path.home()
CONFIG = RUNNER / "configs/forge-fixtures.json"
FORGE = HOME / "Desktop/mini claude code/forge"
PRIVATE = HOME / "Desktop/holdfast-data/forge-private"
DEPLOY = HOME / "Desktop/holdfast-data/runner-deploy"
MARKER = "HOLDFAST_TEST_COMPLETION="
ID = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
HEX = re.compile(r"^[0-9a-f]{64}$")
IMAGE = re.compile(r"^[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$")
IGNORED_DIRS = {".git", ".venv", "__pycache__", ".pytest_cache"}
ACL_ATTRS = ("system.posix_acl_default", "system.posix_acl_access")


def fail(message):
    raise SystemExit(message)


def sha256(data: bytes | str) -> str:
    return hashlib.sha256(data.encode() if isinstance(data, str) else data).hexdigest()


def validate_config(config: dict) -> dict:
    try:
        forge, image, profile, tasks = config["forge"], config["image"], config["profile"], config["tasks"]
        if config["schema"] != 1 or not HEX.match(forge["manifest_sha256"]) or not re.match(r"^[0-9a-f]{40}$", forge["commit"]):
            fail("forge-fixtures config: bad schema or Forge pin")
        if not IMAGE.match(image["reference"]):
            fail("forge-fixtures config: the image must be pinned by @sha256")
        if profile["user"].split(":")[0] in ("0", "root") or not all(
                type(profile[key]) in (int, float) and profile[key] > 0 for key in ("memory_bytes", "workspace_quota_bytes", "cpus", "pids")):
            fail("forge-fixtures config: unconstrained profile")
        for key, mode in (("verify_command", "public"), ("target_command", "target")):
            if profile[key] != ["python", "-I", "-B", "/holdfast-tests/grade.py", mode]:
                fail(f"forge-fixtures config: {key} must run the trusted grader in {mode} mode")
        seen = set()
        for task in tasks:
            task_id = task["task_id"]
            if not ID.match(task_id) or task_id in seen or task["split"] not in ("dev", "heldout"):
                fail(f"forge-fixtures config: bad or duplicate task {task_id!r}")
            if task["source_id"] != "forge-" + task_id or task["profile_id"] != "forge-" + task_id:
                fail(f"forge-fixtures config: {task_id} must use source and profile forge-{task_id}")
            seen.add(task_id)
    except (KeyError, TypeError, AttributeError) as error:
        fail(f"forge-fixtures config: malformed ({error!r})")
    return config


def load_config(path: Path = CONFIG) -> dict:
    return validate_config(json.loads(Path(path).read_text()))


def runner_entries(config: dict, deploy: Path, private: Path) -> tuple[dict, dict]:
    """Runner `sources` and `profiles` entries for every configured fixture."""
    sources, profiles = {}, {}
    base = config["profile"]
    for task in config["tasks"]:
        sources[task["source_id"]] = str(deploy / "sources/forge" / task["task_id"])
        profiles[task["profile_id"]] = {
            "id": task["profile_id"], "image": config["image"]["reference"], "user": base["user"],
            "memory_bytes": base["memory_bytes"], "workspace_quota_bytes": base["workspace_quota_bytes"],
            "cpus": base["cpus"], "pids": base["pids"], "verify_command": list(base["verify_command"]),
            "target_command": list(base["target_command"]), "trusted_tests_dir": str(private / "tests" / task["task_id"]),
        }
    return sources, profiles


def walk_files(directory: Path):
    for folder, dirs, files in os.walk(directory, followlinks=False):
        for name in list(dirs):
            if (Path(folder) / name).is_symlink():
                fail(f"symlink in tree: {Path(folder) / name}")
        dirs[:] = sorted(d for d in dirs if d not in IGNORED_DIRS)
        for name in sorted(files):
            yield Path(folder) / name


def runner_tree_hash(directory: Path) -> str:
    """The Go runner's treeHash of a source directory (internal/runner/files.go)."""
    records = {}
    for path in walk_files(directory):
        if path.name.startswith(".forge-"):
            continue
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode):
            fail(f"nonregular file in tree: {path}")
        records[path.relative_to(directory).as_posix()] = (sha256(path.read_bytes()), bool(info.st_mode & 0o111))
    digest = hashlib.sha256()
    for name in sorted(records, key=lambda n: n.encode()):
        file_sha, executable = records[name]
        digest.update(f"{len(name.encode())}:{name}:{file_sha}:{'true' if executable else 'false'}\n".encode())
    return digest.hexdigest()


def dir_digest(directory: Path) -> str:
    """Content, names and modes of every entry, so permission drift is visible too."""
    digest = hashlib.sha256(f"/:{stat.S_IMODE(directory.lstat().st_mode):o}\n".encode())
    for folder, dirs, files in os.walk(directory, followlinks=False):
        dirs.sort()
        for name in sorted(dirs + files):
            path = Path(folder) / name
            info = path.lstat()
            rel = path.relative_to(directory).as_posix()
            if stat.S_ISDIR(info.st_mode):
                digest.update(f"{rel}/:{stat.S_IMODE(info.st_mode):o}\n".encode())
            elif stat.S_ISREG(info.st_mode):
                digest.update(f"{rel}:{stat.S_IMODE(info.st_mode):o}:{sha256(path.read_bytes())}\n".encode())
            else:
                digest.update(f"{rel}:nonregular\n".encode())
    return digest.hexdigest()


def strip_acl(path: Path) -> None:
    for name in ACL_ATTRS:
        try:
            os.removexattr(path, name, follow_symlinks=False)
        except OSError:
            pass


def owner_only_dir(path: Path) -> None:
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        fail(f"{path} must be a directory owned by this user")
    # holdfast-data carries a default ACL; held-out material must not inherit it.
    strip_acl(path)
    os.chmod(path, 0o700)


def write_file(path: Path, data: bytes, mode: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, mode)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(temporary, mode)
    os.replace(temporary, path)


def publish_tree(root: Path) -> None:
    """Directories 0755 and files 0644 (0755 if executable): readable by the sandbox user."""
    for folder, dirs, files in os.walk(root):
        os.chmod(folder, 0o755)
        for name in files:
            path = Path(folder) / name
            os.chmod(path, 0o755 if path.stat().st_mode & 0o111 else 0o644)


def verify_fixture(forge: Path, task: dict) -> Path:
    evals = (forge / "evals").resolve()
    fixture = (evals / task["fixture_dir"]).resolve()
    if not fixture.is_relative_to(evals) or not fixture.is_dir():
        fail(f"{task['task_id']} fixture directory escapes the dataset")
    present = {p.relative_to(fixture).as_posix() for p in fixture.rglob("*") if p.is_file() or p.is_symlink()}
    if present != set(task["file_hashes"]):
        fail(f"{task['task_id']} fixture differs from the manifest")
    for rel, expected in task["file_hashes"].items():
        path = fixture / rel
        if path.is_symlink() or sha256(path.read_bytes()) != expected:
            fail(f"{task['task_id']} fixture differs from the manifest")
    return fixture


def load_spec(forge: Path, task: dict) -> dict:
    path = forge / ".forge/private-evals" / f"{task['task_id']}.json"
    if path.is_symlink() or not path.is_file():
        fail(f"{task['task_id']} private spec is missing")
    raw = path.read_bytes()
    if sha256(raw) != task["private_spec_sha256"]:
        fail(f"{task['task_id']} private spec differs from the manifest")
    spec = json.loads(raw)
    if (spec.get("task_id") != task["task_id"] or type(spec.get("target_test_count")) is not int or spec["target_test_count"] < 1
            or not isinstance(spec.get("target_source"), str) or not isinstance(spec.get("reference_patch"), str)):
        fail(f"{task['task_id']} private spec is malformed")
    return spec


def copy_files(src: Path, dst: Path, files) -> None:
    for rel in sorted(files):
        source = src / rel
        mode = 0o755 if source.stat().st_mode & 0o111 else 0o644
        write_file(dst / rel, source.read_bytes(), mode)
    publish_tree(dst)


def apply_reference(fixture: Path, task: dict, spec: dict, dest: Path) -> list[dict]:
    copy_files(fixture, dest, task["file_hashes"])
    proc = subprocess.run(["/usr/bin/patch", "-p1", "--batch", "--forward", "--fuzz=0", "--no-backup-if-mismatch",
                           "--reject-file=-", "--quiet", "-d", str(dest)], input=spec["reference_patch"], text=True,
                          capture_output=True, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}, timeout=60)
    if proc.returncode != 0:
        fail(f"{task['task_id']} reference patch does not apply: {proc.stdout.strip()} {proc.stderr.strip()}")
    publish_tree(dest)
    after = {p.relative_to(dest).as_posix(): sha256(p.read_bytes()) for p in walk_files(dest)}
    before = task["file_hashes"]
    changes = [{"path": p, "before_sha256": before.get(p), "after_sha256": after.get(p)}
               for p in sorted(before.keys() | after.keys()) if before.get(p) != after.get(p)]
    outside = [c["path"] for c in changes if c["path"] not in task["allowed_patch_paths"]]
    if outside or not changes:
        fail(f"{task['task_id']} reference patch changes paths outside allowed_patch_paths: {outside or 'nothing changed'}")
    return changes


def completion(stdout: str, returncode: int) -> dict:
    rows = [line[len(MARKER):] for line in stdout.splitlines() if line.startswith(MARKER)]
    if len(rows) != 1:
        fail("collection did not produce exactly one completion record")
    record = json.loads(rows[0])
    if record.get("exit_code") != returncode:
        fail("collection exit code differs from its record")
    return record


def docker_collect(image: str, workspace: Path, trusted: Path) -> dict:
    """Run the grader's collect mode once in the pinned image, constrained like a verify job."""
    env = {"PATH": "/usr/bin:/bin", "HOME": str(HOME),
           "DOCKER_HOST": os.environ.get("DOCKER_HOST", f"unix:///run/user/{os.getuid()}/holdfast-runner-docker.sock")}
    name = "hfdev-b3-2-collect-" + secrets.token_hex(6)
    command = ["/usr/bin/docker", "run", "--rm", "--name", name, "--label", "hfdev.wp=b3-2", "--read-only", "--network", "none",
               "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "1000:1000", "--pids-limit", "64",
               "--memory", "268435456", "--memory-swap", "268435456", "--cpus", "1",
               "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=67108864", "--workdir", "/workspace", "--init",
               "--mount", f"type=bind,src={workspace},dst=/workspace,readonly",
               "--mount", f"type=bind,src={trusted},dst=/holdfast-tests,readonly",
               image, "python", "-I", "-B", "/holdfast-tests/grade.py", "collect"]
    proc = subprocess.run(command, capture_output=True, text=True, env=env, timeout=180)
    if proc.returncode not in (0, 2):
        fail(f"collection container failed ({proc.returncode}): {proc.stderr.strip()[-2000:]}")
    return completion(proc.stdout, proc.returncode)


@dataclass
class Layout:
    config: Path = CONFIG
    forge: Path = FORGE
    private: Path = PRIVATE
    deploy: Path = DEPLOY
    grader: Path = field(default_factory=lambda: HERE / "grade.py")
    collect: Callable[[str, Path, Path], dict] = docker_collect
    verify_commit: bool = True


def manifest_tasks(layout: Layout, config: dict) -> dict:
    raw = (layout.forge / "evals/manifest.json").read_bytes()
    if sha256(raw) != config["forge"]["manifest_sha256"]:
        fail("Forge manifest sha256 differs from runner/configs/forge-fixtures.json")
    tasks = json.loads(raw)["tasks"]
    if [(t["task_id"], t["split"]) for t in tasks] != [(t["task_id"], t["split"]) for t in config["tasks"]]:
        fail("Forge task list differs from runner/configs/forge-fixtures.json")
    return {t["task_id"]: t for t in tasks}


def stage_task(layout: Layout, config: dict, task: dict, spec: dict, fixture: Path, stage: Path) -> dict:
    task_id, image = task["task_id"], config["image"]["reference"]
    source, trusted, gold = stage / "sources" / task_id, stage / "tests" / task_id, stage / "gold" / task_id
    copy_files(fixture, source, task["file_hashes"])
    files = [{"path": p, "sha256": h} for p, h in sorted(task["file_hashes"].items())]
    write_file(trusted / "grade.py", layout.grader.read_bytes(), 0o644)
    write_file(trusted / "target_test.py", spec["target_source"].encode(), 0o644)
    write_file(trusted / "task.json", (json.dumps({"task_id": task_id, "split": task["split"], "allowed_patch_paths":
               sorted(task["allowed_patch_paths"]), "files": files, "target_test_count": spec["target_test_count"]},
               indent=2, sort_keys=True) + "\n").encode(), 0o644)
    os.chmod(trusted, 0o755)
    changes = apply_reference(fixture, task, spec, gold / "tree")
    write_file(gold / "changes.json", (json.dumps(changes, indent=2) + "\n").encode(), 0o644)
    reference = layout.collect(image, gold / "tree", trusted)
    targets, public = reference["suites"]["target"]["collected"], reference["suites"]["public"]["collected"]
    if reference.get("verdict") != "collected" or len(targets) != spec["target_test_count"] or len(set(targets)) != len(targets) or not public:
        fail(f"{task_id} gold collection does not list {spec['target_test_count']} target tests and the public tests")
    original = layout.collect(image, source, trusted)
    if sorted(original["suites"]["public"]["collected"]) != sorted(public):
        fail(f"{task_id} public test ids differ between the original and the reference fix")
    write_file(trusted / "baseline.json", (json.dumps({"public": public, "target": targets}, indent=2) + "\n").encode(), 0o644)
    return {"split": task["split"], "changes": changes, "target_test_count": spec["target_test_count"],
            "baseline": {"public": len(public), "target": len(targets)},
            "original_collection": {"verdict": original["verdict"], "target_ids_match": sorted(original["suites"]["target"]["collected"]) == sorted(targets)}}


def materialize(layout: Layout) -> dict:
    config_raw = Path(layout.config).read_bytes()
    config = validate_config(json.loads(config_raw))
    if layout.verify_commit:
        head = subprocess.run(["git", "-C", str(layout.forge), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
        if head != config["forge"]["commit"]:
            fail(f"Forge checkout is at {head or 'an unknown commit'}, not {config['forge']['commit']}")
    tasks = manifest_tasks(layout, config)
    checked = [(tasks[t["task_id"]], load_spec(layout.forge, tasks[t["task_id"]]), verify_fixture(layout.forge, tasks[t["task_id"]]))
               for t in config["tasks"]]
    owner_only_dir(layout.private)
    for name in ("tests", "gold", "staging"):
        owner_only_dir(layout.private / name)
    stamp = time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-" + secrets.token_hex(3)
    stage = layout.private / "staging" / stamp
    owner_only_dir(stage)
    entries = {}
    try:
        for task, spec, fixture in checked:
            entries[task["task_id"]] = stage_task(layout, config, task, spec, fixture, stage)
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)  # nothing was published yet
        raise
    archive = layout.private / "archive" / stamp
    for task_id in entries:
        for kind, final in (("sources", layout.deploy / "sources/forge" / task_id), ("tests", layout.private / "tests" / task_id),
                            ("gold", layout.private / "gold" / task_id)):
            staged = stage / kind / task_id
            if final.exists() and dir_digest(final) == dir_digest(staged):
                continue
            if final.exists():
                owner_only_dir(layout.private / "archive")
                (archive / kind).mkdir(parents=True, exist_ok=True, mode=0o700)
                shutil.move(str(final), str(archive / kind / task_id))
            final.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(staged), str(final))
        source, trusted = layout.deploy / "sources/forge" / task_id, layout.private / "tests" / task_id
        entries[task_id].update(source_tree_sha256=runner_tree_hash(source), source_digest=dir_digest(source),
                                trusted_digest=dir_digest(trusted))
    shutil.rmtree(stage)
    index = {"schema": 1, "config_sha256": sha256(config_raw), "grader_sha256": sha256(layout.grader.read_bytes()),
             "manifest_sha256": config["forge"]["manifest_sha256"], "forge_commit": config["forge"]["commit"],
             "image": config["image"]["reference"], "materialized_at": stamp, "tasks": entries}
    write_file(layout.private / "index.json", (json.dumps(index, indent=2, sort_keys=True) + "\n").encode(), 0o600)
    return index


def check(layout: Layout) -> list[str]:
    path = layout.private / "index.json"
    if not path.is_file():
        return [f"Forge fixtures are not materialized under {layout.private}; run: "
                "/usr/bin/python3 -IB runner/scripts/forge/forge_fixtures.py materialize"]
    index = json.loads(path.read_text())
    config_raw = Path(layout.config).read_bytes()
    config = validate_config(json.loads(config_raw))
    problems = []
    info = layout.private.lstat()
    if stat.S_IMODE(info.st_mode) != 0o700 or set(os.listxattr(layout.private, follow_symlinks=False)) & set(ACL_ATTRS):
        problems.append("private root is not owner-only")
    if index.get("config_sha256") != sha256(config_raw):
        problems.append("runner/configs/forge-fixtures.json changed since materialization")
    grader = sha256(layout.grader.read_bytes())
    if index.get("grader_sha256") != grader:
        problems.append("grader changed since materialization")
    if sorted(index.get("tasks", {})) != sorted(t["task_id"] for t in config["tasks"]):
        problems.append("materialized task list differs from the config")
    for task_id, entry in sorted(index.get("tasks", {}).items()):
        trusted, source = layout.private / "tests" / task_id, layout.deploy / "sources/forge" / task_id
        if not trusted.is_dir() or dir_digest(trusted) != entry["trusted_digest"] or sha256((trusted / "grade.py").read_bytes()) != grader:
            problems.append(f"{task_id} trusted directory changed")
        if not source.is_dir() or dir_digest(source) != entry["source_digest"] or runner_tree_hash(source) != entry["source_tree_sha256"]:
            problems.append(f"{task_id} source changed")
    return problems


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("action", choices=("materialize", "check"))
    parser.add_argument("--forge", type=Path, default=FORGE)
    parser.add_argument("--private", type=Path, default=PRIVATE)
    parser.add_argument("--deploy", type=Path, default=DEPLOY)
    args = parser.parse_args(argv)
    layout = Layout(forge=args.forge, private=args.private, deploy=args.deploy)
    if args.action == "materialize":
        index = materialize(layout)
        summary = {"materialized_at": index["materialized_at"], "tasks": len(index["tasks"]), "image": index["image"],
                   "manifest_sha256": index["manifest_sha256"], "grader_sha256": index["grader_sha256"]}
        print(json.dumps(summary, sort_keys=True))
        return 0
    problems = check(layout)
    print("\n".join(problems) or "forge fixtures: materialized copies match the index")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(main(sys.argv[1:]))
