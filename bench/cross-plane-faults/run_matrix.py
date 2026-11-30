"""Measure six cross-plane failure points against the mounted Holdfast pool."""

import argparse
import hashlib
import json
import math
import os
import platform
import shutil
import socket
import sys
import uuid
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from campaign import (
    Campaign,
    digest,
    load,
    make_schedule,
    persist,
    private_dir,
    syncdir,
)
from deployment import (
    DOCKER,
    JOURNAL,
    LOCK,
    PG_IMAGE,
    ROOT,
    ROOTFUL,
    STORE,
    Database,
    docker,
    run,
    safe_config,
    serving,
    stop_owned,
    tree_hash,
    workspace,
)
from free_slots import read_pool
from trial import (
    NODE,
    Trial,
    container_state,
    normal,
    original,
    release_barrier,
    require,
    utc,
)

sys.path.insert(0, str(ROOT / "runner/scripts"))
from pool_lock import acquire

CASES = (
    "lost-reply",
    "lost-request",
    "after-prepared",
    "after-start-intent",
    "explain-unknown",
)


def measured_sources(root):
    records = {}
    for directory in ("runner", "packages/executor", "bench/cross-plane-faults"):
        for folder, dirs, files in os.walk(root / directory, followlinks=False):
            dirs[:] = [
                d
                for d in dirs
                if d
                not in {
                    "node_modules",
                    ".git",
                    "build",
                    "__pycache__",
                    ".pytest_cache",
                    ".ruff_cache",
                }
            ]
            for name in files:
                path = Path(folder) / name
                if (
                    path.is_file()
                    and not path.is_symlink()
                    and not name.endswith(".pyc")
                ):
                    records[str(path.relative_to(root))] = [
                        digest(path),
                        bool(path.stat().st_mode & 0o111),
                    ]
    for name in ("pnpm-lock.yaml", "package.json", "Makefile"):
        records[name] = [digest(root / name), False]
    return records


def source_provenance(base_sha):
    base = Path(
        os.environ.get(
            "HOLDFAST_MATRIX_BASE",
            "/home/postedism/Desktop/holdfast-run/hybrid/base/B1.2",
        )
    )
    require(
        run(["git", "-C", base, "rev-parse", "HEAD"]).stdout.strip() == base_sha,
        "measurement base does not match checkout",
    )
    old = measured_sources(base)
    current = measured_sources(ROOT)
    changes = [
        [path, old.get(path), current.get(path)]
        for path in sorted(old.keys() | current.keys())
        if old.get(path) != current.get(path)
    ]

    def checksum(obj):
        return hashlib.sha256(
            json.dumps(obj, sort_keys=True, separators=(",", ":")).encode()
        ).hexdigest()

    return checksum(current), checksum(changes)


def previous_measurements(campaign):
    # Earlier full campaigns and diagnostic cases retain their own immutable
    # schedules, including failures. None contributes rows to the new cohort.
    previous = []
    for folder in sorted(campaign.root.iterdir()):
        if folder == campaign.dir or not folder.is_dir() or folder.is_symlink():
            continue
        terminal = folder / "terminal.json"
        if not terminal.is_file():
            continue
        archived = Campaign(campaign.root, folder.name)
        verdict = load(terminal)
        require(
            verdict["campaign"] == archived.id
            and verdict["manifest_sha256"] == digest(folder / "manifest.json"),
            "prior campaign archive changed",
        )
        m = archived.manifest
        previous.append(
            {
                "campaign": archived.id,
                "start": m["start"],
                "case": m["case"] or "full",
                "planned": len(m["schedule"]),
                "completed": len(verdict["completed"]),
                "state": verdict["state"],
            }
        )
    return sorted(previous, key=lambda record: record["start"])


