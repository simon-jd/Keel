import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { argsSha256, canonicalJson } from './canonicalJson.js';
import { sender, LostAuthority, type Claim } from './claims.js';
import { isInstalledOwner, type WorkspaceOwner } from './assignment.js';
import { transaction } from './database.js';
import { ExecutorError } from './fake.js';
import { mintGrant } from './grant.js';
import { sqlLeaseStore, type LeaseStore } from './leases.js';
import { materializeArgs, type EvidenceReader, type ReconcileBody, type AttemptRecord, type InvestigationFact } from './reconcileTypes.js';
import { RunnerError, type RunnerClient, type RunnerOperation } from './runnerClient.js';
import { formatGoTime, toOperation } from './runnerExecutor.js';
import { withClient } from './sessionSchema.js';

/** This connection, the advisory lock and the tenure belong to one local supervisor. */
export class SupervisorLease {
  readonly id = randomUUID();
  private live = true;
  private constructor(private db: Client, readonly runner: string, readonly journal: string) {
    db.on('end', () => {
      this.live = false;
    });
    db.on('error', () => {
      this.live = false;
    });
  }
  static async acquire(url: string, runner: string, journal: string) {
    if (!runner || !/^[0-9a-f]{64}$/.test(journal)) throw Error('invalid deployment enrollment');
    const db = new Client({ connectionString: url });
    await db.connect();
    const lease = new SupervisorLease(db, runner, journal);
    try {
      const lock = await db.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked', ['holdfast-supervisor:' + journal]);
      if (!lock.rows[0]?.locked) throw Error('deployment supervisor is busy');
      await transaction(db, async () => {
        const r = await db.query(
          'INSERT INTO executor_deployments(journal,runner,tenure) VALUES($1,$2,$3) ' +
          'ON CONFLICT(journal) DO UPDATE SET tenure=EXCLUDED.tenure WHERE executor_deployments.runner=EXCLUDED.runner RETURNING journal',
          [journal, runner, lease.id]);
        if (!r.rowCount) throw Error('deployment lineage changed');
      });
      return lease;
    } catch (error) {
      await db.end();
      throw error;
    }
  }
  async verify(db: Client) {
    if (!this.live) throw new LostAuthority('supervisor disconnected');
    const r = await db.query(
      'SELECT 1 FROM executor_deployments WHERE journal=$1 AND runner=$2 AND tenure=$3 FOR SHARE',
      [this.journal, this.runner, this.id]);
    if (!r.rowCount) throw new LostAuthority('supervisor fenced');
  }
  async close() {
    this.live = false;
    await this.db.end();
  }
}

/** RunnerExecutor's normal and ambiguous-start paths use the same fenced renewal. */
export function assignedLeaseStore(db: Client, owner: WorkspaceOwner, leader: SupervisorLease): LeaseStore {
  if (!isInstalledOwner(owner)) throw new ExecutorError('lease_fenced', 'unregistered receiver');
  const leases = sqlLeaseStore(db), b = owner.binding;
  return {
    async get(id) {
      if (id !== b.workspaceId) return null;
      return leases.get(id);
    },
    async insert() {
      throw new ExecutorError('lease_fenced', 'worker cannot assign a lease');
    },
    async advance() {
      return false;
    },
    async renew(id, epoch, until) {
      if (id !== b.workspaceId || epoch !== b.epoch) return false;
      return transaction(db, async () => {
        try {
          await leader.verify(db);
          await sender(db, owner, { tenant_id: b.tenantId }, leader.journal, leader.id);
        } catch (error) {
          if (error instanceof LostAuthority) return false;
          throw error;
        }
        return leases.renew(id, epoch, until);
      });
    }
  };
}

