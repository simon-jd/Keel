import { Client } from 'pg';
import { actionKey, canonical, hash } from 'runtime/actions';
import { verifiedPaidDisposition } from './closedPaid.js';
import { display, validClaim, type Claim } from './claims.js';
import { formatGoTime, toOperation } from './runnerExecutor.js';
import { mintGrant } from './grant.js';
import { RunnerError, type RunnerClient } from './runnerClient.js';
import { isInstalledOwner, publishedLineage, sameAssignmentId, type WorkspaceOwner } from './assignment.js';
import type { Operation, WorkspaceBinding } from './types.js';

export interface TimelineEntry {
  at: string;
  plane: 'harness' | 'runner' | 'mcp' | 'bridge';
  event: string;
  detail: unknown
}
export type ExplainId = {
  sessionId: string
} | { operationId: string };
interface Observation {
  binding: WorkspaceBinding;
  operationId: string;
  leaseUntil: Date
}
interface ActionView {
  key: string;
  outcome: 'receipt' | 'resent' | 'manual' | 'pending';
  reason?: string;
  at: string
}
export interface ExplainSnapshot {
  timeline: TimelineEntry[];
  actions: ActionView[];
  observations: Observation[]
}
export interface ScopedExplainReader {
  readSnapshot(id: ExplainId): Promise<ExplainSnapshot>
}
export interface ExplainDeps {
  reader: ScopedExplainReader;
  inspectOperation?: (b: WorkspaceBinding, id: string, leaseUntil: Date) => Promise<Operation | null>;
  now?: () => Date;
}
export class ExplainError extends Error {
  constructor(
    readonly code: 'not_found' | 'explain_unsettled' | 'explain_invalid_state' | 'forbidden',
    readonly actions?: ActionView[]) {
    super(code);
  }
}
export function createInspectOperation(o: {
  client: Pick<RunnerClient, 'inspectOperation'>; owner: WorkspaceOwner; signingKey: Uint8Array;
  now?: () => Date
}) {
  return async (b: WorkspaceBinding, id: string, leaseUntil: Date): Promise<Operation | null> => {
    const current = o.owner.binding, now = o.now?.() ?? new Date();
    const expires = new Date(Math.min(now.getTime() + 60_000, leaseUntil.getTime() - 1000));
    if (
      !isInstalledOwner(o.owner) || current.tenantId !== b.tenantId || current.runId !== b.runId ||
      current.workspaceId !== b.workspaceId || current.epoch !== b.epoch || !(expires > now))
      throw new ExplainError('forbidden');
    const grant = mintGrant(
      { ...b, permissions: ['inspect'], issuedAt: formatGoTime(now), expiresAt: formatGoTime(expires) },
      o.signingKey);
    try {
      return toOperation(await o.client.inspectOperation({ ...b, capabilityGrant: grant }, id));
    } catch (e) {
      if (e instanceof RunnerError && e.reason === 'not_found') return null;
      throw e;
    }
  };
}

