#!/usr/bin/env python3
"""Write the deployment runner configuration from the mounted pool.

Does not mount, unmount, start Docker, or read the signing key. Creates the
key file only when it is absent. Adds the Forge fixture sources and profiles from
runner/configs/forge-fixtures.json and refuses to write until
runner/scripts/forge/forge_fixtures.py check passes.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import stat
import sys

DEPLOY = Path("/home/postedism/Desktop/holdfast-data/runner-deploy")
RUNNER = Path(__file__).resolve().parents[1]
# Isolated Python does not add the script directory to sys.path.
sys.path.insert(0, str(RUNNER / "scripts/forge"))
import forge_fixtures  # noqa: E402
DOCKER_HOST = "unix:///run/user/1000/holdfast-runner-docker.sock"
SOCKET = "/run/user/1000/holdfast-runner.sock"
PYTHON_IMAGE = "python@sha256:229a2c5bfa27522db7815ea81f9bed70af17ccb9de9fc7ad142b1877b5830d36"
GOLANG_IMAGE = "golang@sha256:9fdc884aacc3bec89b20ffc69f4bb369c78210e3e4f600387b5128b12c199f81"
MAX_INODES = 65536
QUOTA = 268435456


def copy_tree(src: Path, dst: Path) -> None:
    if not src.is_dir():
        raise SystemExit(f"missing source tree {src}")
    dst.mkdir(parents=True, exist_ok=True)
    os.chmod(dst, 0o755)
    for path in sorted(src.rglob("*")):
        rel = path.relative_to(src)
        target = dst / rel
        if path.is_symlink():
            raise SystemExit(f"refusing symlink in source tree: {path}")
        if path.is_dir():
            target.mkdir(exist_ok=True)
            os.chmod(target, 0o755)
            continue
        if not path.is_file():
            raise SystemExit(f"refusing non-regular source file: {path}")
        data = path.read_bytes()
        temporary = target.with_name(target.name + ".tmp")
        mode = 0o755 if path.stat().st_mode & 0o111 else 0o644
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        try:
            os.write(fd, data)
            os.fsync(fd)
        finally:
            os.close(fd)
        os.chmod(temporary, mode)
        os.replace(temporary, target)


def slot_spec(manifest_slot: dict, mounted: dict, root: Path) -> dict:
    image = root / "var/workspace-storage/images" / manifest_slot["image"]
    mount = root / "var/workspace-storage/mounts" / manifest_slot["mount"]
    info = image.stat()
    if info.st_size != manifest_slot["bytes"]:
        raise SystemExit(f"{image} size {info.st_size} != manifest {manifest_slot['bytes']}")
    if (info.st_dev, info.st_ino) != (manifest_slot["device"], manifest_slot["inode"]):
        raise SystemExit(f"{image.name} device or inode does not match the manifest")
    if not mount.is_dir():
        raise SystemExit(f"{mount} is not a mounted directory")
    return {
        "id": manifest_slot["id"],
        "mount_path": str(mount),
        "image_path": str(image),
        "image_device": info.st_dev,
        "image_inode": info.st_ino,
        "image_bytes": info.st_size,
        "device": mounted["device"],
        "filesystem_uuid": manifest_slot["filesystem_uuid"],
        "max_inodes": MAX_INODES,
    }


def profile(name: str, image: str, *, executable_tmpfs: bool = False) -> dict:
    doc = {
        "id": name,
        "image": image,
        "user": "1000:1000",
        "memory_bytes": QUOTA,
        "workspace_quota_bytes": QUOTA,
        "cpus": 1,
        "pids": 64,
    }
    if executable_tmpfs:
        doc["tmpfs_executable"] = True
    return doc


def write_private(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    temporary = path.with_name(path.name + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)
    os.chmod(path, 0o600)


def main() -> None:
    local = DEPLOY / "var/local"
    local.mkdir(parents=True, exist_ok=True)
    os.chmod(local, 0o700)
    key = local / "signing.key"
    if not key.exists():
        write_private(key, os.urandom(32))
    elif key.stat().st_mode & 0o077:
        raise SystemExit(f"{key} must stay mode 0600; refusing to rewrite it")
    copy_tree(RUNNER / "testdata/repairs/clamp/source", DEPLOY / "sources/clamp")
    copy_tree(RUNNER / "testdata/repairs/go-ceil-div/source", DEPLOY / "sources/go-ceil-div")
    manifest = json.loads((DEPLOY / "var/workspace-storage/manifest.json").read_text())
    state = json.loads((DEPLOY / "var/workspace-storage/mount-state.json").read_text())
    slots = []
    for item in manifest["slots"]:
        mounted = state["slots"][item["id"]]
        if mounted.get("phase") != "mounted":
            raise SystemExit(f"{item['id']} is not recorded as mounted")
        slots.append(slot_spec(item, mounted, DEPLOY))
    doc = {
        "root_dir": str(local / "runner"),
        "journal_path": str(local / "runner.db"),
        "artifact_root": str(local / "artifacts"),
        "signing_key_file": str(key),
        "docker_host": DOCKER_HOST,
        "allow_test_backend": False,
        "sources": {
            "clamp": str(DEPLOY / "sources/clamp"),
            "go-ceil-div": str(DEPLOY / "sources/go-ceil-div"),
        },
        "profiles": {
            "python-clamp": profile("python-clamp", PYTHON_IMAGE),
            "go-ceil-div": profile("go-ceil-div", GOLANG_IMAGE, executable_tmpfs=True),
        },
        "volume_slots": slots,
        "server": {"unix_socket": SOCKET},
    }
    # Forge's 30 fixtures (B3.2): public sources plus private trusted test directories.
    forge = forge_fixtures.Layout(deploy=DEPLOY)
    problems = forge_fixtures.check(forge)
    if problems:
        raise SystemExit("Forge fixtures: " + "; ".join(problems) + ". Holding the pool lock, run "
                         "runner/scripts/runner.sh stop if var/local/runner.json exists, then "
                         "/usr/bin/python3 -IB runner/scripts/forge/forge_fixtures.py materialize, "
                         "/usr/bin/python3 -IB runner/scripts/forge/forge_fixtures.py check, then runner/scripts/runner.sh start "
                         "(docs/evidence/coding-fixtures/README.md).")
    forge_sources, forge_profiles = forge_fixtures.runner_entries(forge_fixtures.load_config(forge.config), DEPLOY, forge.private)
    doc["sources"].update(forge_sources)
    doc["profiles"].update(forge_profiles)
    raw = (json.dumps(doc, indent=2) + "\n").encode()
    target = local / "runner.json"
    if target.is_file() and target.read_bytes() == raw:
        print(f"runner configuration unchanged: {target}")
        return
    if stat.S_ISREG(target.stat().st_mode) if target.exists() else True:
        write_private(target, raw)
        print(f"wrote {target}")
        return
    raise SystemExit(f"{target} is not a regular file")


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    main()