function matchesOperation(wire: RunnerOperation, b: ReconcileBody, a: AttemptRecord) {
  const req = wire.request, binding = b.binding;
  const args = materializeArgs(b.original, a.operationId);
  if (
    !req || wire.operationId !== a.operationId || req.tenantId !== binding.tenantId ||
    req.runId !== binding.runId || req.workspaceId !== binding.workspaceId || req.epoch < 1 ||
    req.epoch > a.epoch || req.expectedRevision !== a.expectedRevision ||
    req.policyVersion !== b.original.policyVersion || req.toolKind !== b.original.toolKind ||
    req.argsSha256 !== argsSha256(args) ||
    !Buffer.from(req.canonicalArgsJson).equals(Buffer.from(canonicalJson(args))) ||
    !a.windows.some(
      (w, i) => w.sends > 0 && w.deadlineMs === req.deadlineMs &&
        (w.senderEpochs?.includes(req.epoch) ?? (i === a.windows.length - 1 && req.epoch === a.epoch))))
    return false;
  if (wire.status === 'UNKNOWN') return Boolean(wire.error);
  const ref = wire.receipt;
  return ['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(wire.status) && ref.tenantId === binding.tenantId &&
    ref.runId === binding.runId && /^[0-9a-f]{64}$/.test(ref.sha256) &&
    ref.objectKey === [ref.tenantId, ref.runId, ref.sha256].join('/') && ref.byteSize > 0;
}

export function investigationReader(
  url: string, leader: SupervisorLease, client: Pick<RunnerClient, 'inspectOperation'>,
  signer: Uint8Array): EvidenceReader {
  return {
    async inspect(body, attempt): Promise<InvestigationFact> {
      const b = body.binding;
      if (b.journalId !== leader.journal || b.runner !== leader.runner) return { kind: 'unavailable' };
      return withClient(url, async db => {
        const claims = await db.query<Claim>(
          "SELECT run_id,result_json FROM actions WHERE action_key=$1 AND tool='reconcile' AND args_hash='reconcile'",
          ['rc:' + body.attempts[0]!.operationId]);
        const stored = claims.rows[0];
        if (!stored || canonicalJson(stored.result_json) !== canonicalJson(body)) return { kind: 'unavailable' };
        const epochs = await db.query(
          "SELECT request,target,revoked FROM executor_assignments WHERE workspace_id=$1 AND request->>'journalId'=$2 " +
          "AND request->'binding'->>'tenantId'=$3 AND request->'binding'->>'runId'=$4 ORDER BY target DESC NULLS LAST",
          [b.workspaceId, b.journalId, b.tenantId, b.runId]);
        // Only the bound transfer lineage supplies epochs. Live PG observations
        // never expand this set, and investigation tickets cannot execute work.
        const candidates = new Set<number>();
        for (const row of epochs.rows) {
          if (row.target !== null) candidates.add(row.target);
          if (row.request.expectedPriorEpoch !== null) candidates.add(row.request.expectedPriorEpoch);
        }
        for (const epoch of candidates) {
          if (!Number.isInteger(epoch) || epoch < 1 || epoch > 2147483647) continue;
          const requestId = randomUUID(), issued = new Date(), expires = new Date(issued.getTime() + 30_000);
          await transaction(db, async () => {
            await leader.verify(db);
            await db.query(
              'INSERT INTO executor_investigations(id,tenure,journal,run_id,action_key,operation_id,epoch,valid_until) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
              [
                requestId, leader.id, b.journalId, stored.run_id, body.attempts[0]!.operationId,
                attempt.operationId, epoch, expires
              ]);
          });
          const binding = { tenantId: b.tenantId, runId: b.runId, workspaceId: b.workspaceId, epoch };
          const grant = mintGrant(
            {
              ...binding,
              operationId: attempt.operationId,
              journalId: b.journalId,
              purpose: 'evidence',
              permissions: ['observe_operation'],
              issuedAt: formatGoTime(issued),
              expiresAt: formatGoTime(expires)
            },
            signer);
          try {
            const op =
              await client.inspectOperation({ ...binding, capabilityGrant: grant }, attempt.operationId);
            if (!matchesOperation(op, body, attempt)) return { kind: 'unavailable' };
            return {
              kind: op.status === 'UNKNOWN' ? 'incident' : 'terminal',
              operation: toOperation(op),
              tenure: leader.id,
              requestId,
              epoch
            };
          } catch (error) {
            if (error instanceof RunnerError && error.reason === 'workspace_retired')
              return { kind: 'retired-absent', tenure: leader.id, requestId, epoch };
            if (!(error instanceof RunnerError) || error.reason !== 'lease_fenced')
              return { kind: 'unavailable' };
          }
        }
        return { kind: 'unavailable' };
      });
    }
  };
}
