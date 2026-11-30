"""Observe the configured pool in one read-only transaction."""

import argparse
import json
import sqlite3
from pathlib import Path

DEFAULT = Path(
    "/home/postedism/Desktop/holdfast-data/runner-deploy/var/local/runner.db"
)


def read_pool(path, workspace=None):
    db = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    try:
        db.execute("BEGIN")
        slots = [r[0] for r in db.execute("SELECT id FROM volume_slots ORDER BY id")]
        leases = {
            r[0]: r[1]
            for r in db.execute(
                "SELECT slot_id,workspace_id FROM volume_leases WHERE released=0 ORDER BY slot_id"
            )
        }
        rows = db.execute(
            """
            SELECT l.slot_id,l.workspace_id,l.released,w.tenant_id,w.run_id,w.epoch,w.stopped,
                   w.active_operation,o.id AS operation_id,o.status,o.error,o.job_id,
                   o.dispatch_started,o.docker_start_intent,o.cancel_requested,
                   o.result_json,o.receipt_json
            FROM volume_leases l JOIN workspaces w ON w.id=l.workspace_id
            LEFT JOIN operations o ON o.workspace_id=w.id AND (o.id=w.active_operation OR (? IS NOT NULL AND o.id=?))
            WHERE ((? IS NULL AND l.released=0) OR l.workspace_id=?) ORDER BY l.slot_id,o.id
            """,
            (
                workspace and workspace[1],
                workspace and workspace[1],
                workspace and workspace[0],
                workspace and workspace[0],
            ),
        )
        facts = []
        for row in rows:
            value = dict(row)
            for key in ("result_json", "receipt_json"):
                value[key.removesuffix("_json")] = json.loads(value.pop(key) or "{}")
            facts.append(value)
        return {
            "journal": db.execute(
                "SELECT id FROM journal_identity WHERE singleton=1"
            ).fetchone()[0],
            "capacity": len(slots),
            "free": len(set(slots) - leases.keys()),
            "occupied": leases,
            "rows": facts,
        }
    finally:
        db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--journal", type=Path, default=DEFAULT)
    parser.add_argument("--stuck", action="store_true")
    parser.add_argument("--workspace-operation", nargs=2)
    args = parser.parse_args()
    state = read_pool(args.journal, args.workspace_operation)
    print(
        json.dumps(state) if args.stuck or args.workspace_operation else state["free"]
    )
