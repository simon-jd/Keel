"""Exercise controller death and third-party replacement on an independent two-slot runner."""

import contextlib
import fcntl
import json
import os
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[1]))
import campaign as archive
import deployment
import run_matrix
import trial
from campaign import Campaign, digest, make_schedule, persist
from check_matrix import score
from free_slots import read_pool

REPO = HERE.parents[3]


def rpc(root, mode, cell, *, check=True):
    request = {
        "Mode": mode,
        "Workspace": cell["workspace"],
        "Tenant": cell["tenant"],
        "Run": cell["runner_run"],
    }
    result = subprocess.run(
        [root / "server.test", "-test.run=^TestDisposableCampaignPool$"],
        env={
            **os.environ,
            "HOLDFAST_TEST_POOL_ROOT": str(root),
            "HOLDFAST_TEST_POOL_REQUEST": json.dumps(request),
        },
        capture_output=True,
        text=True,
        timeout=25,
        check=False,
    )
    if check and result.returncode:
        raise RuntimeError(
            "private RPC failed: " + result.stdout[-600:] + result.stderr[-600:]
        )
    return result


def ordinary_peer(root):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(2)
        client.connect(str(root / "rpc"))
        pid, uid, _ = struct.unpack(
            "3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        )
    if uid != os.getuid() or digest(Path("/proc") / str(pid) / "exe") != digest(
        root / "server.test"
    ):
        raise RuntimeError("wrong disposable runner peer")
    return {"sha256": digest(root / "server.test")}


def die():
    os.kill(os.getpid(), signal.SIGKILL)


def operation(root, mode):
    store, journal = root / "campaigns", root / "journal"
    cfg = json.loads((root / "var/local/runner.json").read_bytes())
    occupied = lambda: read_pool(journal)["occupied"]
    foreign = lambda suffix: {
        "workspace": "foreign-" + suffix,
        "tenant": "other",
        "runner_run": "foreign-run-" + suffix,
    }
    with (root / "pool.lock").open("a+") as lock, contextlib.ExitStack() as stack:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Substitute deployment locations and probe the real private Unix peer.
        # Recovery still runs production cleanup, Trial, Database, and repair RPC.
        stack.enter_context(
            patch.multiple(
                run_matrix,
                STORE=store,
                JOURNAL=journal,
                safe_config=lambda: cfg,
                normal=lambda _: ordinary_peer(root),
            )
        )
        stack.enter_context(patch.object(deployment, "JOURNAL", journal))
        stack.enter_context(patch.object(trial, "DEPLOY", root))
        if mode == "foreign-initial":
            rpc(root, "prepare", foreign("first"))
        elif mode == "foreign-change":
            rpc(root, "release", foreign("first"))
            rpc(root, "prepare", foreign("replacement"))
        elif mode == "foreign-clear":
            rpc(root, "release", foreign("replacement"))
        elif mode == "start":
            c = Campaign(store, str(uuid.uuid4()))
            schedule = make_schedule(c.id)
            c.start(
                {
                    "id": c.id,
                    "schedule": schedule,
                    "occupied": occupied(),
                    "journal": read_pool(journal)["journal"],
                    "normal": ordinary_peer(root),
                    "source_digest": deployment.tree_hash(root / "source"),
                    "boot_id": Path("/proc/sys/kernel/random/boot_id")
                    .read_text()
                    .strip(),
                }
            )
            cell = schedule[0]
            c.update(active=0)
            url = deployment.Database(c).start()
            trial.Trial(c, cell, 0, url).command("migrate")
            (root / "interrupt-import").write_text(cell["workspace"])
            if rpc(root, "prepare", cell, check=False).returncode == 0:
                raise AssertionError(
                    "expected interruption between lease and workspace"
                )
            die()
        elif mode == "finish-import":
            cell = Campaign.active(store).manifest["schedule"][0]
            (root / "interrupt-import").unlink()
            rpc(root, "prepare", cell)
        elif mode in ("after-archive", "after-unlink", "recover"):
            c = Campaign.active(store)
            if mode == "after-archive":
                original = archive.persist

                def persist_then_die(path, *args, **kw):
                    original(path, *args, **kw)
                    if path == c.dir / "terminal.json":
                        die()

                stack.enter_context(patch.object(archive, "persist", persist_then_die))
            if mode == "after-unlink":
                original = archive.syncdir

                def sync_then_die(path):
                    original(path)
                    if path == store and not c.pointer.exists():
                        die()

                stack.enter_context(patch.object(archive, "syncdir", sync_then_die))
            print(json.dumps(run_matrix.preflight()))
        elif mode == "new":
            c = Campaign(store, str(uuid.uuid4()))
            c.start(
                {"id": c.id, "occupied": occupied(), "schedule": make_schedule(c.id)}
            )
            print(c.id)
        else:
            raise ValueError(mode)


class DisposablePoolTest(unittest.TestCase):
    def test_interrupted_import_foreign_replacement_and_terminal_crashes(self):
        with tempfile.TemporaryDirectory(prefix="hf-two-slot-") as path:
            root = Path(path)
            for sub in ["source", "left", "right", "var/local", "campaigns"]:
                (root / sub).mkdir(parents=True, mode=0o700)
            (root / "source/note").write_text("one")
            (root / "test-key").write_bytes(os.urandom(32))
            (root / "test-key").chmod(0o600)
            persist(
                root / "var/local/runner.json",
                {
                    "journal_path": str(root / "journal"),
                    "root_dir": str(root / "runner"),
                    "signing_key_file": str(root / "test-key"),
                    "docker_host": deployment.DOCKER,
                    "server": {"unix_socket": str(root / "rpc")},
                },
            )
            subprocess.run(
                [
                    "go",
                    "test",
                    "-c",
                    "-o",
                    str(root / "server.test"),
                    "./cmd/holdfast-runner",
                ],
                cwd=REPO / "runner",
                check=True,
                capture_output=True,
                timeout=100,
            )
            server = subprocess.Popen(
                [root / "server.test", "-test.run=^TestDisposableCampaignPool$"],
                env={**os.environ, "HOLDFAST_TEST_POOL_ROOT": str(root)},
                stdout=subprocess.DEVNULL,
            )

            def child(mode, rc=0):
                proc = subprocess.run(
                    [sys.executable, "-IB", HERE, root, mode],
                    capture_output=True,
                    text=True,
                    timeout=90,
                    check=False,
                )
                self.assertEqual(proc.returncode, rc, proc.stderr[-2200:])
                return proc

            try:
                until = time.monotonic() + 10
                while not (root / "rpc").is_socket():
                    if server.poll() is not None or time.monotonic() > until:
                        self.fail("private runner unavailable")
                    time.sleep(0.02)
                child("foreign-initial")
                child("start", -signal.SIGKILL)
                store = root / "campaigns"
                c = Campaign.active(store)
                cell = c.manifest["schedule"][0]
                initial = c.manifest["occupied"]
                self.assertEqual(set(initial.values()), {"foreign-first"})
                child("foreign-change")
                blocked = child("recover", 1)
                self.assertIn("allocation lacks a proven workspace", blocked.stderr)
                self.assertEqual(Campaign.active(store).id, c.id)
                self.assertFalse((c.dir / "terminal.json").exists())
                self.assertEqual(
                    set(read_pool(root / "journal")["occupied"].values()),
                    {cell["workspace"], "foreign-replacement"},
                )
                child("finish-import")
                child("after-archive", -signal.SIGKILL)
                self.assertEqual(Campaign.active(store).id, c.id)
                terminal = c.dir / "terminal.json"
                exact = terminal.read_bytes()
                verdict = json.loads(exact)
                self.assertEqual(verdict["state"], "closed_failed")
                self.assertTrue(verdict["foreign_change"])
                self.assertEqual(verdict["schedule"], c.manifest["schedule"])
                self.assertEqual(
                    len({r["operation_id"] for r in verdict["schedule"]}), 30
                )
                self.assertEqual(verdict["occupied_before"], initial)
                self.assertEqual(
                    set(verdict["occupied_after"].values()), {"foreign-replacement"}
                )
                self.assertEqual(len(verdict["occupied_after"]), len(initial))
                with self.assertRaises(FileNotFoundError):
                    score(c.dir / "export")
                child("after-unlink", -signal.SIGKILL)
                self.assertIsNone(Campaign.active(store))
                self.assertEqual(json.loads(child("recover").stdout), None)
                self.assertEqual(terminal.read_bytes(), exact)
                self.assertEqual(
                    read_pool(root / "journal")["occupied"], verdict["occupied_after"]
                )
                self.assertNotEqual(child("new").stdout.strip(), c.id)
                child("foreign-clear")
            finally:
                for folder in (root / "campaigns").iterdir():
                    if folder.is_dir() and (folder / "pg-access").exists():
                        deployment.Database(
                            Campaign(root / "campaigns", folder.name)
                        ).close()
                server.terminate()
                server.wait(timeout=10)


if __name__ == "__main__":
    if len(sys.argv) == 3:
        operation(Path(sys.argv[1]), sys.argv[2])
    else:
        unittest.main()
