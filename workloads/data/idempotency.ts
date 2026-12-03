import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonical } from 'runtime/actions';
import { listEventsAfter, type StoredEvent } from 'runtime/store';

/** Harness-owned intent identity for one LakeBridge plan in one run. It never reaches the model. */
export const INTENT_VERSION = 'holdfast.lakebridge.intent/v1';
export const LOGICAL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const PLAN_HASH = /^[0-9a-f]{64}$/;

/** 'ops_' + sha256(canonical([version, tenantId, runId, planId]))[:40]: no seq, round, step, action key or time. */
export function intentId(tenantId: string, runId: string, planId: string): string {
  return 'ops_' + createHash('sha256').update(canonical([INTENT_VERSION, tenantId, runId, planId])).digest('hex').slice(0, 40);
}

export type StoredPlan = { plan_id: string; plan_hash: string; expires_at: string } & Record<string, unknown>;
export type Intent = { intentId: string; planId: string; planHash: string; expiresAt: string; createActionKey: string; plan: StoredPlan };
export const REJECT = ['NOT_FOUND', 'FORBIDDEN', 'INTEGRITY_ERROR', 'STALE_PLAN', 'EXPIRED', 'APPROVAL_REQUIRED', 'CONFLICT', 'INCOMPATIBLE_SCHEMA', 'INVALID_KEYS', 'INCOMPLETE_DIFF'] as const;
/** Codes Bridge can return before it takes the consumer row lock (jobs.py:143-145). */
export const PRELOCK = ['NOT_FOUND', 'FORBIDDEN', 'INTEGRITY_ERROR'] as const;
export type TerminalCode = (typeof REJECT)[number] | 'PLAN_HASH_MISMATCH' | 'SUPERSEDED';
export type JobVia = 'lookup' | 'submit' | 'reconcile';
export type IntentView = Intent & {
  approval?: { approvalId: string; planHash: string };
  submits: number;
  job?: { jobId: string; state: string; via: JobVia; row: Record<string, unknown> };
  terminal?: { code: TerminalCode; source: 'harness' | 'bridge' };
  unresolved?: { cause: 'not_found' | 'read_failed' };
  unsubmitted?: true;
};
export const EVENT = {
  intent: 'lakebridge_intent', approval: 'lakebridge_approval', submit: 'lakebridge_submit', job: 'lakebridge_job',
  terminal: 'lakebridge_terminal', unresolved: 'lakebridge_unresolved', unsubmitted: 'lakebridge_unsubmitted',
} as const;

/** Written by DataSession.recover when it finds the run stored RUNNING with no live holder of the run lock: the previous control
 * process stopped mid-run; one per stop (not written again while it is the run's newest event). `unanswered` lists the approved
 * intents whose latest submit has no recorded outcome; whether that request reached Bridge is not known here. Not folded. */
export const RECOVER_EVENT = 'lakebridge_recover';
export type RecoverRecord = { runStatus: 'RUNNING'; unanswered: { intentId: string; attempt: number }[] };

const id = z.string().regex(LOGICAL_ID);
const planHash = z.string().regex(PLAN_HASH);
const iso = z.string().refine(value => Number.isFinite(Date.parse(value)));
const terminalCode = z.enum([...REJECT, 'PLAN_HASH_MISMATCH', 'SUPERSEDED']);
const storedPlan = z.object({ plan_id: id, plan_hash: planHash, expires_at: iso }).passthrough();
const records = {
  [EVENT.intent]: z.object({ intentId: id, planId: id, planHash, expiresAt: iso, createActionKey: z.string().min(1), plan: storedPlan }).strict(),
  [EVENT.approval]: z.object({ intentId: id, approvalId: id, planHash }).strict(),
  [EVENT.submit]: z.object({ intentId: id, attempt: z.number().int().positive() }).strict(),
  [EVENT.job]: z.object({ intentId: id, jobId: id, state: z.string().min(1), via: z.enum(['lookup', 'submit', 'reconcile']), row: z.record(z.string(), z.unknown()) }).strict(),
  [EVENT.terminal]: z.object({ intentId: id, code: terminalCode, source: z.enum(['harness', 'bridge']) }).strict(),
  [EVENT.unresolved]: z.object({ intentId: id, cause: z.enum(['not_found', 'read_failed']) }).strict(),
  [EVENT.unsubmitted]: z.object({ intentId: id }).strict(),
} as const;
const types = new Set<string>(Object.values(EVENT));