function invalid(): never {
  throw new ExplainError('explain_invalid_state');
}
export function scopedExplainReader(
  connectionString: string, tenantId: string, permittedRun?: string): ScopedExplainReader {
  if (!tenantId) throw new ExplainError('forbidden');
  return {
    async readSnapshot(id) {
      const session = 'sessionId' in id ? id.sessionId : null, op = 'operationId' in id ? id.operationId : null;
      if (
        (session !== null && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session)) ||
        (op !== null && !/^[a-f0-9]{64}(?:-a[23])?$/.test(op)))
        throw new ExplainError('not_found');
      const db = new Client({ connectionString });
      await db.connect();
      const timeline: TimelineEntry[] = [], actions: ActionView[] = [], observations: Observation[] = [];
      try {
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const params = [tenantId, permittedRun ?? null, session, op];
        const eligible =
          'WITH eligible AS MATERIALIZED (SELECT id FROM runs WHERE tenant_id=$1 AND ($2::uuid IS NULL OR id=$2) AND ($3::uuid IS NULL OR id=$3)) ';
        const claims = await db.query<Claim & { at: Date }>(
          eligible + 'SELECT a.*,a.updated_at AS at FROM eligible e JOIN actions a ON a.run_id=e.id ' +
          "WHERE a.tool='reconcile' AND ($4::text IS NULL OR a.action_key='rc:'||$4 OR EXISTS (SELECT 1 FROM " +
          "jsonb_array_elements(CASE WHEN jsonb_typeof(a.result_json->'attempts')='array' THEN a.result_json->'attempts' ELSE '[]'::jsonb END) t " +
          "WHERE t->>'operationId'=$4)) ORDER BY a.action_key",
          params);
        const paid = await db.query(
          eligible +
          "SELECT v.run_id,v.created_at,v.payload_json AS pin,n.recipe,n.digest,n.assignment_id,a.tool,a.args_hash,a.status,a.updated_at AS action_at,a.result_json AS bare_result,s.payload_json AS step FROM eligible e JOIN run_events v " +
          "ON v.run_id=e.id AND v.type='executor_reservation' JOIN executor_enrollments n ON n.run_id=e.id AND n.tenant_id=$1 " +
          "LEFT JOIN actions a ON a.run_id=e.id AND a.action_key=v.payload_json->>'actionKey' LEFT JOIN steps s ON s.run_id=e.id AND s.kind='tool' AND s.seq::text=v.payload_json->>'seq' " +
          "WHERE $4::text IS NULL OR v.payload_json->>'actionKey'=$4 OR v.payload_json->>'actionKey'=ANY($5::text[]) ORDER BY v.seq",
          [...params, claims.rows.map(row => row.action_key.slice(3))]);
        const closedPaid = await db.query(
          eligible +
          "SELECT a.run_id,a.action_key,a.tool,a.args_hash,a.status,a.result_json AS result,s.payload_json AS step,s.status AS step_status,s.seq " +
          "FROM eligible e JOIN executor_enrollments n ON n.run_id=e.id AND n.tenant_id=$1 JOIN actions a ON a.run_id=e.id " +
          "LEFT JOIN steps s ON s.run_id=e.id AND s.seq::text=a.result_json->>'seq' AND s.kind='tool' " +
          "WHERE a.result_json->>'kind' IN ('executor_local_close','executor_manual') AND ($4::text IS NULL OR a.action_key=$4)",
          params);
        const keys = new Set<string>(), paidKeys = new Set<string>();
        for (const row of claims.rows) {
          try {
            validClaim(row);
          } catch {
            invalid();
          }
          const b = row.result_json, k = row.action_key.slice(3), out = display(row),
            last = row.at.toISOString();
          if (b.binding.tenantId !== tenantId || keys.has(k)) invalid();
          const registration = b.toolBinding ? 'executor_enrollments' : 'executor_direct_runs';
          const ownership = await db.query(
            'SELECT original.request AS original,enrolled.request AS enrolled FROM ' + registration + ' reg ' +
            'JOIN executor_assignments enrolled ON enrolled.id=reg.assignment_id JOIN executor_assignments original ON original.id=$3 ' +
            'WHERE reg.run_id=$1 AND reg.tenant_id=$2',
            [row.run_id, tenantId, b.binding.initialAssignmentId]);
          const source = ownership.rows[0];
          if (
            !source ||
            [source.original, source.enrolled].some(
              req => req.runner !== b.binding.runner || req.journalId !== b.binding.journalId ||
                req.binding.tenantId !== tenantId || req.binding.workspaceId !== b.binding.workspaceId ||
                req.binding.runId !== b.binding.runId))
            invalid();
          const tool = b.toolBinding;
          if (
            tool &&
            !paid.rows.some(
              p => p.run_id === row.run_id && p.pin.actionKey === k && sameAssignmentId(p.pin.assignmentId, b.binding.initialAssignmentId) && p.pin.tool === tool.tool &&
                p.pin.argsHash === tool.argsHash && p.pin.adapterVersion === tool.adapterVersion &&
                canonical(p.pin.request?.args ?? null) === canonical(b.original.args)))
            invalid();
          keys.add(k);
          for (const a of b.attempts) {
            timeline.push({
              at: a.at,
              plane: 'harness',
              event: 'attempt_reserved',
              detail: { actionKey: k, operationId: a.operationId, epoch: a.epoch }
            });
            for (const w of a.windows.slice(1))
              timeline.push({
                at: w.openedAt,
                plane: 'harness',
                event: 'window_renewed',
                detail: { actionKey: k, operationId: a.operationId, deadlineMs: w.deadlineMs }
              });
          }
          const events = await db.query(
            'SELECT seq,type,payload_json,created_at FROM run_events WHERE run_id=$1 AND payload_json->>\'actionKey\'=$2 ORDER BY seq',
            [row.run_id, k]);
          if (out.outcome === 'manual') {
            const incidents = events.rows.filter(e => e.type === 'reconciliation');
            if (
              incidents.length !== 1 || incidents[0].payload_json.reason !== out.reason ||
              incidents[0].payload_json.operationId !== out.operationId)
              invalid();
          }
          for (const e of events.rows)
            timeline.push(
              { at: e.created_at.toISOString(), plane: 'harness', event: e.type, detail: e.payload_json });
          actions.push(
            { key: k, at: last, outcome: out.outcome, ...(out.reason ? { reason: out.reason } : {}) });
          timeline.push({
            at: last,
            plane: 'harness',
            event: 'action',
            detail: { actionKey: k, outcome: out.outcome, status: row.status, operationId: out.operationId }
          });
          const l = await db.query(
            'SELECT epoch,lease_until FROM workspace_leases WHERE workspace_id=$1 AND tenant_id=$2 AND run_id=$3 AND runner=$4',
            [b.binding.workspaceId, b.binding.tenantId, b.binding.runId, b.binding.runner]);
          for (const a of b.attempts) {
            if (a.phase === 'settled' && !a.sends && !a.terminal && b.reason === 'session_closed_before_send')
              continue;
            const epoch = l.rows[0]?.epoch ?? a.epoch, leaseUntil = l.rows[0]?.lease_until ?? new Date(0);
            observations.push({
              operationId: a.operationId,
              binding: { tenantId, workspaceId: b.binding.workspaceId, runId: b.binding.runId, epoch },
              leaseUntil
            });
          }
        }
        for (const c of closedPaid.rows) {
          if (keys.has(c.action_key)) invalid();
          const r = c.result;
          let outcome;
          try {
            outcome = await verifiedPaidDisposition(db, c);
          } catch {
            invalid();
          }
          keys.add(c.action_key);
          actions.push({ key: c.action_key, at: r.settledAt, outcome: outcome!.outcome, reason: r.reason });
          timeline.push({ at: r.settledAt, plane: 'harness', event: r.kind, detail: r });
        }
        for (const p of paid.rows) {
          const pin = p.pin;
          if (
            !p.step || pin.runId !== p.run_id || pin.recipe !== p.recipe || pin.recipeDigest !== p.digest ||
            (pin.request?.binding ? !await publishedLineage(db, p.assignment_id, pin.assignmentId, pin.request.binding) :
              pin.protocol === 'claim-before-send/v1' || !sameAssignmentId(pin.assignmentId, p.assignment_id)) || pin.tenantId !== tenantId || pin.tool !== p.tool ||
            p.step.name !== pin.tool || p.step.id !== pin.callId || pin.argsHash !== p.args_hash ||
            hash(p.step.args) !== pin.argsHash || paidKeys.has(pin.actionKey) ||
            actionKey(p.run_id, pin.seq, pin.tool, p.step.args) !== pin.actionKey)
            invalid();
          paidKeys.add(pin.actionKey);
          timeline.push({
            at: p.action_at.toISOString(),
            plane: 'harness',
            event: 'kernel_action',
            detail: { actionKey: pin.actionKey, tool: pin.tool, status: p.status }
          });
          if (keys.has(pin.actionKey)) continue;
          const at = p.created_at.toISOString();
          timeline.push({
            at,
            plane: 'harness',
            event: 'executor_reservation',
            detail: { actionKey: pin.actionKey, seq: pin.seq, tool: pin.tool }
          });
          const disposition = await db.query(
            "SELECT type,payload_json,created_at FROM run_events WHERE run_id=$1 AND payload_json->>'actionKey'=$2 AND type IN ('executor_local_close','reconciliation') ORDER BY seq",
            [p.run_id, pin.actionKey]);
          // A bare-only final disposition is authoritative only after its action,
          // step and any required event passed verifiedPaidDisposition above.
          if (disposition.rowCount) invalid();
          actions.push({ key: pin.actionKey, at, outcome: 'pending' });
        }
        if (!actions.length) throw new ExplainError('not_found');
        await db.query('COMMIT');
        return { timeline, actions, observations };
      } catch (error) {
        await db.query('ROLLBACK').catch(() => { });
        throw error;
      } finally {
        await db.end();
      }
    }
  };
}