def build_manifest(campaign, case, output):
    config = safe_config()
    observed = read_pool(JOURNAL)
    ordinary = serving(config)
    require(
        ordinary and not ordinary["fault_file"], "enrolled normal runner is required"
    )
    require(observed["free"] > 0, "no available fixed workspace slot")
    directory = private_dir(campaign.dir)
    saved = directory / "normal-runner"
    shutil.copy2(Path("/proc") / str(ordinary["pid"]) / "exe", saved)
    require(digest(saved) == ordinary["sha256"], "normal runner changed during pin")
    shutil.copytree(
        ROOT / "runner/scripts",
        directory / "launcher",
        ignore=shutil.ignore_patterns("__pycache__"),
    )
    built = directory / "fault-runner"
    run(
        ["go", "-C", ROOT / "runner", "build", "-o", built, "./cmd/holdfast-runner"],
        timeout=180,
    )
    base_sha = run(["git", "-C", ROOT, "rev-parse", "HEAD"]).stdout.strip()
    source, changes = source_provenance(base_sha)
    provenance = {
        "source_sha256": source,
        "source_diff_sha256": changes,
        "node": run([NODE, "--version"]).stdout.strip(),
        "go": run(["go", "version"]).stdout.strip(),
        "python": sys.version.split()[0],
        "docker": docker(
            DOCKER, "info", "--format", "{{.ServerVersion}}"
        ).stdout.strip(),
        "pg_image": docker(
            ROOTFUL, "image", "inspect", "--format", "{{.Id}}", PG_IMAGE
        ).stdout.strip(),
        "workload_image": config["profiles"]["python-clamp"]["image"],
    }
    return {
        "id": campaign.id,
        "boot_id": Path("/proc/sys/kernel/random/boot_id").read_text().strip(),
        "start": utc(),
        "git_sha": base_sha,
        "machine": platform.node(),
        "versions": provenance,
        "out": str(output),
        "argv": sys.argv[1:],
        "case": case,
        "free": observed["free"],
        "occupied": observed["occupied"],
        "journal": observed["journal"],
        "normal": ordinary,
        "fault_sha256": digest(built),
        "launcher_sha256": tree_hash(directory / "launcher"),
        "source_digest": tree_hash(Path(config["sources"]["clamp"])),
        "schedule": make_schedule(campaign.id, case),
        "previous": [] if case else previous_measurements(campaign),
        "pg_name": "hfdev-b1-2-" + campaign.id,
        "pg_volume": "hfdev-b1-2-" + campaign.id + "-pgdata",
    }


def export(campaign, rows, explanations, target, after):
    target.mkdir(parents=True, exist_ok=True)
    exported = private_dir(campaign.dir / "export")
    explain = private_dir(exported / "explain")
    for row, doc in zip(rows, explanations, strict=True):
        persist(explain / (row["operation_id"] + ".json"), doc, immutable=True)
    m = campaign.manifest
    if m["case"]:
        require(
            len(rows) == 1
            and m["occupied"] == after["occupied"]
            and m["free"] == after["free"],
            "case changed pool",
        )
        persist(exported / "trial.json", rows[0], immutable=True)
    else:
        durations = sorted(r["recovery_ms"] for r in rows)
        autos = sum(r["outcome"] != "manual" for r in rows)
        require(len(rows) == 30, "incomplete measurement")
        totals = {
            "denominator": len(rows),
            "duplicate_side_effects": sum(
                len(t["effect_lines"])
                - min(1, t["effect_lines"].count(t["attempts"][-1]))
                for t in rows
            ),
            "automatic": autos,
            "automatic_ratio": autos / len(rows),
            "manual_by_reason": dict(
                Counter(r["reason"] for r in rows if r["outcome"] == "manual")
            ),
            "recovery_p50_ms": durations[math.ceil(len(rows) * 0.5) - 1],
            "recovery_p95_ms": durations[math.ceil(len(rows) * 0.95) - 1],
        }
        record = {
            "schema": 1,
            "campaign": campaign.id,
            "git_sha": m["git_sha"],
            "machine": m["machine"],
            "versions": m["versions"],
            "start": m["start"],
            "end": utc(),
            "launcher_sha256": m["launcher_sha256"],
            "normal_sha256": m["normal"]["sha256"],
            "serving_sha256": m["fault_sha256"],
            "raw": str(campaign.dir),
            "argv": m["argv"],
            "clock": "CLOCK_MONOTONIC",
            "schedule": [
                {k: c[k] for k in ("point", "trial", "operation_id")}
                for c in m["schedule"]
            ],
            "free_slots": {
                "before": m["free"],
                "after": after["free"],
                "occupied_before": m["occupied"],
                "occupied_after": after["occupied"],
            },
            "trials": rows,
            "totals": totals,
            "outsideDenomination": m["previous"],
        }
        persist(exported / "matrix.json", record, immutable=True)
        run(["/usr/bin/python3", "-I", HERE / "check_matrix.py", exported])
    return exported


def publish(source, target):
    target.mkdir(parents=True, exist_ok=True)
    old = target / "matrix.json"
    replacement = source / "matrix.json"
    plan = source.parent / "publication-plan.json"
    if replacement.exists() and not plan.exists():
        retired = []
        if old.exists():
            previous = load(old)
            former = Campaign(STORE, previous["campaign"])
            archived = former.dir / "export" / "matrix.json"
            require(
                digest(old) == digest(archived),
                "existing matrix differs from its archived measurement",
            )
            keep = {row["operation_id"] for row in load(replacement)["trials"]}
            for row in previous["trials"]:
                op = row["operation_id"]
                if op not in keep:
                    path = Path(row["explain"])
                    require(
                        path == Path("explain") / (op + ".json"),
                        "invalid published explanation path",
                    )
                    retired.append([str(path), digest(former.dir / "export" / path)])
        persist(plan, retired, immutable=True)
    for p in sorted(source.rglob("*.json"), key=lambda p: p.name == "matrix.json"):
        dest = target / p.relative_to(source)
        dest.parent.mkdir(parents=True, exist_ok=True)
        persist(dest, load(p))
    if replacement.exists():
        for relative, expected in load(plan):
            dest = target / relative
            if dest.exists():
                require(
                    digest(dest) == expected,
                    "previously published explanation changed outside the campaign",
                )
                dest.unlink()
                syncdir(dest.parent)