function parse<T extends keyof typeof records>(type: T, payload: unknown): z.infer<(typeof records)[T]> {
  const parsed = records[type].safeParse(payload);
  if (!parsed.success) throw new Error('LAKEBRIDGE_BAD_RECORD');
  return parsed.data as z.infer<(typeof records)[T]>;
}

/** Per intent in seq order: first approval and first terminal are final; a job is final for submission
 * (later rows for the same job only update its state); a job clears an earlier unresolved record. */
export function foldIntents(events: readonly StoredEvent[]): IntentView[] {
  const views = new Map<string, IntentView>();
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (!types.has(event.type)) continue;
    if (event.type === EVENT.intent) {
      const record = parse(EVENT.intent, event.payload);
      if (!views.has(record.intentId)) views.set(record.intentId, { ...record, plan: record.plan as StoredPlan, submits: 0 });
      continue;
    }
    const type = event.type as Exclude<(typeof EVENT)[keyof typeof EVENT], 'lakebridge_intent'>;
    const record = parse(type, event.payload);
    const view = views.get(record.intentId);
    if (!view) continue;
    switch (type) {
      case EVENT.approval: { const r = record as z.infer<(typeof records)['lakebridge_approval']>; view.approval ??= { approvalId: r.approvalId, planHash: r.planHash }; break; }
      case EVENT.submit: view.submits++; break;
      case EVENT.job: {
        const r = record as z.infer<(typeof records)['lakebridge_job']>;
        if (!view.job) view.job = { jobId: r.jobId, state: r.state, via: r.via, row: r.row };
        else if (view.job.jobId === r.jobId) view.job = { ...view.job, state: r.state, row: r.row };
        delete view.unresolved;
        break;
      }
      case EVENT.terminal: { const r = record as z.infer<(typeof records)['lakebridge_terminal']>; view.terminal ??= { code: r.code, source: r.source }; break; }
      case EVENT.unresolved: { const r = record as z.infer<(typeof records)['lakebridge_unresolved']>; if (!view.job) view.unresolved = { cause: r.cause }; break; }
      case EVENT.unsubmitted: view.unsubmitted = true; break;
    }
  }
  return [...views.values()];
}

export async function loadIntents(connectionString: string, runId: string): Promise<IntentView[]> {
  return foldIntents(await listEventsAfter(connectionString, runId, 0));
}

/** Exactly: no terminal and no job. Approval, submit records and unresolved records do not matter. */
export function openIntent(intents: readonly IntentView[]): IntentView | undefined {
  return intents.filter(view => !view.terminal && !view.job).at(-1);
}

/** Exactly the two tokens approval_id=<LogicalID> plan_hash=<64 lowercase hex>, either order. */
export function parseApprovalInput(input: string): { approvalId: string; planHash: string } | 'invalid' | undefined {
  if (!input.includes('approval_id=')) return undefined;
  const tokens = input.trim().split(/\s+/);
  if (tokens.length !== 2) return 'invalid';
  let approvalId: string | undefined;
  let hash: string | undefined;
  for (const token of tokens) {
    if (token.startsWith('approval_id=') && approvalId === undefined) approvalId = token.slice('approval_id='.length);
    else if (token.startsWith('plan_hash=') && hash === undefined) hash = token.slice('plan_hash='.length);
    else return 'invalid';
  }
  if (!approvalId || !hash || !LOGICAL_ID.test(approvalId) || !PLAN_HASH.test(hash)) return 'invalid';
  return { approvalId, planHash: hash };
}

export function isPlanHash(value: unknown): value is string { return typeof value === 'string' && PLAN_HASH.test(value); }
export function isLogicalId(value: unknown): value is string { return typeof value === 'string' && LOGICAL_ID.test(value); }
export function isIso(value: unknown): value is string { return typeof value === 'string' && Number.isFinite(Date.parse(value)); }
