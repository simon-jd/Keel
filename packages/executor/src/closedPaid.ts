import type { Client } from 'pg';
import { publishedLineage, sameAssignmentId } from './assignment.js';
import { reconcileFailpoint } from './failpoints.js';
import { actionKey, hash } from 'runtime/actions';
import { insertRunEvents } from 'runtime/store';
import { checkOriginal, isClosed, loadRun } from './claims.js';
import { transaction, withLock } from './database.js';
import type { ReconcileOutcome } from './reconcileTypes.js';
import type { Enrollment, PaidBinding } from './reconcileContext.js';

interface Bare {
  action_key: string;
  tool: string;
  args_hash: string;
  status: string;
  result_json: { kind?: string; reason?: string } | null;
}
interface ClosedRow {
  action_key: string;
  run_id: string;
  tool: string;
  args_hash: string;
  status: string;
  seq: number;
  step_status: string;
  step: { id: string; name: string; args: unknown };
  result: {
    v: number; kind: string; runId: string; actionKey: string; seq: number; settledAt: string;
    reason: string
  };
}

/** Validate the irreversible local decision from its original paid step.
 * Both public readers use these checks before returning a saved disposition. */
export async function verifiedPaidDisposition(db: Client, row: ClosedRow): Promise<ReconcileOutcome> {
  const { result: r, step, action_key: key, run_id: id } = row, local = r?.kind === 'executor_local_close';
  const invalid = (): never => {
    throw new Error('invalid closed paid disposition');
  };
  if (
    !r || (!local && r.kind !== 'executor_manual') || !step || r.v !== 1 || r.runId !== id ||
    r.seq !== row.seq || r.actionKey !== key || !Number.isFinite(Date.parse(r.settledAt)) ||
    step.name !== row.tool || hash(step.args) !== row.args_hash ||
    actionKey(id, row.seq, row.tool, step.args) !== key ||
    (local ?
      row.status !== 'FAILED' || row.step_status !== 'FAILED' || r.reason !== 'session_closed_before_send' :
      row.status !== 'UNKNOWN' || row.step_status !== 'PENDING' || r.reason !== 'send_history_unverifiable'))
    invalid();
  if ((await db.query("SELECT 1 FROM actions WHERE action_key='rc:'||$1", [key])).rowCount) invalid();
  if (local) {
    const pins = await db.query<{ pin: PaidBinding; assignment_id: string }>(
      "SELECT e.payload_json AS pin,n.assignment_id FROM run_events e JOIN executor_enrollments n ON n.run_id=e.run_id " +
      "JOIN runs r ON r.id=n.run_id AND r.tenant_id=n.tenant_id WHERE e.run_id=$1 AND e.type='executor_reservation' AND e.payload_json->>'actionKey'=$2 " +
      "AND e.payload_json->>'tenantId'=n.tenant_id AND e.payload_json->>'recipe'=n.recipe AND e.payload_json->>'recipeDigest'=n.digest",
      [id, key]);
    const p = pins.rows[0]?.pin;
    if (
      pins.rowCount !== 1 || p?.protocol !== 'claim-before-send/v1' || p.runId !== id || p.seq !== row.seq ||
      p.callId !== step.id || p.tool !== row.tool || p.argsHash !== row.args_hash ||
      p.request?.actionKey !== key || p.request.runId !== id ||
      !await publishedLineage(db, pins.rows[0]!.assignment_id, p.assignmentId, p.request.binding))
      invalid();
  } else {
    const event = await db.query(
      "SELECT 1 FROM run_events WHERE run_id=$1 AND type='reconciliation' AND payload_json->>'actionKey'=$2 AND " +
      "payload_json->>'operationId'=$2 AND payload_json->>'reason'=$3",
      [id, key, r.reason]);
    if (event.rowCount !== 1) invalid();
  }
  return {
    actionKey: key,
    operationId: key,
    attempts: [],
    operation: null,
    status: local ? 'FAILED' : 'UNKNOWN',
    outcome: local ? 'receipt' : 'manual',
    reason: r.reason
  };
}

export async function readClosedPaid(db: Client, id: string): Promise<ReconcileOutcome[]> {
  const records = await db.query<ClosedRow>(
    "SELECT a.run_id,a.action_key,a.tool,a.args_hash,a.status,a.result_json AS result,s.seq,s.status AS step_status,s.payload_json AS step " +
    "FROM actions a JOIN executor_enrollments n ON n.run_id=a.run_id JOIN runs r ON r.id=n.run_id AND r.tenant_id=n.tenant_id " +
    "LEFT JOIN steps s ON s.run_id=a.run_id AND s.kind='tool' AND s.seq::text=a.result_json->>'seq' WHERE a.run_id=$1 AND " +
    "a.result_json->>'kind' IN ('executor_local_close','executor_manual') ORDER BY a.action_key",
    [id]);
  const outcomes: ReconcileOutcome[] = [];
  for (const row of records.rows) outcomes.push(await verifiedPaidDisposition(db, row));
  return outcomes;
}