export function explain(id: { sessionId: string } | { operationId: string }, deps: ExplainDeps):
  Promise<{ timeline: TimelineEntry[]; outcome: 'receipt' | 'resent' | 'rerun' | 'manual'; reason?: string }>;
export async function explain(id: ExplainId, deps: ExplainDeps) {
  const { actions, timeline, observations } = await deps.reader.readSnapshot(id);
  if (!actions.length) throw new ExplainError('not_found');
  if (actions.some(a => a.outcome === 'pending')) throw new ExplainError('explain_unsettled', actions);
  for (const o of observations) {
    const at = (deps.now?.() ?? new Date()).toISOString();
    try {
      if (!deps.inspectOperation) throw new ExplainError('forbidden');
      const seen = await deps.inspectOperation(o.binding, o.operationId, o.leaseUntil);
      timeline.push({
        at,
        plane: 'runner',
        event: 'inspect',
        detail: { operationId: o.operationId, status: seen?.status ?? 'absent', receipt: seen?.receiptRef }
      });
    } catch {
      timeline.push({ at, plane: 'runner', event: 'inspect_error', detail: { operationId: o.operationId } });
    }
  }
  const planes = { harness: 0, runner: 1, mcp: 2, bridge: 3 };
  timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || planes[a.plane] - planes[b.plane]);
  const manual = actions.filter(a => a.outcome === 'manual')
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.key.localeCompare(b.key))[0];
  if (manual) return { timeline, outcome: 'manual' as const, reason: manual.reason! };
  const outcome = actions.some(a => a.outcome === 'resent') ? 'resent' as const : 'receipt' as const;
  const reason = actions.length === 1 ? actions[0]!.reason : undefined;
  return { timeline, outcome, ...(reason ? { reason } : {}) };
}
