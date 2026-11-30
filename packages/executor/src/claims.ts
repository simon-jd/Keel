import type { PaidBinding } from './reconcileContext.js';
import type { Client } from 'pg';
import { actionKey, hash } from 'runtime/actions';
import type { Approval, Checkpoint } from 'runtime/types';
import { insertRunEvents } from 'runtime/store';
import { randomUUID } from 'node:crypto';
import { canonicalJson } from './canonicalJson.js';
import { assignmentUuid, isInstalledOwner, publishedLineage, sameAssignmentId, type WorkspaceOwner } from './assignment.js';
import { transaction } from './database.js';
import { ExecutorError } from './fake.js';
import { reconcileFailpoint } from './failpoints.js';
import { MARGIN_MS, MAX_ATTEMPTS, operationIdFor, reconcileKey, type AttemptRecord, type ReconcileBody, type ReconcileOutcome, type SubmitRequest } from './reconcileTypes.js';

export type Status = ReconcileOutcome['status'];
export interface RunState {
  id: string;
  tenant_id: string;
  status: string;
  budget_json: Checkpoint
}
export interface Claim {
  action_key: string;
  run_id: string;
  tool: string;
  args_hash: string;
  status: Status;
  result_json: ReconcileBody
}

export const terminalStatuses = ['DONE', 'FAILED', 'BUDGET_EXCEEDED', 'CANCELLED'];
export function isClosed(run: RunState): boolean {
  return terminalStatuses.includes(run.status) || terminalStatuses.includes(run.budget_json.result?.status ?? '');
}
const sha256 = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const wireId = /^[A-Za-z0-9_-]{1,128}$/;
const statuses = new Set(['PREPARED', 'RUNNING', 'UNKNOWN', 'SUCCEEDED', 'FAILED', 'CANCELLED']);
function positive(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0;
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
function invalid(): never {
  throw new ExecutorError('explain_invalid_state', 'invalid durable reconcile claim');
}

function validAttempt(a: AttemptRecord, key: string, n: number, b: ReconcileBody): void {
  if (
    !a || a.n !== n || a.operationId !== operationIdFor(key, n) || !positive(a.epoch) ||
    a.epoch > 2_147_483_647 || !positive(a.expectedRevision) || !positive(a.deadlineMs) ||
    !Number.isSafeInteger(a.sends) || a.sends < 0 || !['reserved', 'calling', 'settled'].includes(a.phase) ||
    !Array.isArray(a.windows) || !a.windows.length || a.at !== a.windows[0]?.openedAt ||
    a.deadlineMs !== a.windows.at(-1)?.deadlineMs)
    invalid();
  let sends = 0, prior = 0;
  for (const window of a.windows) {
    const opened = Date.parse(window.openedAt);
    if (
      !Number.isFinite(opened) || (prior && opened <= prior + MARGIN_MS) || !positive(window.deadlineMs) ||
      window.deadlineMs !== opened + b.original.timeoutMs || !Number.isSafeInteger(window.sends) ||
      window.sends < 0)
      invalid();
    if (
      window.senderEpochs !== undefined &&
      (!Array.isArray(window.senderEpochs) || window.senderEpochs.length > window.sends ||
        (window.sends > 0 && window.senderEpochs.length === 0) ||
        window.senderEpochs.some(
          (epoch, i, list) => !positive(epoch) || epoch > a.epoch || i > 0 && list[i - 1]! >= epoch)))
      invalid();
    prior = window.deadlineMs;
    sends += window.sends;
  }
  if (
    sends !== a.sends || (a.phase === 'reserved' && sends !== 0) || (a.phase === 'calling' && sends === 0) ||
    (a.runnerStatus !== undefined && !statuses.has(a.runnerStatus)))
    invalid();
  const op = a.terminal;
  if (
    op &&
    (a.phase !== 'settled' || op.operationId !== a.operationId || op.status !== a.runnerStatus ||
      !statuses.has(op.status) ||
      (['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(op.status) && !text(op.receiptRef))))
    invalid();
  if (n < b.attempts.length) {
    if (
      a.proof !== 'never_started' || op?.status !== 'CANCELLED' || !op.receiptRef ||
      (op.result as { never_started?: unknown } | null)?.never_started !== true)
      invalid();
    const next = b.attempts[n];
    if (next?.expectedRevision !== (op.afterRevision ?? a.expectedRevision)) invalid();
  } else if (a.proof !== undefined)
    invalid();
}

export function validClaim(row: Claim): void {
  const key = row.action_key.slice(3), b = row.result_json;
  if (
    !sha256.test(key) || row.action_key !== 'rc:' + key || row.tool !== 'reconcile' ||
    row.args_hash !== 'reconcile' || !uuid.test(row.run_id) ||
    !['PENDING', 'UNKNOWN', 'SUCCEEDED', 'FAILED'].includes(row.status) || b?.v !== 1 || !positive(b.rev) ||
    !b.binding || !sha256.test(b.binding.journalId) || !assignmentUuid(b.binding.initialAssignmentId) ||
    ![b.binding.tenantId, b.binding.runId, b.binding.workspaceId].every(id => text(id) && wireId.test(id)) ||
    !text(b.binding.runner) || !text(b.original?.policyVersion) || typeof b.resent !== 'boolean' ||
    !Array.isArray(b.attempts) || !b.attempts.length || b.attempts.length > MAX_ATTEMPTS)
    invalid();
  if (
    b.toolBinding &&
    (!text(b.toolBinding.tool) || !sha256.test(b.toolBinding.argsHash) || !text(b.toolBinding.adapterVersion)))
    invalid();
  checkOriginal(b.original);
  for (const [i, a] of b.attempts.entries()) validAttempt(a, key, i + 1, b);
  if (b.attempts[0]!.expectedRevision !== b.original.expectedRevision) invalid();
  const final = b.attempts.at(-1)!;
  if (b.outcome !== undefined && !['pending', 'manual', 'receipt', 'resent'].includes(b.outcome)) invalid();
  if (final.phase !== 'settled') {
    if (
      b.operation !== undefined || (b.outcome !== undefined && b.outcome !== 'pending') ||
      !['UNKNOWN', 'PENDING'].includes(row.status))
      invalid();
    return;
  }
  if (canonicalJson(final.terminal ?? null) !== canonicalJson(b.operation ?? null)) invalid();
  if (b.outcome === 'manual') {
    if (row.status !== 'UNKNOWN' || !text(b.reason)) invalid();
    return;
  }
  if (b.outcome !== 'receipt' && b.outcome !== 'resent') invalid();
  const op = b.operation;
  if (!op) {
    if (
      row.status !== 'FAILED' || b.outcome !== 'receipt' ||
      !['invalid_argument', 'session_closed_before_send'].includes(b.reason ?? ''))
      invalid();
  } else if (
    !['SUCCEEDED', 'FAILED', 'CANCELLED'].includes(op.status) ||
    row.status !== (op.status === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED') ||
    (b.reason !== 'session_closed_before_send' && b.resent !== (b.outcome === 'resent')))
    invalid();
}
export function checkOriginal(
  o: Pick<SubmitRequest, 'args' | 'timeoutMs' | 'toolKind' | 'expectedRevision' | 'operationIdToken'>): void {
  if (
    !positive(o.expectedRevision) || !Number.isInteger(o.timeoutMs) || o.timeoutMs < 1000 ||
    o.timeoutMs > 600_000 ||
    !['list_files', 'read_file', 'search_code', 'apply_patch', 'run_command', 'get_diff', 'hash_files',
      'verify']
      .includes(o.toolKind) ||
    o.args === null || typeof o.args !== 'object' || Array.isArray(o.args) ||
    !canonicalJson(o.args).startsWith('{') ||
    (o.operationIdToken !== undefined &&
      (typeof o.operationIdToken !== 'string' || o.operationIdToken.length < 8))) {
    throw new ExecutorError('invalid_argument', 'invalid immutable operation intent');
  }
}
export async function loadRun(db: Client, id: string, lock = false): Promise<RunState> {
  const r = await db.query<RunState>(
    'SELECT id,tenant_id,status,budget_json FROM runs WHERE id=$1' + (lock ? ' FOR UPDATE' : ''), [id]);
  if (!r.rows[0]) throw new ExecutorError('not_found', 'run not found');
  return r.rows[0];
}
export function attempt(
  key: string, n: number, epoch: number, revision: number, timeout: number, now: Date): AttemptRecord {
  const at = now.toISOString(), deadlineMs = now.getTime() + timeout;
  return {
    n,
    operationId: operationIdFor(key, n),
    epoch,
    expectedRevision: revision,
    at,
    deadlineMs,
    phase: 'reserved',
    sends: 0,
    windows: [{ openedAt: at, deadlineMs, sends: 0, senderEpochs: [] }]
  };
}
export function display(row: Claim): ReconcileOutcome {
  const b = row.result_json;
  return {
    actionKey: row.action_key.slice(3),
    operationId: b.attempts.at(-1)!.operationId,
    attempts: b.attempts.map(a => a.operationId),
    status: row.status,
    outcome: b.outcome ?? 'pending',
    operation: b.operation ?? null,
    ...(b.reason ? { reason: b.reason } : {}),
    ...(b.runnerError ? { runnerError: b.runnerError } : {})
  };
}
export function waiting(key: string, reason: string, row?: Claim): ReconcileOutcome {
  if (row) return { ...display(row), outcome: 'pending', reason };
  return {
    actionKey: key,
    operationId: key,
    attempts: [],
    status: 'PENDING',
    outcome: 'pending',
    reason,
    operation: null
  };
}
export class LostAuthority extends Error { }
// Recheck assignment and lease under row locks before each control write. The
// transaction ends before an RPC so runner fencing can still reject late sends.
// A wire grant always uses the freshly renewed expiry. The durable receiver
// assignment can survive a long outage and renew only its own current epoch.
export async function sender(
  db: Client, owner: WorkspaceOwner | undefined, run: Pick<RunState, 'tenant_id'>, journal?: string,
  leadership?: string): Promise<string> {
  if (!owner || !isInstalledOwner(owner) || owner.binding.tenantId !== run.tenant_id)
    throw new LostAuthority('sender unavailable');
  const b = owner.binding;
  const res = await db.query(
    'SELECT a.request FROM executor_assignments a JOIN executor_assignment_outbox o ON o.assignment_id=a.id ' +
    'JOIN workspace_leases l ON (l.workspace_id,l.epoch)=(a.workspace_id,a.target) ' +
    "WHERE a.id=$1 AND a.phase='published' AND NOT a.revoked AND o.receiver=$2 AND l.tenant_id=$3 AND l.run_id=$4 " +
    "AND (a.leadership IS NULL OR EXISTS (SELECT 1 FROM executor_deployments d WHERE d.journal=a.request->>'journalId' AND d.runner=l.runner AND d.tenure=a.leadership FOR SHARE)) " +
    'AND l.workspace_id=$5 AND l.runner=$6 AND l.epoch=$7 AND ($8::uuid IS NULL OR a.leadership=$8) FOR SHARE OF a,l',
    [
      owner.assignmentId, owner.receiverId, b.tenantId, b.runId, b.workspaceId, owner.runner, b.epoch,
      leadership ?? null
    ]);
  const req = res.rows[0]?.request;
  if (
    !req || canonicalJson(req.binding) !== canonicalJson(b) || req.runner !== owner.runner ||
    (journal !== undefined && req.journalId !== journal))
    throw new LostAuthority('sender fenced');
  return req.journalId as string;
}
export async function readClaim(db: Client, key: string): Promise<Claim | undefined> {
  const res = await db.query<Claim>(
    'SELECT action_key,run_id,tool,args_hash,status,result_json FROM actions WHERE action_key=$1',
    [reconcileKey(key)]);
  if (res.rows[0]) validClaim(res.rows[0]);
  return res.rows[0];
}

function manualEvent(row: Claim) {
  const b = row.result_json, a = b.attempts.at(-1)!;
  return {
    actionKey: row.action_key.slice(3),
    operationId: a.operationId,
    reason: b.reason,
    status: a.runnerStatus ?? 'UNKNOWN',
    runnerError: b.runnerError
  };
}

async function presentManual(db: Client, run: RunState, row: Claim, businessSeq: number) {
  if (isClosed(run) || run.tenant_id !== row.result_json.binding.tenantId || run.id !== row.run_id) return;
  const cp = run.budget_json as Checkpoint & {
    executorStage?: string;
    executorPauseGeneration?: string
  };
  const event = manualEvent(row), prior = cp.result, binding = row.result_json.toolBinding;
  if (cp.executorStage || !['RUNNING', 'NEEDS_APPROVAL'].includes(run.status)) return;
  if (
    prior &&
    (prior.status !== 'NEEDS_APPROVAL' || prior.errorCode !== 'ACTION_UNKNOWN' ||
      prior.approval && prior.approval.actionKey !== event.actionKey))
    return;
  if (run.status === 'NEEDS_APPROVAL' && !prior) return;  // an accepted legacy resume
  const pending = cp.pending?.[0];
  let approval: Approval | undefined;
  if (binding) {
    if (
      !pending || pending.name !== binding.tool || hash(pending.args) !== binding.argsHash ||
      actionKey(run.id, pending.seq, pending.name, pending.args) !== event.actionKey)
      return;
    const matched = await db.query<{ pin: PaidBinding; assignment_id: string }>(
      "SELECT e.payload_json AS pin,n.assignment_id FROM run_events e JOIN executor_enrollments n ON n.run_id=e.run_id " +
      "JOIN steps s ON s.run_id=e.run_id AND s.seq=$3 AND s.kind='tool' AND s.payload_json->>'id'=$4 " +
      "JOIN actions a ON a.run_id=e.run_id AND a.action_key=$2 AND a.tool=$5 AND a.args_hash=$6 " +
      "WHERE e.run_id=$1 AND e.type='executor_reservation' AND e.payload_json->>'actionKey'=$2 AND n.tenant_id=$7 " +
      "AND e.payload_json->>'recipeDigest'=n.digest",
      [run.id, event.actionKey, pending.seq, pending.id, binding.tool, binding.argsHash, run.tenant_id]);
    const pin = matched.rows[0]?.pin;
    if (
      matched.rowCount !== 1 || pin?.protocol !== 'claim-before-send/v1' || pin.callId !== pending.id ||
      pin.tool !== binding.tool || pin.argsHash !== binding.argsHash ||
      pin.adapterVersion !== binding.adapterVersion || !sameAssignmentId(pin.assignmentId, row.result_json.binding.initialAssignmentId) ||
      !await publishedLineage(db, matched.rows[0]!.assignment_id, pin.assignmentId, pin.request?.binding))
      return;
    approval = {
      tenantId: run.tenant_id,
      runId: run.id,
      tool: binding.tool,
      actionKey: event.actionKey,
      argsHash: binding.argsHash
    };
  } else if (pending || prior?.approval)
    return;
  // A second recovery may adopt a matching legacy tail without appending
  // another presentation. The event lock also serializes any external writer.
  await db.query("SELECT pg_advisory_xact_lock(hashtext('holdfast-run-events'),hashtext($1))", [run.id]);
  // A paused direct run can have several settled incidents. Anchor the lookup
  // to the visible generation and its resume boundary, independently of the tail.
  if (!binding && prior && run.status === 'NEEDS_APPROVAL' && cp.executorPauseGeneration) {
    const shown = await db.query(
      "SELECT 1 FROM run_events active JOIN run_events shown ON shown.run_id=active.run_id " +
      "WHERE active.run_id=$1 AND active.type='waiting_approval' AND (active.payload_json->>'generation'=$2 OR " +
      "EXISTS (SELECT 1 FROM hf_executor.pause_publications p WHERE p.run_id=active.run_id AND p.seq=active.seq AND p.generation::text=$2)) " +
      "AND shown.type='waiting_approval' AND shown.seq>$3 AND shown.seq<=active.seq " +
      "AND shown.payload_json->>'actionKey'=$4 AND shown.payload_json->>'operationId'=$5 AND shown.payload_json->>'reason'=$6 " +
      "AND NOT EXISTS(SELECT 1 FROM run_events r WHERE r.run_id=shown.run_id AND r.type='resume_accepted' AND r.seq>shown.seq AND r.seq<=active.seq)",
      [run.id, cp.executorPauseGeneration, businessSeq, event.actionKey, event.operationId, event.reason]);
    if (shown.rowCount) return;
  }
  const tail = (await db.query(
    'SELECT seq,type,payload_json AS p FROM run_events WHERE run_id=$1 ORDER BY seq DESC LIMIT 1',
    [run.id]))
    .rows[0];
  const existing = tail && Number(tail.seq) > businessSeq && tail.type === 'waiting_approval' &&
    tail.p.actionKey === event.actionKey &&
    (tail.p.errorCode === 'ACTION_UNKNOWN' || tail.p.reason === event.reason);
  if (existing && prior && run.status === 'NEEDS_APPROVAL') {
    if (cp.executorPauseGeneration && cp.executorPauseGeneration === tail.p.generation) return;
    if (!cp.executorPauseGeneration && !tail.p.generation) {
      const generation = randomUUID();
      await db.query(
        'UPDATE runs SET budget_json=$2 WHERE id=$1',
        [run.id, { ...cp, executorPauseGeneration: generation }]);
      await db.query(
        'INSERT INTO hf_executor.pause_publications(run_id,generation,seq,action_key) VALUES($1,$2,$3,$4)',
        [run.id, generation, tail.seq, event.actionKey]);
      return;
    }
    if (cp.executorPauseGeneration && !tail.p.generation && binding) {
      const indexed = await db.query(
        'SELECT 1 FROM hf_executor.pause_publications WHERE run_id=$1 AND generation=$2 AND seq=$3 AND action_key=$4',
        [run.id, cp.executorPauseGeneration, tail.seq, event.actionKey]);
      if (indexed.rowCount === 1) return;
    }
    if (cp.executorPauseGeneration && !tail.p.generation && !binding) return;
  }
  const generation = randomUUID();
  const result = {
    ...prior,
    status: 'NEEDS_APPROVAL',
    errorCode: 'ACTION_UNKNOWN',
    budget: cp.used,
    ...(approval ? { approval } : {})
  };
  await db.query(
    "UPDATE runs SET status='NEEDS_APPROVAL',budget_json=$2 WHERE id=$1",
    [run.id, { ...cp, result, executorPauseGeneration: generation }]);
  await insertRunEvents(
    db, run.id,
    [{ type: 'waiting_approval', payload: { ...event, generation, errorCode: 'ACTION_UNKNOWN' } }]);
}

export async function repairManual(db: Client, row: Claim) {
  await transaction(db, async () => {
    const run = await loadRun(db, row.run_id, true);
    if (isClosed(run)) return;
    const event = manualEvent(row);
    const saved = await db.query(
      "SELECT seq FROM run_events WHERE run_id=$1 AND type='reconciliation' AND payload_json->>'actionKey'=$2 " +
      "AND payload_json->>'operationId'=$3 AND payload_json->>'reason'=$4",
      [run.id, event.actionKey, event.operationId, event.reason]);
    if (saved.rowCount !== 1) invalid();
    await presentManual(db, run, row, Number(saved.rows[0].seq));
  });
}

export async function writeClaim(
  db: Client, row: Claim, next: ReconcileBody, status: Status, authorize: () => Promise<unknown>,
  live: boolean): Promise<void> {
  next.rev = row.result_json.rev + 1;
  validClaim({ ...row, result_json: next, status });
  await transaction(db, async () => {
    await authorize();
    const updated = await db.query(
      'UPDATE actions SET result_json=$4, status=$5, updated_at=clock_timestamp() ' +
      "WHERE action_key=$1 AND run_id=$2 AND (result_json->>'rev')::bigint=$3 AND tool='reconcile' AND args_hash='reconcile'",
      [row.action_key, row.run_id, row.result_json.rev, next, status]);
    if (updated.rowCount !== 1) throw new LostAuthority('reconcile_raced');
    if (next.outcome === 'manual') {
      const run = await loadRun(db, row.run_id, true), settled = { ...row, result_json: next, status };
      const seq =
        await insertRunEvents(db, run.id, [{ type: 'reconciliation', payload: manualEvent(settled) }]);
      if (!live) await presentManual(db, run, settled, seq);
      reconcileFailpoint('before_manual_commit');
    }
  });
  row.result_json = next;
  row.status = status;
}

/** A committed revision grants one transport entry. Callers may crash between
 * the commit and the RPC. Recovery then inspects before issuing another permit. */
export async function claimSendPermit(db: Client, row: Claim, authorize: () => Promise<unknown>, options: {
  epoch: number; time: Date; renewWindow: boolean; replay: boolean; live: boolean
}): Promise<void> {
  const next = structuredClone(row.result_json), current = next.attempts.at(-1)!;
  if (current.phase === 'settled' || options.epoch < current.epoch) throw new LostAuthority('stale sender');
  const old = current.windows.at(-1)!;
  // Old claims record the last sending epoch. Preserve that proven permit
  // before opening a new window or overwriting the attempt's latest epoch.
  old.senderEpochs ??= old.sends ? [current.epoch] : [];
  if (options.renewWindow) {
    if (options.time.getTime() <= current.deadlineMs + MARGIN_MS) throw new LostAuthority('deadline_margin');
    current.deadlineMs = options.time.getTime() + next.original.timeoutMs;
    current.windows.push(
      { deadlineMs: current.deadlineMs, openedAt: options.time.toISOString(), sends: 0, senderEpochs: [] });
  } else if (options.time.getTime() >= current.deadlineMs)
    throw new LostAuthority('deadline_margin');
  const window = current.windows.at(-1)!;
  if (window.senderEpochs!.at(-1) !== options.epoch) window.senderEpochs!.push(options.epoch);
  window.sends++;
  current.sends++;
  current.phase = 'calling';
  current.epoch = options.epoch;
  next.resent ||= options.replay;
  delete next.reason;
  delete next.outcome;
  await writeClaim(db, row, next, 'PENDING', authorize, options.live);
}
