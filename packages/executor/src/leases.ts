// workspace_leases is the control-plane record of who may mint a grant.
// The runner never reads this table; it checks the grant and its own journal.

export interface WorkspaceLease {
  workspaceId: string;
  tenantId: string;
  runId: string;
  runner: string;
  epoch: number;
  leaseUntil: Date;
}

export interface LeaseStore {
  get(workspaceId: string): Promise<WorkspaceLease | null>;
  insert(row: WorkspaceLease): Promise<void>;
  /** Extend lease_until for the row that is still at epoch. Returns false if it is not. */
  renew(workspaceId: string, epoch: number, leaseUntil: Date): Promise<boolean>;
  /** Move a row from nextEpoch-1 to nextEpoch. Returns false if it was not at nextEpoch-1. */
  advance(workspaceId: string, nextEpoch: number, leaseUntil: Date, runner: string): Promise<boolean>;
}

interface SqlQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; rowCount: number | null }>;
}

interface LeaseRow extends Record<string, unknown> {
  workspace_id: string;
  tenant_id: string;
  run_id: string;
  runner: string;
  epoch: number | string;
  lease_until: Date | string;
}

function mapLease(row: LeaseRow): WorkspaceLease {
  const leaseUntil = row.lease_until instanceof Date ? row.lease_until : new Date(row.lease_until);
  return {
    workspaceId: row.workspace_id,
    tenantId: row.tenant_id,
    runId: row.run_id,
    runner: row.runner,
    epoch: Number(row.epoch),
    leaseUntil,
  };
}

export function sqlLeaseStore(db: SqlQueryable): LeaseStore {
  return {
    async get(workspaceId) {
      const result = await db.query(
        `SELECT workspace_id, tenant_id, run_id, runner, epoch, lease_until
         FROM workspace_leases WHERE workspace_id = $1`,
        [workspaceId],
      );
      const row = result.rows[0] as LeaseRow | undefined;
      return row ? mapLease(row) : null;
    },
    async insert(row) {
      await db.query(
        `INSERT INTO workspace_leases (workspace_id, tenant_id, run_id, runner, epoch, lease_until)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [row.workspaceId, row.tenantId, row.runId, row.runner, row.epoch, row.leaseUntil],
      );
    },
    async renew(workspaceId, epoch, leaseUntil) {
      const result = await db.query(
        `UPDATE workspace_leases SET lease_until = $3 WHERE workspace_id = $1 AND epoch = $2`,
        [workspaceId, epoch, leaseUntil],
      );
      return result.rowCount === 1;
    },
    async advance(workspaceId, nextEpoch, leaseUntil, runner) {
      const result = await db.query(
        `UPDATE workspace_leases SET epoch = $3, lease_until = $4, runner = $5
         WHERE workspace_id = $1 AND epoch = $2`,
        [workspaceId, nextEpoch - 1, nextEpoch, leaseUntil, runner],
      );
      return result.rowCount === 1;
    },
  };
}
