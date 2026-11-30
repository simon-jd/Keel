"""Run and witness one fixed campaign slot. The parent retains the verified pool lock."""

import json
import os
import re
import signal
import subprocess
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

from campaign import load, persist, private_dir
from deployment import (
    DEPLOY,
    DOCKER,
    ROOT,
    docker,
    launcher,
    run,
    safe_config,
    serving,
    ticks,
    workspace,
)

STAGES = {
    2: "after_prepared",
    3: "after_start_intent",
    4: "after_docker_start",
    5: "after_terminal_commit",
    6: "after_reply_before_succeeded",
}
EXECUTOR = ROOT / "packages/executor"
NODE = str(Path.home() / ".local/bin/node")


def utc():
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def require(value, message):
    if not value:
        raise RuntimeError(message)


def wait_until(fn, seconds, description):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        value = fn()
        if value:
            return value
        time.sleep(0.04)
    raise RuntimeError("timed out waiting for " + description)


def original(state, cell):
    return next(
        (r for r in state["operations"] if r["id"] == cell["operation_id"]), None
    )


def claim(snapshot, cell):
    return next(
        (
            r
            for r in snapshot["rows"]
            if r["action_key"] == "rc:" + cell["operation_id"]
        ),
        None,
    )


def track(campaign, name, process):
    resource = {"pid": process.pid, "ticks": ticks(process.pid)}
    campaign.update(resources={**campaign.state["resources"], name: resource})
    return resource


def normal(campaign):
    """Never stop a runner outside the manifest's normal or exact fault identity."""
    cfg = safe_config()
    normal_bin = campaign.dir / "normal-runner"
    expected = campaign.manifest["normal"]["sha256"]
    require(
        cfg["server"]["unix_socket"] == campaign.manifest["normal"]["socket"],
        "deployment endpoint changed",
    )
    live = serving(cfg)
    if live and live["fault_file"]:
        record = campaign.state["resources"].get("fault")
        require(
            record
            and live["fault_file"] == record["file"]
            and live["sha256"] == campaign.manifest["fault_sha256"],
            "foreign fault deployment",
        )
        campaign.intent("stop-owned-fault", file=record["file"], pid=live["pid"])
        launcher(campaign, "stop")
        live = None
    if live:
        require(live["sha256"] == expected, "foreign normal runner")
        return live
    campaign.intent("restore-normal", sha256=expected)
    launcher(
        campaign,
        "start",
        "--restore-binary",
        normal_bin,
        "--sha256",
        expected,
        timeout=45,
    )
    ready = serving(cfg)
    require(
        ready and not ready["fault_file"] and ready["sha256"] == expected,
        "normal runner restore incomplete",
    )
    return ready


def container_state(cell, container):
    require(
        isinstance(container, str) and re.fullmatch("[a-f0-9]{64}", container),
        "unverified container id",
    )
    fmt = "{{json .Id}} {{json .Name}} {{json .State.Running}} {{json .State.Pid}} {{json .Config.Labels}}"
    out = docker(DOCKER, "container", "inspect", "--format", fmt, container)
    identity, name, running, pid, labels = map(
        json.loads, out.stdout.strip().split(" ", 4)
    )
    require(
        identity == container
        and labels.get("forge.runtime") == "1"
        and labels.get("forge.operation_id") == cell["operation_id"],
        "wrong workload identity",
    )
    return {"container_id": identity, "name": name, "running": running, "pid": pid}


def release_barrier(cell, container):
    state = container_state(cell, container)
    require(state["running"] and state["pid"] > 0, "workload did not remain held")
    value = cell["nonce"] + " " + cell["operation_id"]
    code = 'import pathlib,sys; p=pathlib.Path("/tmp/release-"+sys.argv[1]); p.write_text(sys.argv[2])'
    docker(DOCKER, "exec", container, "python", "-IB", "-c", code, cell["nonce"], value)