// The caller holds the ordinary run lock for this enrollment. A missing runner
// observation is never evidence that a legacy client did not send.
export async function closePaidReservations(
  db: Client, enrollment: Enrollment, registered: ReadonlyMap<string, { adapterVersion: string }>) {
  const id = enrollment.run_id;
  const work = await db.query<Bare>(
    "SELECT * FROM actions WHERE run_id=$1 AND status IN ('PENDING','UNKNOWN') AND tool=ANY($2::text[]) ORDER BY action_key",
    [id, [...registered.keys()]]);
  for (const row of work.rows) {
    const key = row.action_key;
    await withLock(
      db, 'holdfast-reconcile:' + key,
      () => transaction(db, async () => {
        const run = await loadRun(db, id, true);
        if (run.tenant_id !== enrollment.tenant_id || !isClosed(run)) return;
        const current = (await db.query<Bare>(
          'SELECT * FROM actions WHERE action_key=$1 AND run_id=$2 FOR UPDATE', [key, id]))
          .rows[0];
        if (
          !current || !['PENDING', 'UNKNOWN'].includes(current.status) ||
          current.result_json?.kind === 'executor_manual')
          return;
        if ((await db.query("SELECT 1 FROM actions WHERE action_key='rc:'||$1", [key])).rowCount) return;
        const steps = await db.query(
          "SELECT seq,payload_json,status FROM steps WHERE run_id=$1 AND kind='tool' AND payload_json->>'name'=$2 ORDER BY seq",
          [id, current.tool]);
        const matches = steps.rows.filter(
          s => hash(s.payload_json.args) === current.args_hash &&
            actionKey(id, s.seq, current.tool, s.payload_json.args) === key);
        if (matches.length !== 1 || matches[0].status !== 'PENDING') throw new Error('inconsistent paid step');
        const step = matches[0],
          at = (await db.query('SELECT clock_timestamp() AS at')).rows[0].at.toISOString();
        const identity = { v: 1, runId: id, actionKey: key, seq: step.seq, settledAt: at };
        const events = await db.query<{ pin: PaidBinding }>(
          "SELECT payload_json AS pin FROM run_events WHERE run_id=$1 AND type='executor_reservation' AND payload_json->>'actionKey'=$2",
          [id, key]);
        if (events.rows.length > 1) throw new Error('duplicate paid reservation');
        const pin = events.rows[0]?.pin;
        if (
          pin &&
          (pin.runId !== id || pin.tenantId !== enrollment.tenant_id || pin.actionKey !== key ||
            pin.seq !== step.seq || pin.callId !== step.payload_json.id || pin.tool !== current.tool ||
            pin.argsHash !== current.args_hash ||
            (!sameAssignmentId(pin.assignmentId, enrollment.assignment_id) && !pin.request?.binding) ||
            (pin.request?.binding && !await publishedLineage(db, enrollment.assignment_id, pin.assignmentId, pin.request.binding)) ||
            pin.recipe !== enrollment.recipe || pin.recipeDigest !== enrollment.digest))
          throw new Error('paid reservation identity mismatch');
        if (
          pin?.protocol === 'claim-before-send/v1' &&
          registered.get(pin.tool)?.adapterVersion === pin.adapterVersion) {
          if (
            !pin.request || pin.request.runId !== id || pin.request.actionKey !== key ||
            pin.request.binding.tenantId !== enrollment.tenant_id ||
            pin.request.toolBinding?.tool !== pin.tool || pin.request.toolBinding.argsHash !== pin.argsHash ||
            pin.request.toolBinding.adapterVersion !== pin.adapterVersion)
            throw Error('paid request identity mismatch');
          checkOriginal(pin.request);
          const result = { ...identity, kind: 'executor_local_close', reason: 'session_closed_before_send' };
          const closed = await db.query(
            "UPDATE actions SET status='FAILED',result_json=$3,updated_at=clock_timestamp() WHERE action_key=$1 AND run_id=$2 AND status IN ('PENDING','UNKNOWN')",
            [key, id, result]);
          reconcileFailpoint('before_paid_close_commit', key);
          const failed = await db.query(
            "UPDATE steps SET status='FAILED' WHERE run_id=$1 AND seq=$2 AND status='PENDING' AND payload_json=$3::jsonb",
            [id, step.seq, step.payload_json]);
          if (closed.rowCount !== 1 || failed.rowCount !== 1) throw new Error('lost paid close');
        } else {
          const result = { ...identity, kind: 'executor_manual', reason: 'send_history_unverifiable' };
          await db.query(
            "UPDATE actions SET status='UNKNOWN',result_json=$3,updated_at=clock_timestamp() WHERE run_id=$1 AND action_key=$2",
            [id, key, result]);
          reconcileFailpoint('before_paid_close_commit', key);
          await insertRunEvents(
            db, id, [{ type: 'reconciliation', payload: { ...result, operationId: key } }]);
        }
      }));
  }
}