def disarm(campaign, index, cell):
    # The plan has a durable unique filename even if the controller died before
    # receiving the launch acknowledgement. A consumed marker remains immutable.
    directory = Path(safe_config()["root_dir"]) / "operator-faults"
    name = directory / ("b12-" + campaign.id + f"-{index}.json")
    copied = campaign.dir / f"trial-{index:02d}" / "fault-plan.json"
    for path in (name, Path(str(name) + ".ready")):
        if not path.exists():
            continue
        private_dir(directory)
        require(
            path.is_file()
            and not path.is_symlink()
            and path.stat().st_uid == os.getuid(),
            "unexpected operator plan identity",
        )
        value = load(path)
        if path == name:
            require(
                copied.is_file()
                and value == load(copied)
                and value["operation_id"] == cell["operation_id"]
                and value["workspace_id"] == cell["workspace"],
                "operator plan binding changed",
            )
        else:
            require(
                value.get("nonce") == cell["nonce"]
                and value.get("operation_id") == cell["operation_id"],
                "operator rendezvous binding changed",
            )
        campaign.intent("disarm-owned-plan", file=str(path))
        path.unlink()
        syncdir(directory)


def interrupted_barrier(trial, state):
    row = original(state, trial.cell)
    if not row or not row["container_id"]:
        return
    # A terminal job cannot be holding a live barrier. An existing journal ID
    # and exact labels are required even when the controller has lost its worker.
    if row["status"] in ("succeeded", "cancelled", "failed"):
        return
    container = row["container_id"]
    seen = container_state(trial.cell, container)
    persist(trial.out / "interrupted-container.json", seen)
    if seen["running"]:
        c = trial.cell
        ack = docker(
            DOCKER, "exec", container, "cat", "/tmp/ready-" + c["nonce"], check=False
        )
        if ack.returncode == 0 and ack.stdout == c["nonce"] + " " + c["operation_id"]:
            trial.c.intent("release-interrupted-barrier", container=container)
            release_barrier(c, container)


def cleanup(campaign, *, valid=False, failures=None):
    failures = list(failures or [])
    manifest = campaign.manifest
    resources = campaign.state["resources"]
    outstanding = []
    for record in resources.values():
        if (
            isinstance(record, dict)
            and "pid" in record
            and "ticks" in record
            and manifest["boot_id"]
            == Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        ):
            stop_owned(record)
    require(
        read_pool(JOURNAL)["journal"] == manifest["journal"],
        "campaign journal has changed",
    )
    normal(campaign)
    database = Database(campaign)
    order = list(enumerate(manifest["schedule"]))
    active = campaign.state["active"]
    order.sort(key=lambda entry: entry[0] != active)
    for index, cell in order:
        state = workspace(cell)
        lease = state["lease"]
        if not lease or lease["released"]:
            continue
        try:
            url = database.reconnect()
            trial = Trial(campaign, cell, index, url)
            trial.log_prefix = "repair-" + uuid.uuid4().hex[:8] + "-"
            snapshot = trial.command("snapshot")
            persist(
                trial.out / "interrupted-state.json",
                {"at": utc(), "harness": snapshot, "runner": state},
            )
            if cell["point"] == 4:
                interrupted_barrier(trial, state)
            w = state["workspace"]
            require(
                w
                and w["epoch"] == 1
                and w["baseline_hash"] == manifest["source_digest"],
                "allocation lacks a proven workspace",
            )
            if w["active_operation"]:
                op = w["active_operation"]
                observation = trial.command("repair-observe", op)
                persist(trial.out / "interrupted-observation.json", observation)
                if (
                    observation["status"] == "UNKNOWN"
                    and cell["point"] == 3
                    and op == cell["operation_id"]
                ):
                    info = resources.get("fault")
                    require(info and info["cell"] == index, "no bound operator plan")
                    trial.offline_close(Path(info["file"]))
                require(
                    not workspace(cell)["workspace"]["active_operation"],
                    "active operation needs operator evidence",
                )
            trial.command("repair-release")
            require(workspace(cell)["lease"]["released"] == 1, "release not verified")
        except (Exception, KeyboardInterrupt) as exc:  # noqa: BLE001 -- retain every outstanding cell on recovery failure.
            outstanding.append(cell["workspace"] + " " + str(exc))
    if outstanding:
        persist(
            campaign.dir / "outstanding.json", {"resources": outstanding, "at": utc()}
        )
        raise RuntimeError("outstanding owned resources: " + ", ".join(outstanding))
    for index, cell in order:
        if cell["point"] in (2, 3, 4, 5):
            disarm(campaign, index, cell)
    after = read_pool(JOURNAL)
    if not valid:
        persist(
            campaign.dir / "incomplete.json",
            {
                "at": utc(),
                "failures": failures,
                "completed": campaign.state["completed"],
                "original_schedule": manifest["schedule"],
                "occupied_after": after["occupied"],
            },
        )
    database.close()
    for index in range(len(manifest["schedule"])):
        short = Path("/tmp") / ("hf-b12-" + campaign.id[:12] + f"-{index:02d}")
        if short.exists():
            private_dir(short)
            # Only these two sockets are created by the per-trial service.
            for child in short.iterdir():
                require(
                    child.name in ("read", "control") and child.is_socket(),
                    "foreign private runtime entry",
                )
                child.unlink()
            short.rmdir()
    ready = normal(campaign)
    if (
        valid
        and after["occupied"] == manifest["occupied"]
        and ready["sha256"] == manifest["normal"]["sha256"]
        and not failures
    ):
        publish(campaign.dir / "export", Path(manifest["out"]))
    return campaign.close(
        final_occupancy=after["occupied"],
        normal_ready=ready["sha256"] == manifest["normal"]["sha256"],
        outstanding=[],
        exported=(campaign.dir / ("export" if valid else "incomplete.json")).exists(),
        measurement_ok=valid,
        failures=failures,
    )


