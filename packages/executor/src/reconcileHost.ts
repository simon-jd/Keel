import { randomUUID } from 'node:crypto';
import { actionKey, canonical, hash } from 'runtime/actions';
import { insertRunEvents, PostgresStore, type RunSession } from 'runtime/store';
import type { Tool } from 'runtime/tools';
import type { Approval, Checkpoint, RunResult, Task } from 'runtime/types';
import type { Client } from 'pg';
import { type AssignmentRequest, isInstalledOwner, sameAssignmentId, type WorkspaceOwner } from './assignment.js';
import { isClosed, loadRun, terminalStatuses } from './claims.js';
import { closePaidReservations } from './closedPaid.js';
import { transaction } from './database.js';
import { activeEntry, paidAssignment, ReconcileStore, type KernelEntry } from './reconcileStore.js';
import { recoverRun, type EvidenceReader, type ReconcileDeps, type ToolRecovery } from './reconcile.js';
import { validAuthorizationSource, type AuthorizationSource, type Enrollment, type PaidBinding } from './reconcileContext.js';
import { installSessionSchema, withClient } from './sessionSchema.js';

export interface RegisteredLoop {
  readonly digest: string;
  drive(id: string, task: Task, invocation: 'start' | 'resume' | 'cold', signal: AbortSignal): Promise<RunResult>;
  // Trusted factories close over the actual configured kernel, model, extensions
  // and guard. Cold approval must be derived from the same policy as the live path.
  bind?(store: ReconcileStore, tools: readonly Tool[]): void;
  http?: { profile: string; agent: string; model: string; capabilities: readonly string[] };

