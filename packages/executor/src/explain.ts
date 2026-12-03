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
/** A LakeBridge refresh job as Bridge's by-key route returns it (consumer store.py jobs), without idempotency_key and principal_id. */
export interface BridgeJob {
  job_id: string;
  plan_id: string;
  approval_id: string;
  state: string;
  output_consumer_release: string | null;
  confirmed: boolean | null;
  error: unknown
}
/** Bridge's GET /refresh-jobs/by-key/{key} for the principal that submitted: the job, or null when Bridge has none. */
export type BridgeLookup = (intentId: string) => Promise<BridgeJob | null>;
/** An approved LakeBridge intent of a data session (workloads/data), asked about by its harness-owned key. */
export interface IntentObservation {
  runId: string;
  intentId: string;
  planId: string;
  approvalId: string;
  recordedJobId: string | null;
  settled: 'job' | 'terminal' | 'unsubmitted' | 'unresolved' | 'open'
}
export interface ExplainSnapshot {
  timeline: TimelineEntry[];
  actions: ActionView[];
  observations: Observation[];
  intents?: IntentObservation[]
}
export interface ScopedExplainReader {
  readSnapshot(id: ExplainId): Promise<ExplainSnapshot>
}
export interface ExplainDeps {
  reader: ScopedExplainReader;
  inspectOperation?: (b: WorkspaceBinding, id: string, leaseUntil: Date) => Promise<Operation | null>;
  lookupRefreshJob?: BridgeLookup;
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

const INTENT_ID = /^ops_[0-9a-f]{40}$/;
/** Bridge's by-key route. The intent id is checked before any request; anything but a 200 `{"job": row|null}` with a
 * well-formed row throws, so explain records a lookup_error instead of a guess. */
export function createBridgeLookup(o: { url: string; token: string; timeoutMs?: number }): BridgeLookup {
  const base = new URL(o.url.endsWith('/') ? o.url : o.url + '/');
  if (!['http:', 'https:'].includes(base.protocol) || !o.token) throw new ExplainError('forbidden');
  const failed = () => new Error('BRIDGE_LOOKUP_FAILED');
  const text = (v: unknown) => typeof v === 'string' && v.length > 0;
  return async intentId => {
    if (!INTENT_ID.test(intentId)) throw failed();
    let body: unknown;
    try {
      const res = await fetch(new URL(`refresh-jobs/by-key/${intentId}`, base), {
        headers: { authorization: `Bearer ${o.token}` }, redirect: 'error', signal: AbortSignal.timeout(o.timeoutMs ?? 10_000)
      });
      if (res.status !== 200) {
        await res.body?.cancel();
        throw failed();
      }
      body = await res.json();
    } catch {
      throw failed();
    }
    if (!body || typeof body !== 'object' || !('job' in body)) throw failed();
    const job = (body as { job: unknown }).job;
    if (job === null) return null;
    if (!job || typeof job !== 'object') throw failed();
    const j = job as Record<string, unknown>, release = j['output_consumer_release'];
    if (!text(j['job_id']) || !text(j['plan_id']) || !text(j['approval_id']) || !text(j['state']) ||
      !(release === undefined || release === null || typeof release === 'string'))
      throw failed();
    return {
      job_id: j['job_id'] as string, plan_id: j['plan_id'] as string, approval_id: j['approval_id'] as string,
      state: j['state'] as string, output_consumer_release: (release as string | null | undefined) ?? null,
      confirmed: typeof j['confirmed'] === 'boolean' ? j['confirmed'] : null, error: j['error'] ?? null
    };
  };
}

function invalid(): never {
  throw new ExplainError('explain_invalid_state');
}

const LOGICAL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/, HEX64 = /^[0-9a-f]{64}$/;
const DATA_TYPES = ['lakebridge_intent', 'lakebridge_approval', 'lakebridge_submit', 'lakebridge_job', 'lakebridge_terminal',
  'lakebridge_unresolved', 'lakebridge_unsubmitted', 'lakebridge_proxy_discard', 'lakebridge_recover', 'waiting_approval', 'session_end', 'hook'];
const FINAL_RUN = new Set(['DONE', 'FAILED', 'BUDGET_EXCEEDED']);
interface DataIntent {
  intentId: string; planId: string; approvalId?: string; submits: number; jobId?: string; terminal?: string;
  unresolved?: string; unsubmitted?: boolean; settledAt?: string; lastAt: string;
  discardedAttempt?: number;
}
/** Records a data session (workloads/data) leaves in run_events, steps and actions, read inside the reader's snapshot
 * transaction. Strict: a record that does not parse, or names an intent the run never created, is invalid state. */
async function readDataSession(db: Client, tenantId: string, permittedRun: string | null, runId: string) {
  const timeline: TimelineEntry[] = [], actions: ActionView[] = [], intents: IntentObservation[] = [];
  const run = (await db.query<{ status: string; result: { status?: string; errorCode?: string } | null }>(
    "SELECT status,budget_json->'result' AS result FROM runs WHERE id=$1 AND tenant_id=$2 AND ($3::uuid IS NULL OR id=$3)",
    [runId, tenantId, permittedRun])).rows[0];
  if (!run) return { timeline, actions, intents };
  const events = (await db.query<{ seq: string; type: string; payload_json: unknown; created_at: Date }>(
    'SELECT seq,type,payload_json,created_at FROM run_events WHERE run_id=$1 AND type=ANY($2::text[]) ORDER BY seq',
    [runId, DATA_TYPES])).rows;
  if (!events.some(e => e.type === 'lakebridge_intent')) return { timeline, actions, intents };
  const views = new Map<string, DataIntent>(), byPlan = new Map<string, string>();
  const str = (v: unknown, re: RegExp = LOGICAL): string => typeof v === 'string' && re.test(v) ? v : invalid();
  const obj = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : invalid();
  const push = (at: string, event: string, detail: Record<string, unknown>, plane: TimelineEntry['plane'] = 'harness') =>
    timeline.push({ at, plane, event, detail });
  for (const e of events) {
    const at = e.created_at.toISOString(), seq = Number(e.seq), p = obj(e.payload_json);
    if (e.type === 'hook') {
      const reason = typeof p['reason'] === 'string' ? p['reason'] : '';
      if (p['event'] !== 'PostTool' || p['decision'] !== 'ask' || !reason.startsWith('lakebridge_approval ')) continue;
      const field = (name: string) => reason.match(new RegExp(`(?:^| )${name}=(\\S+)`))?.[1];
      push(at, 'approval_requested', { planId: field('plan_id'), planHash: field('plan_hash'), expiresAt: field('expires_at'), seq });
      continue;
    }
    if (e.type === 'waiting_approval') {
      push(at, 'waiting_approval', { errorCode: p['errorCode'], seq });
      continue;
    }
    if (e.type === 'session_end') {
      push(at, 'run_finished', { status: run.status, ...(run.result?.errorCode ? { errorCode: run.result.errorCode } : {}), seq });
      continue;
    }
    if (e.type === 'lakebridge_recover') {
      const unanswered = Array.isArray(p['unanswered']) ? p['unanswered'] : invalid();
      for (const u of unanswered) {
        const item = obj(u), intentId = str(item['intentId'], INTENT_ID), attempt = item['attempt'];
        if (!views.has(intentId) || typeof attempt !== 'number') invalid();
        if (views.get(intentId)!.discardedAttempt !== attempt) {
          push(at, 'submit_unanswered', { intentId, attempt, detectedBy: 'restart', seq });
        }
      }
      push(at, 'control_restarted', { runStatus: p['runStatus'], seq });
      continue;
    }
    const intentId = str(p['intentId'], INTENT_ID);
    if (e.type === 'lakebridge_intent') {
      const planId = str(p['planId']);
      str(p['planHash'], HEX64);
      if (!views.has(intentId)) {
        views.set(intentId, { intentId, planId, submits: 0, lastAt: at });
        byPlan.set(planId, intentId);
      }
      push(at, 'intent_generated', { intentId, planId, planHash: p['planHash'], expiresAt: p['expiresAt'], seq });
      continue;
    }
    const v = views.get(intentId) ?? invalid();
    v.lastAt = at;
    switch (e.type) {
      case 'lakebridge_approval':
        v.approvalId ??= str(p['approvalId']);
        push(at, 'approval_recorded', { intentId, approvalId: str(p['approvalId']), planHash: str(p['planHash'], HEX64), seq });
        break;
      case 'lakebridge_submit':
        v.submits++;
        push(at, 'submit_sent', { intentId, attempt: p['attempt'], seq });
        break;
      case 'lakebridge_proxy_discard': {
        const attempt = p['attempt'];
        if (typeof attempt !== 'number' || attempt < 1 || attempt !== v.submits || p['reason'] !== 'client_gone') invalid();
        v.discardedAttempt = v.submits;
        push(at, 'reply_lost', { intentId, attempt, jobId: str(p['jobId']), confirmedBy: 'proxy_discard', seq });
        break;
      }
      case 'lakebridge_job': {
        const jobId = str(p['jobId']), via = p['via'];
        if (!['lookup', 'submit', 'reconcile'].includes(via as string)) invalid();
        if (!v.jobId) {
          v.jobId = jobId;
          v.settledAt ??= at;
          delete v.unresolved;
        }
        push(at, via === 'lookup' ? 'job_found_by_key' : via === 'submit' ? 'job_recorded' : 'job_reconciled', { intentId, jobId, state: p['state'], via, seq });
        break;
      }
      case 'lakebridge_terminal':
        if (!v.terminal) {
          v.terminal = str(p['code'], /^[A-Z_]{1,64}$/);
          v.settledAt ??= at;
        }
        push(at, 'terminal', { intentId, code: p['code'], source: p['source'], seq });
        break;
      case 'lakebridge_unresolved':
        if (!v.jobId) v.unresolved = str(p['cause'], /^(?:not_found|read_failed)$/);
        push(at, 'unresolved', { intentId, cause: p['cause'], seq });
        break;
      case 'lakebridge_unsubmitted':
        v.unsubmitted = true;
        push(at, 'unsubmitted', { intentId, seq });
        break;
    }
  }
  const steps = (await db.query<{ seq: number; payload_json: { name?: unknown; args?: unknown } }>(
    "SELECT seq,payload_json FROM steps WHERE run_id=$1 AND kind='tool' AND payload_json->>'name' LIKE 'lakebridge.%' ORDER BY seq",
    [runId])).rows;
  const rows = new Map((await db.query<{ action_key: string; status: string; result_json: unknown; updated_at: Date }>(
    "SELECT action_key,status,result_json,updated_at FROM actions WHERE run_id=$1 AND tool LIKE 'lakebridge.%'",
    [runId])).rows.map(r => [r.action_key, r]));
  for (const s of steps) {
    const name = String(s.payload_json.name), row = rows.get(actionKey(runId, s.seq, name, s.payload_json.args ?? null));
    if (!row) continue;
    const r = (row.result_json ?? {}) as { ok?: unknown; data?: Record<string, unknown> | null; error?: { code?: unknown }; holdfast?: { outcome?: unknown } };
    const code = typeof r.error?.code === 'string' ? r.error.code : undefined;
    const result = row.status !== 'SUCCEEDED' ? null : r.ok === true ? 'ok' : r.holdfast?.outcome === 'unknown' ? 'unknown' : code ? `error:${code}` : null;
    const data = r.ok === true && r.data && typeof r.data === 'object' ? r.data : undefined;
    const at = row.updated_at.toISOString();
    push(at, 'tool_call', {
      step: s.seq, tool: name, status: row.status, result,
      ...(data?.['job_id'] ? { jobId: data['job_id'], state: data['state'] } : {}), ...(data?.['plan_id'] && !data['job_id'] ? { planId: data['plan_id'] } : {}),
      ...(code && result !== 'ok' ? { code } : {})
    }, 'mcp');
    if (name === 'lakebridge.execute_refresh' && result === 'unknown' && code === 'SUBMISSION_UNKNOWN') {
      const plan = (s.payload_json.args as { request?: { plan_id?: unknown } } | null)?.request?.plan_id;
      push(at, 'reply_lost', { step: s.seq, ...(typeof plan === 'string' && byPlan.has(plan) ? { intentId: byPlan.get(plan) } : {}), code, detectedBy: 'tool_result' }, 'mcp');
    }
  }
  const final = FINAL_RUN.has(run.status), unknownPause = run.status === 'NEEDS_APPROVAL' && run.result?.errorCode === 'ACTION_UNKNOWN';
  for (const v of views.values()) {
    const key = `lakebridge:${v.intentId}`, resent = v.submits >= 2 ? 'resent' as const : 'receipt' as const;
    let view: ActionView;
    if (v.jobId) view = { key, at: v.settledAt!, outcome: resent };
    else if (v.terminal) view = { key, at: v.settledAt!, outcome: resent, reason: v.terminal };
    else if (v.unresolved) view = { key, at: v.lastAt, outcome: 'manual', reason: 'SUBMISSION_UNRESOLVED' };
    else if (v.unsubmitted || (final && v.submits === 0)) view = { key, at: v.lastAt, outcome: 'receipt', reason: v.approvalId ? 'APPROVED_NOT_SUBMITTED' : 'NOT_APPROVED' };
    else if (v.submits > 0 && (final || unknownPause)) view = { key, at: v.lastAt, outcome: 'manual', reason: final ? 'SUBMISSION_UNRESOLVED' : 'ACTION_UNKNOWN' };
    else view = { key, at: v.lastAt, outcome: 'pending' };
    actions.push(view);
    if (v.approvalId)
      intents.push({
        runId, intentId: v.intentId, planId: v.planId, approvalId: v.approvalId, recordedJobId: v.jobId ?? null,
        settled: v.jobId ? 'job' : v.terminal ? 'terminal' : v.unresolved ? 'unresolved' : v.unsubmitted || (final && v.submits === 0) ? 'unsubmitted' : 'open'
      });
  }
  return { timeline, actions, intents };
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
        // Without the executor schema (sessionSchema.ts) no runner action can exist; only a data session is explainable there.
        const runnerSchema = (await db.query<{ ok: boolean }>("SELECT to_regclass('executor_enrollments') IS NOT NULL AS ok")).rows[0]?.ok === true;
        if (!runnerSchema && claims.rows.length) invalid();
        const none = { rows: [] as any[] };
        const paid = !runnerSchema ? none : await db.query(
          eligible +
          "SELECT v.run_id,v.created_at,v.payload_json AS pin,n.recipe,n.digest,n.assignment_id,a.tool,a.args_hash,a.status,a.updated_at AS action_at,a.result_json AS bare_result,s.payload_json AS step FROM eligible e JOIN run_events v " +
          "ON v.run_id=e.id AND v.type='executor_reservation' JOIN executor_enrollments n ON n.run_id=e.id AND n.tenant_id=$1 " +
          "LEFT JOIN actions a ON a.run_id=e.id AND a.action_key=v.payload_json->>'actionKey' LEFT JOIN steps s ON s.run_id=e.id AND s.kind='tool' AND s.seq::text=v.payload_json->>'seq' " +
          "WHERE $4::text IS NULL OR v.payload_json->>'actionKey'=$4 OR v.payload_json->>'actionKey'=ANY($5::text[]) ORDER BY v.seq",
          [...params, claims.rows.map(row => row.action_key.slice(3))]);
        const closedPaid = !runnerSchema ? none : await db.query(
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
        let intents: IntentObservation[] = [];
        if (session !== null) {
          const data = await readDataSession(db, tenantId, permittedRun ?? null, session);
          timeline.push(...data.timeline);
          actions.push(...data.actions);
          intents = data.intents;
        }
        if (!actions.length) throw new ExplainError('not_found');
        await db.query('COMMIT');
        return { timeline, actions, observations, ...(intents.length ? { intents } : {}) };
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
  const { actions, timeline, observations, intents } = await deps.reader.readSnapshot(id);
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
  for (const o of intents ?? []) {
    const at = (deps.now?.() ?? new Date()).toISOString();
    let found: BridgeJob | null;
    try {
      if (!deps.lookupRefreshJob) throw new ExplainError('forbidden');
      found = await deps.lookupRefreshJob(o.intentId);
    } catch {
      timeline.push({ at, plane: 'bridge', event: 'lookup_error', detail: { intentId: o.intentId } });
      continue;
    }
    // Bound = Bridge's job for this key belongs to this plan and approval. A recorded job must be that job; a terminal or a
    // provably unsubmitted intent must have none bound to it. Open and unresolved intents are what the lookup answers.
    const bound = !!found && found.plan_id === o.planId && found.approval_id === o.approvalId;
    const agrees = o.settled === 'job' ? bound && found!.job_id === o.recordedJobId
      : o.settled === 'terminal' || o.settled === 'unsubmitted' ? !bound : true;
    timeline.push({
      at, plane: 'bridge', event: 'job_by_key',
      detail: {
        intentId: o.intentId, found: !!found,
        ...(found ? { jobId: found.job_id, planId: found.plan_id, approvalId: found.approval_id, state: found.state, consumerRelease: found.output_consumer_release } : {}),
        agrees
      }
    });
    if (!agrees) {
      const i = actions.findIndex(a => a.key === `lakebridge:${o.intentId}`);
      if (i >= 0) actions[i] = { ...actions[i]!, outcome: 'manual', reason: 'BRIDGE_DISAGREES' };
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
