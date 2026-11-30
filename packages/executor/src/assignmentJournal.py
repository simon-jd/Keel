"""Read the local enrollment's immutable transfer evidence in one SQLite snapshot."""

import json
import sqlite3
import sys
from pathlib import Path


def read(journal, request):
    (identity,) = journal.execute(
        "SELECT id FROM journal_identity WHERE singleton=1"
    ).fetchone()
    if request is None:
        return identity
    binding = request["binding"]
    prior = request["expectedPriorEpoch"]
    if request["mode"] == "legacy-successor":
        if (
            journal.execute("PRAGMA user_version").fetchone() != (6,)
            or request["journalId"] != identity
        ):
            return None
        row = journal.execute(
            """
            SELECT CAST(epoch AS TEXT),tenant_id,run_id,id,source_id,profile_id,baseline_hash
            FROM workspaces w
            WHERE (w.tenant_id,w.run_id,w.id,w.source_id,w.profile_id,w.baseline_hash)=(?,?,?,?,?,?)
              AND w.transfer_birth_epoch IS NULL AND w.stopped=0 AND w.released=0 AND w.adopting=0
              AND NOT EXISTS (SELECT 1 FROM workspace_transfers t WHERE t.workspace=w.id)
            """,
            (
                binding["tenantId"],
                binding["runId"],
                binding["workspaceId"],
                request["sourceId"],
                request["profileId"],
                request["sourceDigest"],
            ),
        ).fetchone()
        if row is None or type(prior) is not int or row[0] != str(prior + 1):
            return None
        return dict(
            zip(
                (
                    "observedEpoch",
                    "tenantId",
                    "runId",
                    "workspaceId",
                    "sourceId",
                    "profileId",
                    "sourceDigest",
                ),
                row,
            ),
            journalId=identity,
        )
    if (
        journal.execute("PRAGMA user_version").fetchone() != (6,)
        or request["journalId"] != identity
        or type(prior) is not int
        or binding["epoch"] != prior + 1
        or request["mode"] != "adopt"
    ):
        return None
    row = journal.execute(
        """
        SELECT t.receipt
        FROM workspaces w JOIN workspace_transfers t ON (t.workspace,t.epoch)=(w.id,w.epoch)
        WHERE (w.tenant_id,w.run_id,w.id,w.epoch,w.source_id,w.profile_id,w.baseline_hash)
                = (?,?,?,?,?,?,?) AND t.prior_epoch=? AND t.request_id='' AND t.receipt IS NOT NULL
          AND w.adopting=0 AND w.stopped=0 AND w.released=0
        """,
        (
            binding["tenantId"],
            binding["runId"],
            binding["workspaceId"],
            binding["epoch"],
            request["sourceId"],
            request["profileId"],
            request["sourceDigest"],
            prior,
        ),
    ).fetchone()
    if row is None:
        return None
    receipt = json.loads(row[0])
    workspace, ref = receipt["workspace"], receipt["ref"]
    pinned = journal.execute(
        "SELECT ref_json FROM runner_artifacts WHERE object_key=?", (ref["object_key"],)
    ).fetchone()
    if pinned is None or json.loads(pinned[0]) != ref:
        return None
    return {
        "kind": "adopted",
        "noActiveOperations": receipt["no_active_operations"],
        "workspace": {
            "tenantId": workspace["tenant_id"],
            "runId": workspace["run_id"],
            "id": workspace["id"],
            "epoch": workspace["epoch"],
            "revision": workspace["revision"],
            "activeOperationId": workspace.get("active_operation", ""),
            "adopting": workspace["adopting"],
            "stopped": workspace["stopped"],
            "released": workspace["released"],
            "sourceId": workspace["source_id"],
            "profileId": workspace["profile_id"],
            "baselineSha256": workspace["baseline_hash"],
        },
        "receipt": {
            "tenantId": ref["tenant_id"],
            "runId": ref["run_id"],
            "kind": ref["kind"],
            "objectKey": ref["object_key"],
            "sha256": ref["sha256"],
            "byteSize": ref["size"],
        },
    }


if __name__ == "__main__":
    db = sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=ro", uri=True)
    try:
        db.execute("BEGIN")
        print(
            json.dumps(read(db, json.loads(sys.argv[2]) if len(sys.argv) > 2 else None))
        )
    finally:
        db.close()
