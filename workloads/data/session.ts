import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { McpClientPool } from 'mcp-common/clientPool';
import type { ModelClient } from 'models/types';
import { actionKey, canonical } from 'runtime/actions';
import { failpoint } from 'runtime/failpoints';
import { cancelFrame } from 'runtime/frames';
import { createHarness, type Harness, type HarnessCheckpoint, type HarnessExtension } from 'runtime/kernel';
import type { Profile } from 'runtime/profiles';
import { readRunView, type EventInput, type PostgresStore, type RunSession, type RunView } from 'runtime/store';
import type { Budget, ErrorCode, RunResult, Task } from 'runtime/types';
import { recoverWaitingEvent, sessionEventStore } from '../common/session.js';
import { dataGate, lakebridgeHook, rederive, HOOK_NAME, type DataGate } from './approval.js';
import { EVENT, RECOVER_EVENT, foldIntents, loadIntents, openIntent, parseApprovalInput, type RecoverRecord } from './idempotency.js';
import { LB, envelope, jobSchema, presentLakebridgeTools, redactJob } from './tools.js';

export const DATA_PROFILE: Profile = Object.freeze({
  name: 'lakeops', hooks: [HOOK_NAME], context: 'none', offload: false, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: true, promptLayout: 'stable_prefix', budget: Object.freeze({ modelCalls: 24, toolCalls: 12 }),
}) as Profile;

export type DataOutcome = RunResult & {
  reason?: 'PLAN_HASH_MISMATCH' | 'INVALID_APPROVAL_INPUT' | 'NO_OPEN_INTENT' | 'APPROVAL_ALREADY_RECORDED' | 'CONFLICT' | 'RUN_BUSY'
    | 'SUBMISSION_UNRESOLVED' | 'APPROVED_NOT_SUBMITTED';
  reconciled?: string[];
};
export interface DataSession {
  start(runId: string, input: string, signal?: AbortSignal): Promise<DataOutcome>;
  resume(runId: string, input: string, signal?: AbortSignal): Promise<DataOutcome>;
  recover(runId: string, signal?: AbortSignal): Promise<DataOutcome>;
  close(): Promise<void>;
}

/** Kernel codes that come from failure() without touching the stored run (kernel.ts:96, 232-243, 571-572). */
const NO_FINALE: readonly ErrorCode[] = ['RUN_BUSY', 'STORE_ERROR', 'RUN_INPUT_MISMATCH'];
const FINAL = new Set(['DONE', 'FAILED', 'BUDGET_EXCEEDED']);
const FINALE_READ_MS = 12_000;
const FINALE_LOCK_TRIES = 10;
const FINALE_LOCK_WAIT_MS = 100;
/** runs.id is a uuid column; the route answers 404 before any read (sessions.ts:537), here as for a missing run (R-B1). */
const RUN_ID = z.uuid();

function systemSection(): string {
  const text = readFileSync(new URL('./agents/lakeops.md', import.meta.url), 'utf8');
  return text.replace(/^---\n[\s\S]*?\n---\n+/, '').trim();
}
function presented(status: string, result: RunResult | undefined): string {
  if (result?.errorCode === 'CANCELLED') return 'CANCELLED';
  if (status === 'NEEDS_APPROVAL' || result?.status === 'NEEDS_APPROVAL') return 'WAITING_APPROVAL';
  return status;
}
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const zero = (): Budget => ({ modelCalls: 0, toolCalls: 0 });