class Trial:
    def __init__(self, campaign, cell, index, url):
        self.c, self.cell, self.index = campaign, cell, index
        self.out = private_dir(campaign.dir / f"trial-{index:02d}")
        self.runtime = private_dir(
            Path("/tmp") / ("hf-b12-" + campaign.id[:12] + f"-{index:02d}")
        )
        cfg = {
            "cell": cell,
            "serve": str(self.runtime / "control"),
            "readSocket": str(self.runtime / "read"),
            "sourceDigest": campaign.manifest["source_digest"],
            "journal": campaign.manifest["journal"],
            "directory": str(self.out),
            "deploy": str(DEPLOY),
        }
        self.cfg = self.out / "trial.json"
        persist(self.cfg, cfg, immutable=True)
        self.env = dict(
            os.environ,
            HF_MATRIX_TRIAL=str(self.cfg),
            HF_MATRIX_PG=url,
            HF_MATRIX_WORKER=os.urandom(32).hex(),
            HF_MATRIX_ADMIN=os.urandom(32).hex(),
            HF_MATRIX_READER=os.urandom(32).hex(),
            HF_MATRIX_SESSION=os.urandom(32).hex(),
        )
        self.env.pop("HOLDFAST_POOL_FD", None)
        self.counter = 0
        self.log_prefix = ""
        self.server = None
        self.children = []
        self.rendezvous = None

    def launch(self, mode, *args, fault=None, worker=False):
        self.counter += 1
        stem = self.out / f"{self.log_prefix}{self.counter:03d}-{mode}"
        stdout, stderr = stem.with_suffix(".stdout"), stem.with_suffix(".stderr")
        env = self.env.copy()
        env.pop("HOLDFAST_FAILPOINT", None)
        if worker:
            for key in ("HF_MATRIX_ADMIN", "HF_MATRIX_READER"):
                env.pop(key, None)
        if fault:
            env["HOLDFAST_FAILPOINT"] = fault
        self.c.intent("launch-" + mode, trial=self.index, stdout=stdout.name)
        reader, writer = os.pipe()
        try:
            with stdout.open("wb") as out, stderr.open("wb") as err:
                process = subprocess.Popen(
                    [
                        "/usr/bin/python3",
                        "-IB",
                        Path(__file__).with_name("worker_gate.py"),
                        str(reader),
                        NODE,
                        "--import",
                        "tsx",
                        "src/cli/matrixTrial.ts",
                        mode,
                        *map(str, args),
                    ],
                    cwd=EXECUTOR,
                    env=env,
                    stdin=subprocess.DEVNULL,
                    stdout=out,
                    stderr=err,
                    close_fds=True,
                    pass_fds=(reader,),
                )
            self.children.append(process)
            track(self.c, mode, process)
            os.write(writer, b"1")
        finally:
            os.close(reader)
            os.close(writer)
        return process, stdout, stderr

    def finish(self, job, timeout=130, expect=0):
        process, out, err = job
        status = process.wait(timeout=timeout)
        require(
            status == expect,
            f"{out.name}: actual exit {status}, expected {expect}; see {err}",
        )
        lines = out.read_text().splitlines()
        return json.loads(lines[-1]) if lines else None

    def command(self, mode, *args, worker=False):
        return self.finish(self.launch(mode, *args, worker=worker))

    def explain(self, expected_exit=0):
        path = self.out / (
            "explain.json" if expected_exit == 0 else "explain-before.json"
        )
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("DATABASE_URL", "HF_MATRIX_PG", "HOLDFAST_POOL_FD")
        }
        env.update(
            HOLDFAST_EXPLAIN_SOCKET=str(self.runtime / "read"),
            HOLDFAST_EXPLAIN_TOKEN=self.env["HF_MATRIX_READER"],
        )
        res = subprocess.run(
            [
                NODE,
                "--import",
                "tsx",
                "src/cli/explain.ts",
                "--operation-id",
                self.cell["operation_id"],
            ],
            cwd=EXECUTOR,
            env=env,
            capture_output=True,
            text=True,
            timeout=35,
            check=False,
        )
        require(
            res.returncode == expected_exit
            and (not res.stdout if expected_exit else not res.stderr),
            f"explain exit {res.returncode}, expected {expected_exit}",
        )
        doc = json.loads(res.stderr if expected_exit else res.stdout)
        persist(path, doc)
        return doc

    def start_server(self):
        job = self.launch("supervise")
        self.server = job[0]

        def ready():
            require(
                self.server.poll() is None,
                "private supervisor failed; see " + str(job[2]),
            )
            return b"ready\n" in job[1].read_bytes()

        wait_until(ready, 45, "private supervisor")

    def arm(self, stage):
        c = self.cell
        cfg = safe_config()
        directory = private_dir(Path(cfg["root_dir"]) / "operator-faults")
        path = directory / ("b12-" + self.c.id + f"-{self.index}.json")
        wait = self.out / "runner-wait.json"
        plan = {
            "point": stage,
            "action": "exit",
            "tenant_id": c["tenant"],
            "run_id": c["runner_run"],
            "workspace_id": c["workspace"],
            "operation_id": c["operation_id"],
            "epoch": 1,
            "expires_at": (datetime.now(UTC) + timedelta(minutes=5))
            .isoformat()
            .replace("+00:00", "Z"),
        }
        if stage == "after_docker_start":
            plan["rendezvous"] = c["nonce"]
        resource = {"file": str(path), "wait": str(wait), "cell": self.index}
        self.c.update(resources={**self.c.state["resources"], "fault": resource})
        self.c.intent("arm", **resource)
        persist(self.out / "fault-plan.json", plan, immutable=True)
        persist(path, plan, immutable=True)
        base = normal(self.c)
        self.c.intent("stop-normal", pid=base["pid"], ticks=base["ticks"])
        launcher(self.c, "stop")
        self.c.intent("start-fault", file=str(path))
        launcher(
            self.c,
            "start",
            "--restore-binary",
            self.c.dir / "fault-runner",
            "--sha256",
            self.c.manifest["fault_sha256"],
            "--fault-file",
            path,
            "--wait-file",
            wait,
            timeout=45,
        )
        actual = serving(cfg)
        require(
            actual and actual["fault_file"] == str(path),
            "fault runner identity mismatch",
        )
        wrapper = int(
            (
                Path("/run/user") / str(os.getuid()) / "holdfast-runner.wrapper.pid"
            ).read_text()
        )
        actual["wrapper_pid"] = wrapper
        actual["wrapper_ticks"] = ticks(wrapper)
        require(actual["wrapper_ticks"], "rootless wrapper not live")
        self.c.update(
            resources={
                **self.c.state["resources"],
                "fault": dict(resource, serving=actual),
            }
        )
        return path, wait, actual

    def acknowledge(self, path):
        cell = self.cell

        def ready():
            row = original(workspace(cell), cell)
            if not row or not row["container_id"]:
                return
            container = row["container_id"]
            state = container_state(cell, container)
            if not state["running"]:
                return
            observed = docker(
                DOCKER,
                "exec",
                container,
                "cat",
                "/tmp/ready-" + cell["nonce"],
                check=False,
            )
            if observed.returncode:
                return
            require(
                observed.stdout == cell["nonce"] + " " + cell["operation_id"],
                "wrong ready marker",
            )
            return container

        container = wait_until(ready, 80, "fsynced workload ready")
        require(not Path(str(path) + ".used").exists(), "fault consumed before ready")
        witness = {
            "operation_id": cell["operation_id"],
            "container_id": container,
            "ready_ns": time.monotonic_ns(),
        }
        persist(self.out / "ready-observation.json", witness)
        witness["ack_ns"] = time.monotonic_ns()
        persist(
            Path(str(path) + ".ready"),
            {
                "nonce": cell["nonce"],
                "operation_id": cell["operation_id"],
                "container_id": container,
            },
            immutable=True,
        )
        self.rendezvous = witness
        return container

    def offline_close(self, path):
        c = self.cell
        before = original(workspace(c), c)
        require(
            before
            and before["status"] == "unknown"
            and before["docker_start_intent"] == 1
            and before["container_id"],
            "wrong operator incident",
        )
        self.c.intent(
            "operator-close", operation=c["operation_id"], marker=str(path) + ".used"
        )
        normal(self.c)
        launcher(self.c, "stop")
        try:
            cmd = [
                "/usr/bin/rootlesskit",
                "--net=host",
                "--propagation=rslave",
                self.c.dir / "fault-runner",
                "-config",
                DEPLOY / "var/local/runner.json",
                "-operator-close",
                "-operation",
                c["operation_id"],
                "-fault-marker",
                str(path) + ".used",
                "-reason",
                "matrix after_start_intent",
            ]
            result = run(cmd, check=False, timeout=40)
            (self.out / "operator-close.log").write_text(result.stdout + result.stderr)
            require(result.returncode == 0, "scoped offline close failed")
        finally:
            normal(self.c)
        closed = original(workspace(c), c)
        require(
            closed["status"] == "cancelled"
            and closed["result_json"].get("operator_closed") is True
            and not closed["result_json"].get("never_started"),
            "operator closure lacks terminal proof",
        )
        persist(self.out / "operator-terminal.json", closed)

    def execute(self):
        c = self.cell
        op = c["operation_id"]
        point = c["point"]
        case = c["case"]
        self.c.update(active=self.index)
        self.start_server()
        self.command("prepare")
        prepared = workspace(c)
        require(
            prepared["workspace"]["epoch"] == 1 and prepared["lease"]["released"] == 0,
            "prepare did not allocate trial workspace",
        )
        persist(self.out / "prepared.json", prepared)
        runner_cut = point in (2, 3, 4, 5)
        stage = STAGES.get(point, c["cut"])
        if runner_cut:
            path, wait_file, serving_id = self.arm(stage)
        kill = c["cut"] if c["kernel"] else stage if point == 6 and not case else None
        child = self.launch("submit", worker=True, fault=kill)
        when = None
        death = None
        kernel = None
        received_sha = None
        if runner_cut:
            if point == 4:
                self.acknowledge(path)
            wait_until(wait_file.exists, 110, "runner process wait status")
            status = load(wait_file)
            marker = load(Path(str(path) + ".used"))
            require(
                status["status"] == 86
                and status["wrapper_pid"] == serving_id["wrapper_pid"]
                and ticks(status["wrapper_pid"]) != serving_id["wrapper_ticks"]
                and marker["pid"] == serving_id["pid"]
                and marker["operation_id"] == op
                and marker["point"] == stage
                and marker["workspace_id"] == c["workspace"]
                and marker["tenant_id"] == c["tenant"]
                and marker["run_id"] == c["runner_run"]
                and marker["epoch"] == 1
                and ticks(serving_id["pid"]) != serving_id["ticks"],
                "runner death not verified",
            )
            persist(self.out / "consumed-marker.json", marker, immutable=True)
            when = status["observed_ns"]
            death = {
                "pid": marker["pid"],
                "exit": 86,
                "wrapper_pid": status["wrapper_pid"],
                "stage": stage,
                "monotonic_ns": when,
                "at": marker["observed_at"],
            }
            if point == 4:
                w = self.rendezvous
                held = container_state(c, w["container_id"])
                require(
                    held["running"] and held["pid"] > 0,
                    "held workload missing after runner death",
                )
                w.update(
                    held_container_id=held["container_id"], held_ns=time.monotonic_ns()
                )
                persist(self.out / "held.json", w)
                release_barrier(c, w["container_id"])
                w["release_ns"] = time.monotonic_ns()
                persist(self.out / "released-barrier.json", w)
            self.finish(child)
        elif kill:
            require(
                child[0].wait(timeout=100) == -signal.SIGKILL,
                "kernel worker survived the cut: " + str(child[2]),
            )
            when = time.monotonic_ns()
            marker = json.loads(child[1].read_text().splitlines()[-1])
            require(
                marker["pid"] == child[0].pid and marker["failpoint"] == kill,
                "wrong worker death marker",
            )
            death = {
                "pid": child[0].pid,
                "exit": -9,
                "stage": kill,
                "monotonic_ns": when,
                "at": utc(),
            }
            if point == 6:
                reply = json.loads(marker["observation"])
                require(
                    reply["operationId"] == op and reply["status"] == "SUCCEEDED",
                    "worker observed a different receipt",
                )
                received_sha = json.loads(reply["receipt"])["sha256"]
        else:
            self.finish(child)
        independent = workspace(c)
        snap = self.command("snapshot")
        row = original(independent, c)
        ledger = claim(snap, c)
        persist(
            self.out / "before.json",
            {"runner": independent, "harness": snap, "death": death},
        )
        require(
            not ledger or ledger["result_json"]["attempts"][-1]["phase"] != "settled",
            "fault escaped local outcome boundary",
        )
        if case == "lost-reply" or point in (5, 6):
            require(
                row is not None
                and row["status"] == "succeeded"
                and row["receipt_json"],
                "missing independently committed receipt",
            )
        if case == "lost-request" or c["kernel"]:
            require(row is None, "work admitted before original lost request")
        if point == 2:
            require(
                row
                and row["status"] == "prepared"
                and not row["dispatch_started"]
                and not row["docker_start_intent"],
                "wrong PREPARED cut",
            )
        if point == 3:
            require(
                row
                and row["docker_start_intent"]
                and row["container_id"]
                and not (row["receipt_json"] or {}).get("sha256"),
                "wrong start intent cut",
            )
        before_trace = [
            e
            for e in load_lines(self.out / "transport.jsonl")
            if e["detail"].get("operationId") == op
            and (when is None or int(e["ns"]) <= when)
        ]
        terminal_replies = sum(
            e["event"] in ("start_reply", "inspect_reply")
            and e["detail"].get("status") in ("SUCCEEDED", "CANCELLED", "FAILED")
            for e in before_trace
        )
        if death:
            death.update(operation_id=op, point=point, trial=c["trial"])
        if c["kernel"]:
            reserved = 1 if c["cut"] == "after_pending_commit" else 0
            require(bool(ledger) == bool(reserved), "wrong paid crash boundary")
            if ledger:
                require(
                    ledger["result_json"]["attempts"][0]["sends"] == 0,
                    "unexpected send permit",
                )
            require(
                snap["run"]["budget_json"]["used"]["toolCalls"] == 1,
                "original budget charge missing",
            )
            exp = self.explain(3)
            require(exp.get("code") == "explain_unsettled", "not a paid pending action")
            kernel = {
                "profile": c["profile"],
                "paid_key": op,
                "paid_units_before": snap["run"]["budget_json"]["used"]["toolCalls"],
                "pre_crash_starts": sum(e["event"] == "start" for e in before_trace),
                "reserved_attempts": reserved,
                "explain_before_exit": 3,
            }
        if runner_cut:
            normal(self.c)
        watcher = self.launch("watch")
        wait_until(
            lambda: b"watching\n" in watcher[1].read_bytes(), 12, "settlement observer"
        )
        end = time.monotonic() + 120 if when is None else when / 1e9 + 120
        while watcher[0].poll() is None:
            require(time.monotonic() < end, "recovery interval exceeded")
            self.command("recover", worker=True)
            if watcher[0].poll() is None:
                time.sleep(1)
        observation = self.finish(watcher)
        settled = int(observation["settled_ns"])
        final = self.command("snapshot")
        rc = claim(final, c)
        require(
            rc and rc["result_json"]["attempts"][-1]["phase"] == "settled",
            "durable disposition missing",
        )
        body = rc["result_json"]
        attempts = [a["operationId"] for a in body["attempts"]]
        require(attempts[0] == op, "operation ID changed")
        no_repeat = len(self.starts())
        self.command("recover", worker=True)
        repeat_starts = len(self.starts()) - no_repeat
        require(repeat_starts == 0, "settled replay sent new work")
        explanation = self.explain()
        persist(
            self.out / "settled.json",
            {"harness": final, "runner": workspace(c), "observation": observation},
        )
        if kernel:
            delivered = load_lines(self.out / "model-observations.jsonl")
            before_decisions = sum(
                e["type"] == "resume_accepted" for e in snap["events"]
            )
            after_decisions = sum(
                e["type"] == "resume_accepted" for e in final["events"]
            )
            expected = {
                "operationId": op,
                "status": "SUCCEEDED",
                "receipt": body["operation"]["receiptRef"],
            }
            certified = original(workspace(c), c)
            require(
                certified
                and certified["receipt_json"]["sha256"]
                == json.loads(expected["receipt"])["sha256"],
                "model result cannot be tied to runner receipt",
            )
            kernel.update(
                model_received_result=delivered == [expected],
                paid_units_after=final["run"]["budget_json"]["used"]["toolCalls"],
                post_crash_approvals=after_decisions - before_decisions,
                status=final["run"]["status"],
            )
        resolution = None
        if point == 3:
            require(
                body["outcome"] == "manual" and explanation["outcome"] == "manual",
                "operator close preceded manual evidence",
            )
            self.offline_close(path)
            resolution = "operator_closed"
        current = workspace(c)["workspace"]
        require(
            not current["active_operation"], "nonterminal operation before effect read"
        )
        starts = self.starts()
        lines = self.command("read-effect", current["revision"])
        self.c.intent(
            "release-workspace",
            workspace=c["workspace"],
            slot=prepared["lease"]["slot_id"],
        )
        self.command("release")
        released = workspace(c)
        require(released["lease"]["released"] == 1, "workspace lease still occupied")
        result = {
            "point": point,
            "trial": c["trial"],
            "operation_id": op,
            "attempts": attempts,
            "effect_lines": lines,
            "outcome": body["outcome"],
            "reason": body.get("reason"),
            "runner_error": body.get("runnerError"),
            "death": death,
            "settled_ns": settled,
            "recovery_ms": (settled - when) / 1e6 if when else None,
            "operator_resolution": resolution,
            "explain": "explain/" + op + ".json",
            "repeat_starts": repeat_starts,
            "starts": starts,
            "before": {
                "local": ledger["status"] if ledger else None,
                "runner": row["status"].upper() if row else None,
                "start_intent": bool(row and row["docker_start_intent"]),
                "dispatched": bool(row and row["dispatch_started"]),
            },
            "checkpoint": {
                "status": final["run"]["status"],
                "result": final["run"]["budget_json"].get("result"),
            },
            "events": [
                {
                    "type": e["type"],
                    "reason": e["payload_json"].get("reason"),
                    **{
                        k: e["payload_json"][k]
                        for k in ("actionKey", "operationId")
                        if k in e["payload_json"]
                    },
                }
                for e in final["events"]
            ],
        }
        if point in (5, 6):
            result["before"].update(
                receipt_sha256=row["receipt_json"]["sha256"],
                terminal_replies=terminal_replies,
                received_sha256=received_sha,
            )
        if kernel:
            result["kernel"] = kernel
        if point == 2:
            result["first_terminal"] = body["attempts"][0].get("terminal")
        if self.rendezvous:
            result["rendezvous"] = self.rendezvous
        persist(self.out / "result.json", result, immutable=True)
        self.c.update(completed=self.c.state["completed"] + [self.index], active=None)
        return result, explanation

    def starts(self):
        return [
            v["detail"]
            for v in load_lines(self.out / "transport.jsonl")
            if v["event"] in ("start", "dropped_start")
            and v["detail"]["operationId"]
            in [self.cell["operation_id"] + s for s in ("", "-a2", "-a3")]
        ]

    def stop(self):
        for process in reversed(self.children):
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def load_lines(path):
    return (
        [json.loads(line) for line in path.read_text().splitlines() if line]
        if path.is_file()
        else []
    )