def preflight():
    prior = Campaign.active(STORE)
    if not prior:
        return None
    terminal = prior.dir / "terminal.json"
    if terminal.exists():
        verdict = load(terminal)
        result = cleanup(
            prior,
            valid=verdict["state"] == "closed_passed",
            failures=verdict["failures"],
        )
        return result
    return cleanup(
        prior, failures=["controller interrupted; original trial identities retained"]
    )


def measure(case, target):
    private_dir(STORE)
    previous = preflight()
    if previous and previous["state"] == "closed_failed":
        raise RuntimeError(
            "previous interrupted campaign archived: " + previous["campaign"]
        )
    c = Campaign(STORE, str(uuid.uuid4()))
    c.start(build_manifest(c, case, target))
    rows = []
    explanations = []
    trials = []
    try:
        url = Database(c).start()
        for index, cell in enumerate(c.manifest["schedule"]):
            trial = Trial(c, cell, index, url)
            trials.append(trial)
            if index == 0:
                trial.command("migrate")
            result, explanation = trial.execute()
            rows.append(result)
            explanations.append(explanation)
            trial.stop()
        export(c, rows, explanations, target, read_pool(JOURNAL))
        terminal = cleanup(c, valid=True)
        require(terminal["state"] == "closed_passed", "fixed campaign failed")
        return c.id
    except BaseException as exc:
        for trial in trials:
            trial.stop()
        cleanup(c, failures=[str(exc)])
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--test-case", choices=CASES)
    selection.add_argument("--recover-only", action="store_true")
    parser.add_argument(
        "--out", type=Path, default=ROOT / "docs/evidence/cross-plane-faults"
    )
    args = parser.parse_args()
    if os.environ.get("HF_MATRIX_TEST_SOCKET"):
        require(
            args.test_case and not args.recover_only,
            "test delegation accepts only individual cases",
        )
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(295)
            client.connect(os.environ["HF_MATRIX_TEST_SOCKET"])
            client.sendall(
                (
                    json.dumps(
                        {
                            "token": os.environ["HF_MATRIX_TEST_TOKEN"],
                            "case": args.test_case,
                            "out": str(args.out.resolve()),
                        }
                    )
                    + "\n"
                ).encode()
            )
            reply = json.loads(client.makefile("rb").readline(8192))
            require(reply.get("ok"), reply.get("error", "matrix delegation failed"))
        return
    fd = acquire(LOCK, os.environ.get("HOLDFAST_POOL_FD"))
    os.environ["HOLDFAST_POOL_FD"] = str(fd)
    try:
        if args.recover_only:
            print(json.dumps(preflight() or {"state": "idle"}, ensure_ascii=False))
        else:
            print(measure(args.test_case, args.out.resolve()))
    finally:
        os.close(fd)


if __name__ == "__main__":
    main()