export async function startDataSession(o: { store: PostgresStore; model: ModelClient; pool: McpClientPool; tenantId: string; modelName: string; now?: () => Date }): Promise<DataSession> {
  const cs = o.store.connectionString;
  const now = o.now ?? (() => new Date());
  const listed = (await o.pool.tools()).filter(tool => tool.name.startsWith(`${LB.server}.`));
  const tools = presentLakebridgeTools(o.pool, listed, { connectionString: cs, tenantId: o.tenantId, now });
  const prompt = systemSection();
  const events = sessionEventStore(o.store);
  const ids = (runId: string) => ({ tenantId: o.tenantId, runId });

  function harnessFor(gate: DataGate, resumeSnapshot?: Pick<RunView, 'tenantId' | 'budgetJson'>): Harness {
    const extension: HarnessExtension = { name: 'lakebridge', hooks: [lakebridgeHook({ gate, connectionString: cs })], systemPromptSection: () => prompt };
    return createHarness({ profile: DATA_PROFILE, store: events, model: o.model, tools, extensions: [extension], approvals: () => gate.approvals(), ...(resumeSnapshot ? { resumeSnapshot } : {}) });
  }
  const drive = <T>(signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> => cancelFrame.run(signal ?? new AbortController().signal, work);

  /** Re-enter through the kernel with a gate re-derived from durable state. One more pass when the kernel stopped for an
   * approval of a call another entry reserved after our read (it then holds a reserved call whose binding we lacked). */
  async function enter(runId: string, signal: AbortSignal | undefined, resumeSnapshot?: Pick<RunView, 'tenantId' | 'budgetJson'>): Promise<RunResult> {
    let result: RunResult | undefined;
    for (let pass = 0; pass < 2; pass++) {
      const view = await readRunView(cs, runId);
      const gate = dataGate();
      if (view) gate.reset(rederive(view.budgetJson, ids(runId), await loadIntents(cs, runId)));
      result = await drive(signal, () => harnessFor(gate, pass === 0 ? resumeSnapshot : undefined).resume(runId));
      if (!(result.status === 'NEEDS_APPROVAL' && result.errorCode === 'APPROVAL_REQUIRED' && result.approval)) break;
      const after = await readRunView(cs, runId);
      const reserved = after?.budgetJson.pending.find(call => call.hooked === 'reserved' && actionKey(runId, call.seq, call.name, call.args) === result!.approval!.actionKey);
      if (!reserved) break;
    }
    return result!;
  }

  async function withLockRetry<T>(runId: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    for (let attempt = 0; attempt < FINALE_LOCK_TRIES; attempt++) {
      const out = await o.store.withRun(runId, async session => ({ value: await work(session) }));
      if (out) return out.value;
      await delay(FINALE_LOCK_WAIT_MS);
    }
    return undefined;
  }

  /** B4.1b: a durable restart record for explain. Taking the run lock proves no live process holds the run, so a run still
   * stored RUNNING was left by a control process that stopped mid-run. Busy lock or any other status: nothing is written.
   * One record per stop: when the run's newest event already is a restart record, nothing durable happened since (for
   * example two recovers raced and this one may still lose the kernel entry), so that record already says it all. */
  async function noteRestart(runId: string): Promise<void> {
    try {
      await o.store.withRun(runId, async session => {
        if ((await session.load())?.status !== 'RUNNING') return;
        const listed = await session.listEvents();
        if (listed.at(-1)?.type === RECOVER_EVENT) return;
        const unanswered = foldIntents(listed).filter(view => !view.terminal && !view.job && view.submits > 0).map(view => ({ intentId: view.intentId, attempt: view.submits }));
        const record: RecoverRecord = { runStatus: 'RUNNING', unanswered };
        await session.appendEvent(RECOVER_EVENT, record);
      });
    } catch { /* the kernel entry that follows reports store failures */ }
  }

  /** §7.4: settle an approved intent of a run whose stored result is final. No resubmit outside a kernel reservation. */
  async function finale(runId: string, result: RunResult): Promise<DataOutcome> {
    if (result.errorCode && NO_FINALE.includes(result.errorCode)) return result;
    let extra: Pick<DataOutcome, 'reason' | 'reconciled'> | undefined;
    try {
      extra = await withLockRetry(runId, async session => {
        const row = await session.load();
        const stored = (row?.budgetJson as HarnessCheckpoint | undefined)?.result;
        if (!stored || !FINAL.has(stored.status)) return {};
        const candidate = foldIntents(await session.listEvents()).find(view => !view.terminal && !view.job && view.approval);
        if (!candidate) return {};
        if (candidate.submits === 0) {
          if (!candidate.unsubmitted) await session.appendEvent(EVENT.unsubmitted, { intentId: candidate.intentId });
          return { reason: 'APPROVED_NOT_SUBMITTED' as const };
        }
        let found: ReturnType<typeof envelope> | undefined;
        try {
          found = envelope(await o.pool.invoke(LB.server, 'get_refresh_job', { request: { idempotency_key: candidate.intentId } }, undefined, AbortSignal.timeout(FINALE_READ_MS), true));
        } catch { found = undefined; }
        failpoint('lb_after_finale_read');
        if (found?.ok && found.data) {
          const job = jobSchema.safeParse(found.data);
          if (job.success && job.data.plan_id === candidate.planId && job.data.approval_id === candidate.approval!.approvalId) {
            await session.appendEvent(EVENT.job, { intentId: candidate.intentId, jobId: job.data.job_id, state: job.data.state, via: 'reconcile', row: redactJob(job.data) });
            return { reconciled: [job.data.job_id] };
          }
          if (job.success) {
            await session.appendEvent(EVENT.terminal, { intentId: candidate.intentId, code: 'CONFLICT', source: 'bridge' });
            return { reason: 'CONFLICT' as const };
          }
        }
        const cause = found?.ok && !found.data ? 'not_found' as const : 'read_failed' as const;
        if (candidate.unresolved?.cause !== cause) await session.appendEvent(EVENT.unresolved, { intentId: candidate.intentId, cause });
        return { reason: 'SUBMISSION_UNRESOLVED' as const };
      });
    } catch { extra = undefined; }
    return { ...result, ...(extra ?? {}) };
  }

  return {
    async start(rawRunId, input, signal) {
      const runId = rawRunId.toLowerCase();
      const gate = dataGate();
      const task: Task = { tenantId: o.tenantId, input, model: o.modelName, capabilities: tools.map(tool => tool.name) };
      const result = await drive(signal, () => harnessFor(gate).run(runId, task));
      return finale(runId, result);
    },

    async recover(rawRunId, signal) {
      const runId = rawRunId.toLowerCase();
      if (!RUN_ID.safeParse(runId).success) return { status: 'FAILED', errorCode: 'RUN_INPUT_MISMATCH', budget: zero() };
      await noteRestart(runId);
      failpoint('lb_after_restart_note');
      return finale(runId, await enter(runId, signal));
    },

    /** POST /v1/sessions/:id/resume, branch for branch (sessions.ts:536-631), plus the data steps of §7.2. */
    async resume(rawRunId, input, signal) {
      const runId = rawRunId.toLowerCase();
      if (!RUN_ID.safeParse(runId).success) return { status: 'FAILED', errorCode: 'RUN_INPUT_MISMATCH', budget: zero() };
      const view = await readRunView(cs, runId);                                                     // R-B1
      if (!view) return { status: 'FAILED', errorCode: 'RUN_INPUT_MISMATCH', budget: zero() };
      if (presented(view.status, view.budgetJson.result) !== 'WAITING_APPROVAL') return { status: 'FAILED', budget: { ...view.budgetJson.used }, reason: 'CONFLICT' };
      type Prepared = { early: DataOutcome } | { snapshot: Pick<RunView, 'tenantId' | 'budgetJson'> };
      const prepared = await o.store.withRun(runId, async (session): Promise<Prepared> => {
        const loaded = await session.load();
        if (loaded?.status !== 'NEEDS_APPROVAL' || canonical(loaded.budgetJson) !== canonical(view.budgetJson)) return { early: { status: 'FAILED', errorCode: 'RUN_BUSY', budget: { ...view.budgetJson.used }, reason: 'RUN_BUSY' } }; // R-B3
        const checkpoint = loaded.budgetJson as HarnessCheckpoint;
        await recoverWaitingEvent(session, checkpoint);                                              // R-B4
        const snapshot = structuredClone(checkpoint);
        const waiting = (reason: NonNullable<DataOutcome['reason']>): Prepared => ({ early: { status: 'NEEDS_APPROVAL', errorCode: snapshot.result?.errorCode ?? 'APPROVAL_REQUIRED', budget: { ...snapshot.used }, reason } });
        const dataEvents: EventInput[] = [];
        const parsed = parseApprovalInput(input);
        if (parsed === 'invalid') return waiting('INVALID_APPROVAL_INPUT');                          // data 2
        if (parsed) {
          const open = openIntent(foldIntents(await session.listEvents()));
          if (!open) return waiting('NO_OPEN_INTENT');                                               // data 3a
          if (open.approval) {                                                                        // data 3b
            if (open.approval.approvalId !== parsed.approvalId || open.approval.planHash !== parsed.planHash) return waiting('APPROVAL_ALREADY_RECORDED');
          } else if (open.planHash === parsed.planHash) {                                             // data 3c
            dataEvents.push({ type: EVENT.approval, payload: { intentId: open.intentId, approvalId: parsed.approvalId, planHash: parsed.planHash } });
          } else {                                                                                    // data 3d
            const result: RunResult = { status: 'FAILED', errorCode: 'TOOL_DENIED', budget: { ...checkpoint.used } };
            checkpoint.result = result;
            await session.save(checkpoint, 'FAILED', undefined, { events: [{ type: EVENT.terminal, payload: { intentId: open.intentId, code: 'PLAN_HASH_MISMATCH', source: 'harness' } }] });
            return { early: { ...result, reason: 'PLAN_HASH_MISMATCH' } };
          }
        }
        const queued = Array.isArray(checkpoint.queuedInput) ? checkpoint.queuedInput : [];
        if (checkpoint.result === undefined) {                                                        // R-B5
          if (queued.at(-1) !== input) checkpoint.queuedInput = [...queued, input];
        } else {
          const kept = [];
          for (const call of checkpoint.pending) {                                                    // R-B6
            if (call.hooked !== 'ask') { kept.push(call); continue; }
            const row = await session.action(actionKey(runId, call.seq, call.name, call.args));
            if (row?.status === 'SUCCEEDED') { checkpoint.messages.push({ role: 'tool', content: canonical(row.resultJson), toolCallId: call.id }); continue; }
            delete call.hooked;
            kept.push(call);
          }
          checkpoint.pending = kept;
          checkpoint.queuedInput = [...queued, input];                                                // R-B8 (R-B7: no route approvals)
          delete checkpoint.result;
        }
        if (dataEvents.length || canonical(checkpoint) !== canonical(snapshot)) await session.save(checkpoint, 'NEEDS_APPROVAL', undefined, { events: dataEvents }); // R-B10
        failpoint('lb_after_resume_commit');
        return { snapshot: { tenantId: loaded.tenantId, budgetJson: snapshot } };
      });
      if (!prepared) return { status: 'FAILED', errorCode: 'RUN_BUSY', budget: { ...view.budgetJson.used }, reason: 'RUN_BUSY' };   // R-B2
      if ('early' in prepared) return prepared.early;
      return finale(runId, await enter(runId, signal, prepared.snapshot));                           // R-B9, R-B10
    },

    async close() { await o.pool.close(); },
  };
}