  assignment?(id: string, task: Task): Promise<AssignmentRequest>;
  mayDrive?(id: string, task: Task): Promise<boolean>;
  authorize?(task: Task, binding: Approval, args: unknown, source?: AuthorizationSource): Promise<AuthorizationSource | null>;
}
export interface RecoveryCoordinator {
  readonly facts: EvidenceReader;
  acquire(req: AssignmentRequest): Promise<WorkspaceOwner>;
}
export interface ExecutorHostConfig {
  connectionString: string; tenantId: string; sessionToken: string; recipes: ReadonlyMap<string, RegisteredLoop>;
  adapters: readonly { tool: Tool; recovery: ToolRecovery }[]; coordinator: RecoveryCoordinator;
  direct?: Pick<ReconcileDeps, 'executor' | 'policyVersion' | 'owners'>;
}
export interface ExecutorHost {
  readonly store: ReconcileStore;
  startScheduled(runId: string, task: Task, recipe: string, signal: AbortSignal): Promise<RunResult>;
  sweep(signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
type Mode = 'start' | 'resume' | 'cold';
type Held = Checkpoint & { executorDeliveryKey?: string; executorStage?: string; executorPauseGeneration?: string; executorReload?: { key: string; generation: string } };
type Candidate = { id: string; fingerprint: string; kind: 'paid' | 'consumed' | 'staged' | 'invalid'; key: string; seq: number };
type RecoveryJob = { id: string; direct: boolean };
const maxBackgroundRuns = 4;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function locate(db: Client, id: string, tenant: string) {
  return (await db.query<Enrollment>('SELECT * FROM executor_enrollments WHERE run_id=$1 AND tenant_id=$2', [id, tenant])).rows[0];
}
// Both discovery and the locked frontier use the durable paid action and terminal
// transport claim. The result may have settled after the original pause was saved.
const settledDelivery = `
  SELECT a.action_key FROM actions a JOIN actions rc ON rc.run_id=a.run_id AND rc.action_key='rc:'||a.action_key
  WHERE a.run_id=j.id AND a.action_key=j.cp->'result'->'approval'->>'actionKey'
    AND a.tool=j.cp->'pending'->0->>'name' AND a.status IN ('PENDING','UNKNOWN','SUCCEEDED')
    AND rc.tool='reconcile' AND rc.args_hash='reconcile' AND rc.status IN ('SUCCEEDED','FAILED')
    AND rc.result_json->>'outcome' IN ('receipt','resent')
    AND NOT EXISTS (
      SELECT FROM run_events pause JOIN run_events d ON d.run_id=pause.run_id AND d.seq=pause.seq-1
      WHERE pause.run_id=j.id AND pause.type='waiting_approval'
        AND pause.payload_json->>'generation'=j.cp->>'executorPauseGeneration' AND d.type='executor_diagnostic')`;

async function frontier(db: Client, n: Enrollment, adapters: ReadonlyMap<string, ToolRecovery>): Promise<Candidate | undefined> {
  const run = await loadRun(db, n.run_id), cp = run.budget_json as Held;
  const retryDelivery = run.status === 'NEEDS_APPROVAL' && cp.result?.errorCode === 'ACTION_UNKNOWN' &&
    (await db.query(`SELECT 1 FROM (SELECT id,budget_json cp FROM runs WHERE id=$1) j WHERE EXISTS (${settledDelivery})`,
      [n.run_id])).rowCount === 1;
  if (run.tenant_id !== n.tenant_id || isClosed(run) || (cp.result && !retryDelivery)) return;
  const pending = cp.pending[0], fingerprint = hash(cp);
  const items = await db.query<{ action_key: string; tool: string; args_hash: string; pin: PaidBinding; status: string; result: unknown; step_status: string; step: { id: string; name: string; args: unknown; result?: unknown }; settled: string }>(
    "SELECT e.payload_json AS pin,a.action_key,a.tool,a.args_hash,a.status,a.result_json AS result,s.status AS step_status,s.payload_json AS step,rc.result_json->>'outcome' AS settled " +
    "FROM run_events e JOIN actions a ON a.run_id=e.run_id AND a.action_key=e.payload_json->>'actionKey' " +
    "JOIN steps s ON s.run_id=e.run_id AND s.seq::text=e.payload_json->>'seq' AND s.kind='tool' " +
    "LEFT JOIN actions rc ON rc.run_id=e.run_id AND rc.action_key='rc:'||a.action_key " +
    "WHERE e.run_id=$1 AND e.type='executor_reservation' ORDER BY e.seq DESC", [n.run_id]);
  const base = { id: n.run_id, fingerprint };
  if (run.status === 'NEEDS_APPROVAL' && cp.executorStage) {
    const event = await db.query("SELECT seq FROM run_events WHERE run_id=$1 AND type='resume_accepted' AND payload_json->>'requestId'=$2", [n.run_id, cp.executorStage]);
    if (event.rowCount === 1) return { ...base, kind: 'staged', key: cp.executorStage, seq: Number(event.rows[0].seq) };
    return;
  }
  if (run.status !== 'RUNNING' && !retryDelivery) return;
  let continuation: Candidate | undefined;
  for (const row of items.rows) {
    const { pin, step } = row;
    if (retryDelivery && (row.action_key !== cp.result?.approval?.actionKey || !['receipt', 'resent'].includes(row.settled))) continue;
    if (!await paidAssignment(db, row, n, row.action_key, adapters.get(row.tool))) continue;
    const bound = { ...base, key: pin.actionKey, seq: pin.seq };
    if (pending && pending.id === pin.callId && actionKey(n.run_id, pending.seq, pending.name, pending.args) === pin.actionKey &&
      ['PENDING', 'UNKNOWN', 'SUCCEEDED'].includes(row.status)) {
      if (row.settled === 'manual') return;
      return { ...bound, kind: 'paid' };
    }
    if (!continuation && row.status === 'SUCCEEDED' && row.step_status === 'SUCCEEDED' && ['receipt', 'resent'].includes(row.settled) &&
      'result' in step && canonical(step.result) === canonical(row.result)) continuation = { ...bound, kind: 'consumed' };
  }
  if (retryDelivery) return;
  if (pending && adapters.has(pending.name)) {
    const key = actionKey(n.run_id, pending.seq, pending.name, pending.args);
    const paid = await db.query("SELECT s.payload_json AS step FROM actions a JOIN steps s ON s.run_id=a.run_id AND s.seq=$3 AND s.kind='tool' " +
      "WHERE a.run_id=$1 AND a.action_key=$2 AND a.tool=$4 AND a.args_hash=$5 AND a.status IN ('PENDING','UNKNOWN','SUCCEEDED')",
      [n.run_id, key, pending.seq, pending.name, hash(pending.args)]);
    const step = paid.rows[0]?.step;
    if (step?.id === pending.id && step.name === pending.name && canonical(step.args) === canonical(pending.args))
      return { ...base, kind: 'invalid', key, seq: pending.seq };
  }
  return continuation;
}

export class SessionHost implements ExecutorHost {
  readonly store: ReconcileStore;
  readonly tools: readonly Tool[];
  readonly adapters: ReadonlyMap<string, ToolRecovery>;
  private timer?: ReturnType<typeof setTimeout>;
  private discovery?: Promise<void>;
  private opening?: Promise<void>;
  private cursor: string | null = null;
  private recovering = new Map<string, Promise<void>>();
  private stop = new AbortController();
  private live = new Map<string, { controller: AbortController; done: Promise<RunResult> }>();

  constructor(readonly config: ExecutorHostConfig) {
    const adapters = new Map<string, ToolRecovery>();
    for (const pair of config.adapters) {
      if ((!pair.tool.sideEffect && !pair.tool.lookup) || pair.tool.name !== pair.recovery.tool || adapters.has(pair.tool.name)) throw Error('invalid managed tool registration');
      adapters.set(pair.tool.name, pair.recovery);
    }
    this.adapters = adapters;
    this.tools = Object.freeze(config.adapters.map(pair => pair.tool));
    this.store = new ReconcileStore(config.connectionString, adapters);
    for (const recipe of config.recipes.values()) recipe.bind?.(this.store, this.tools);
  }

  async enroll(id: string, task: Task, recipeName: string): Promise<Enrollment> {
    const recipe = this.config.recipes.get(recipeName);
    if (!uuid.test(id) || !recipe || !task.input || !task.model || task.tenantId !== this.config.tenantId || !Array.isArray(task.capabilities) ||
      recipe.mayDrive && !await recipe.mayDrive(id, task)) throw Error('invalid session registration');
    return withClient(this.config.connectionString, async db => {
      // This private connection owns the same run lock as the kernel. Its
      // lifetime covers acquisition without holding a SQL transaction across RPC.
      await db.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [id]);
      const old = await locate(db, id, task.tenantId);
      if (old) {
        if (old.recipe !== recipeName || old.digest !== recipe.digest || canonical(old.task) !== canonical(task)) throw Error('session registration changed');
        return old;
      }
      const collision = await db.query('SELECT 1 FROM runs WHERE id=$1 UNION ALL SELECT 1 FROM executor_enrollments WHERE run_id=$1', [id]);
      if (collision.rowCount || !recipe.assignment) throw Error('run lacks trusted original registration');
      const request = await recipe.assignment(id, task);
      if (request.binding.tenantId !== task.tenantId) throw Error('assignment tenant mismatch');
      const owner = await this.config.coordinator.acquire(request);
      if (!isInstalledOwner(owner) || !sameAssignmentId(owner.assignmentId, request.assignmentId) || canonical(owner.binding) !== canonical(request.binding)) throw Error('workspace enrollment mismatch');
      const result = await db.query<Enrollment>('INSERT INTO executor_enrollments(run_id,tenant_id,recipe,digest,task,assignment_id) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
        [id, task.tenantId, recipeName, recipe.digest, task, owner.assignmentId]);
      return result.rows[0]!;
    });
  }

  entry(n: Enrollment, signal: AbortSignal, candidate?: Candidate): KernelEntry {
    const recipe = this.config.recipes.get(n.recipe);
    if (!recipe || recipe.digest !== n.digest || n.tenant_id !== this.config.tenantId) throw Error('unavailable registered recipe');
    const approvals: Approval[] = [];
    const entry: KernelEntry = {
      runId: n.run_id, tenantId: n.tenant_id, recipe: n.recipe, digest: n.digest, signal, approvals,
      enter: async (session: RunSession, current: Enrollment) => {
        if (canonical(current.task) !== canonical(n.task) || current.assignment_id !== n.assignment_id ||
          recipe.mayDrive && !await recipe.mayDrive(n.run_id, n.task)) throw Error('session authorization changed');
        const loaded = await session.load();
        if (loaded && loaded.tenantId !== n.tenant_id) throw Error('tenant mismatch');
        if (candidate) {
          const next = await withClient(this.config.connectionString, db => frontier(db, current, this.adapters));
          if (!next || canonical(next) !== canonical(candidate)) throw Error('recovery frontier changed');
        }
        approvals.length = 0;
        const cp = loaded?.budgetJson as Held | undefined;
        const call = cp?.pending[0];
        if (call) {
          const binding: Approval = { tenantId: n.tenant_id, runId: n.run_id, tool: call.name, argsHash: hash(call.args), actionKey: actionKey(n.run_id, call.seq, call.name, call.args) };
          const decision = await withClient(this.config.connectionString, db => db.query(
            "SELECT payload_json->>'requestId' id FROM run_events WHERE run_id=$1 AND type='resume_accepted' AND payload_json->'approval'=$2::jsonb ORDER BY seq DESC LIMIT 1",
            [n.run_id, binding]));
          if (decision.rows[0] && await entry.authorization(binding, call.args, { kind: 'human', decisionId: decision.rows[0].id })) approvals.push(binding);
          if (candidate?.kind === 'paid') {
            const saved = await withClient(this.config.connectionString, db => db.query(
              "SELECT payload_json p FROM run_events WHERE run_id=$1 AND type='executor_reservation' AND payload_json->>'actionKey'=$2", [n.run_id, binding.actionKey]));
            const prior = saved.rowCount === 1 ? saved.rows[0].p.source : undefined;
            if (!validAuthorizationSource(prior) || !await entry.authorization(binding, call.args, prior))
              throw Error('paid authorization changed');
            // PreTool already preceded the committed charge. Supply this one
            // revalidated binding to authorizeCall before the paid lookup.
            if (prior.kind === 'policy') approvals.push(binding);
          }
        }
      },
      authorization: async (binding, args, prior) => {
        if (binding.runId !== n.run_id || binding.tenantId !== n.tenant_id || !recipe.authorize) return null;
        let requested = prior;
        if (!requested) {
          const result = await withClient(this.config.connectionString, db => db.query(
            "SELECT payload_json->>'requestId' id FROM run_events WHERE run_id=$1 AND type='resume_accepted' AND payload_json->'approval'=$2::jsonb ORDER BY seq DESC LIMIT 1",
            [n.run_id, binding]));
          if (result.rows[0]) requested = { kind: 'human', decisionId: result.rows[0].id };
        }
        const source = await recipe.authorize(n.task, binding, args, requested);
        if (!validAuthorizationSource(source) || prior && canonical(prior) !== canonical(source)) return null;
        if (source.kind === 'human') {
          const accepted = await withClient(this.config.connectionString, db => db.query("SELECT 1 FROM run_events WHERE run_id=$1 AND type='resume_accepted' " +
            "AND payload_json->>'requestId'=$2 AND payload_json->'approval'=$3::jsonb", [n.run_id, source.decisionId, binding]));
          if (accepted.rowCount !== 1) return null;
        }
        return source;
      }
    };
    return entry;
  }

  private async diagnostic(n: Enrollment, candidate: Candidate, reason: string) {
    await new PostgresStore(this.config.connectionString).withRun(n.run_id, () => withClient(this.config.connectionString, db => transaction(db, async () => {
      const run = await loadRun(db, n.run_id, true);
      if (isClosed(run) || hash(run.budget_json) !== candidate.fingerprint || run.tenant_id !== n.tenant_id) return;
      const fresh = await frontier(db, n, this.adapters);
      if (!fresh || canonical(fresh) !== canonical(candidate)) return;
      const cp = run.budget_json as Held;
      if (candidate.kind === 'consumed') {
        if (reason !== 'RUN_INPUT_MISMATCH') return;
        const result: RunResult = { status: 'FAILED', errorCode: 'RUN_INPUT_MISMATCH', budget: cp.used };
        await db.query("UPDATE runs SET status='FAILED',budget_json=$2 WHERE id=$1", [n.run_id, { ...cp, result }]);
        await insertRunEvents(db, n.run_id, [{ type: 'executor_diagnostic', payload: { actionKey: candidate.key, reason } }]);
        return;
      }
      const call = cp.pending[0];
      if (!call) return;
      const key = actionKey(n.run_id, call.seq, call.name, call.args);
      if ((candidate.kind === 'paid' || candidate.kind === 'invalid') && key !== candidate.key) return;
      const generation = randomUUID(), approval = { tenantId: n.tenant_id, runId: n.run_id, tool: call.name, actionKey: key, argsHash: hash(call.args) };
      const result: RunResult = { status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN', budget: cp.used, approval };
      const updated = { ...cp, result, executorPauseGeneration: generation };
      delete updated.executorStage; delete updated.executorReload; delete updated.executorDeliveryKey;
      await db.query("UPDATE runs SET status='NEEDS_APPROVAL',budget_json=$2 WHERE id=$1", [n.run_id, updated]);
      await insertRunEvents(db, n.run_id, [{ type: 'executor_diagnostic', payload: { actionKey: key, reason } },
      { type: 'waiting_approval', payload: { actionKey: key, generation, errorCode: 'ACTION_UNKNOWN' } }]);
    })));
  }

  async drive(n: Enrollment, mode: Mode, signal: AbortSignal, candidate?: Candidate): Promise<RunResult> {
    if (this.live.has(n.run_id)) return { status: 'FAILED', errorCode: 'RUN_BUSY', budget: { modelCalls: 0, toolCalls: 0 } };
    const controller = new AbortController(), combined = AbortSignal.any([controller.signal, this.stop.signal, signal]);
    const entry = this.entry(n, combined, candidate);
    let denied = false;
    const originalEnter = entry.enter;
    entry.enter = async (session, enrollment) => {
      try { await originalEnter(session, enrollment); } catch (error) {
        denied = error instanceof Error && ['paid authorization changed', 'session authorization changed'].includes(error.message);
        throw error;
      }
    };
    const done = activeEntry.run(entry, () => this.config.recipes.get(n.recipe)!.drive(n.run_id, structuredClone(n.task), mode, combined));
    this.live.set(n.run_id, { controller, done });
    try {
      const result = await done;
      if (candidate && (denied || result.errorCode === 'RUN_INPUT_MISMATCH')) await this.diagnostic(n, candidate, denied ? 'authorization_changed' : 'RUN_INPUT_MISMATCH');
      return result;
    } finally { this.live.delete(n.run_id); }
  }
  async diagnoseStaged(n: Enrollment, id: string, reason: string): Promise<boolean> {
    const candidate = await withClient(this.config.connectionString, db => frontier(db, n, this.adapters));
    if (candidate?.kind !== 'staged' || candidate.key !== id) return false;
    await this.diagnostic(n, candidate, reason);
    return true;
  }

  async resumeStaged(n: Enrollment, id: string, signal: AbortSignal): Promise<RunResult> {
    const candidate = await withClient(this.config.connectionString, db => frontier(db, n, this.adapters));
    if (candidate?.kind !== 'staged' || candidate.key !== id)
      return { status: 'FAILED', errorCode: 'RUN_BUSY', budget: { modelCalls: 0, toolCalls: 0 } };
    return this.drive(n, 'resume', signal, candidate);
  }

  async startScheduled(id: string, task: Task, recipe: string, signal: AbortSignal) {
    signal.throwIfAborted();
    return this.drive(await this.enroll(id, task, recipe), 'start', signal);
  }
  async abort(id: string) {
    const live = this.live.get(id);
    if (live) { live.controller.abort(); await live.done.catch(() => { }); }
  }

  private async jobsAfter(cursor: string | null, limit: number): Promise<RecoveryJob[]> {
    // Select work before limiting the page. Authorization, step identity and the
    // exact frontier are checked again under the run lock after discovery.
    const sql = `
      WITH registrations AS (
        SELECT run_id AS id, false AS direct FROM executor_enrollments WHERE tenant_id=$1
        UNION ALL
        SELECT run_id, true FROM executor_direct_runs WHERE tenant_id=$1 AND $3
      ), jobs AS (
        SELECT reg.*, r.status, r.budget_json AS cp,
               (r.status = ANY($6::text[]) OR COALESCE(r.budget_json->'result'->>'status','') = ANY($6::text[])) AS closed
        FROM registrations reg JOIN runs r ON r.id=reg.id
        WHERE r.tenant_id=$1 AND ($2::uuid IS NULL OR reg.id > $2)
      )
      SELECT id, direct FROM jobs j WHERE
        -- An unresolved transport claim needs inspection even on a closed run.
        EXISTS (SELECT FROM actions a WHERE a.run_id=j.id AND a.tool='reconcile' AND a.args_hash='reconcile'
          AND a.status IN ('PENDING','UNKNOWN') AND a.result_json->>'outcome' IS DISTINCT FROM 'manual')
        OR (NOT j.direct AND (
          -- A closed run may still own a charged call with no transport claim.
          (j.closed AND EXISTS (SELECT FROM actions a WHERE a.run_id=j.id AND a.tool=ANY($5::text[])
            AND a.status IN ('PENDING','UNKNOWN') AND a.result_json->>'kind' IS DISTINCT FROM 'executor_manual'
            AND NOT EXISTS (SELECT FROM actions rc WHERE rc.run_id=j.id AND rc.action_key='rc:'||a.action_key)))
          OR (NOT j.closed AND j.status='NEEDS_APPROVAL' AND j.cp->'result'->>'errorCode'='ACTION_UNKNOWN'
            AND j.cp->'pending'->0->>'name'=ANY($5::text[]) AND EXISTS (${settledDelivery}))
          OR (NOT j.closed AND j.cp->>'result' IS NULL AND (
            (j.status='NEEDS_APPROVAL' AND j.cp->>'executorStage' IS NOT NULL AND EXISTS (
              SELECT FROM run_events e WHERE e.run_id=j.id AND e.type='resume_accepted'
                AND e.payload_json->>'requestId'=j.cp->>'executorStage'))
            OR (j.status='RUNNING' AND EXISTS (
              SELECT FROM steps s JOIN actions a ON a.run_id=s.run_id AND a.tool=s.payload_json->>'name'
              LEFT JOIN actions rc ON rc.run_id=a.run_id AND rc.action_key='rc:'||a.action_key
              WHERE s.run_id=j.id AND s.kind='tool' AND a.tool=ANY($5::text[])
                AND ((s.payload_json->>'id'=j.cp->'pending'->0->>'id' AND s.seq::text=j.cp->'pending'->0->>'seq'
                      AND a.status IN ('PENDING','UNKNOWN','SUCCEEDED') AND rc.result_json->>'outcome' IS DISTINCT FROM 'manual')
                  OR (a.status='SUCCEEDED' AND s.status='SUCCEEDED' AND rc.result_json->>'outcome' IN ('receipt','resent')
                      AND s.payload_json->'result'=COALESCE(a.result_json,'null'::jsonb) AND EXISTS (
                        SELECT FROM run_events e WHERE e.run_id=j.id AND e.type='executor_reservation'
                          AND e.payload_json->>'seq'=s.seq::text AND e.payload_json->>'actionKey'=a.action_key))))
            )
          ))
        ))
        -- A settled incident can lack its visible pause after a crash. Already
        -- presented incidents must not occupy background slots while awaiting input.
        OR (NOT j.closed AND j.status IN ('RUNNING','NEEDS_APPROVAL') AND j.cp->>'executorStage' IS NULL
          AND (j.cp->>'result' IS NULL AND j.status='RUNNING' OR
               j.cp->'result'->>'status'='NEEDS_APPROVAL' AND j.cp->'result'->>'errorCode'='ACTION_UNKNOWN')
          AND EXISTS (
            SELECT FROM actions a JOIN run_events incident ON incident.run_id=a.run_id AND incident.type='reconciliation'
            WHERE a.run_id=j.id AND a.tool='reconcile' AND a.status='UNKNOWN' AND a.result_json->>'outcome'='manual'
              AND a.action_key='rc:'||(incident.payload_json->>'actionKey')
              AND (j.cp->'result'->'approval'->>'actionKey' IS NULL OR
                   j.cp->'result'->'approval'->>'actionKey'=incident.payload_json->>'actionKey')
              AND (CASE WHEN a.result_json ? 'toolBinding'
                    THEN j.cp->'pending'->0->>'name'=a.result_json->'toolBinding'->>'tool'
                    ELSE j.cp->'pending'->0 IS NULL AND j.cp->'result'->>'approval' IS NULL END)
              AND NOT EXISTS (
                SELECT FROM run_events active
                LEFT JOIN hf_executor.pause_publications p ON (p.run_id,p.seq)=(active.run_id,active.seq)
                JOIN run_events shown ON shown.run_id=active.run_id AND shown.seq<=active.seq
                WHERE active.run_id=j.id AND active.type='waiting_approval' AND j.status='NEEDS_APPROVAL'
                  AND COALESCE(active.payload_json->>'generation',p.generation::text)=j.cp->>'executorPauseGeneration'
                  AND shown.type='waiting_approval' AND shown.seq>incident.seq
                  AND shown.payload_json->>'actionKey'=incident.payload_json->>'actionKey'
                  AND (CASE WHEN a.result_json ? 'toolBinding' THEN shown.seq=active.seq
                            ELSE shown.payload_json->>'operationId'=incident.payload_json->>'operationId'
                                 AND shown.payload_json->>'reason'=incident.payload_json->>'reason' END)
                  AND NOT EXISTS (SELECT FROM run_events resumed WHERE resumed.run_id=j.id AND resumed.type='resume_accepted'
                                  AND resumed.seq BETWEEN shown.seq AND active.seq)
              )
          ))
      ORDER BY id LIMIT $4`;
    return withClient(this.config.connectionString, async db =>
      (await db.query<RecoveryJob>(sql, [this.config.tenantId, cursor, Boolean(this.config.direct), limit,
        [...this.adapters.keys()], terminalStatuses])).rows);
  }

  private async recover(job: RecoveryJob, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.live.has(job.id)) return;
    if (job.direct) {
      await withClient(this.config.connectionString, db => recoverRun(job.id, {
        ...this.config.direct!, db, signal, facts: this.config.coordinator.facts
      }));
      return;
    }
    const n = await withClient(this.config.connectionString, db => locate(db, job.id, this.config.tenantId));
    if (!n) return;
    const next = await new PostgresStore(this.config.connectionString).withRun(n.run_id, () =>
      withClient(this.config.connectionString, async db => {
        const run = await loadRun(db, n.run_id);
        if (isClosed(run)) { await closePaidReservations(db, n, this.adapters); return; }
        return frontier(db, n, this.adapters);
      }));
    signal.throwIfAborted();
    if (next?.kind === 'invalid') await this.diagnostic(n, next, 'invalid_paid_binding');
    else if (next && this.config.recipes.get(n.recipe)?.digest !== n.digest) {
      if (next.kind !== 'consumed') await this.diagnostic(n, next, 'recipe_unavailable');
    } else if (next) await this.drive(n, 'cold', signal, next);
    else {
      for (const adapter of this.adapters.values()) {
        await withClient(this.config.connectionString, db => recoverRun(n.run_id, {
          ...adapter.deps, db, signal, facts: this.config.coordinator.facts
        }));
      }
    }
  }

  private recoverOnce(job: RecoveryJob, signal: AbortSignal) {
    const active = this.recovering.get(job.id);
    if (active) return active;
    const done = this.recover(job, AbortSignal.any([signal, this.stop.signal]))
      .finally(() => this.recovering.delete(job.id));
    this.recovering.set(job.id, done);
    return done;
  }

  async sweep(signal: AbortSignal): Promise<void> {
    let cursor: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const jobs = await this.jobsAfter(cursor, 32);
      if (!jobs.length) return;
      for (const job of jobs) {
        signal.throwIfAborted();
        await this.recoverOnce(job, signal);
        cursor = job.id;
      }
    }
  }

  private warn(error: unknown) {
    if (!this.stop.signal.aborted) process.emitWarning('Executor sweep deferred: ' + (error instanceof Error ? error.name : 'error'));
  }

  private async discover() {
    const capacity = maxBackgroundRuns - this.recovering.size;
    if (capacity <= 0 || this.stop.signal.aborted) return;
    const jobs = await this.jobsAfter(this.cursor, capacity);
    if (this.stop.signal.aborted) return;
    this.cursor = jobs.length === capacity ? jobs[jobs.length - 1]!.id : null;
    for (const job of jobs) void this.recoverOnce(job, this.stop.signal).catch(error => this.warn(error));
  }

  private schedule() {
    if (this.stop.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.discovery = this.discover().catch(error => this.warn(error)).finally(() => this.schedule());
    }, 1000);
    this.timer.unref();
  }

  start() {
    return this.opening ??= (async () => {
      await installSessionSchema(this.config.connectionString);
      await this.discover();
      this.schedule();
    })();
  }
  async close() {
    this.stop.abort();
    if (this.timer) clearTimeout(this.timer);
    await Promise.allSettled([this.opening, this.discovery]);
    await Promise.allSettled([...this.recovering.values(), ...[...this.live.values()].map(l => l.done)]);
  }

}

export async function openExecutorHost(config: ExecutorHostConfig): Promise<ExecutorHost> {
  if (!config.tenantId || !config.sessionToken || !config.recipes.size) throw Error('missing executor host identity');
  const host = new SessionHost(config);
  try { await host.start(); return host; } catch (error) { await host.close(); throw error; }
}

export { createExecutorSessions } from './sessions.js';
