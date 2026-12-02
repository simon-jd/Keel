import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { actionKey, hash } from 'runtime/actions';
import type { Checkpoint } from 'runtime/types';
import type { StoredEvent } from 'runtime/store';
import {
  EVENT, INTENT_VERSION, PRELOCK, REJECT, foldIntents, intentId, openIntent, parseApprovalInput, type IntentView,
} from '../idempotency.js';
import { LB, redactJob, stripKey } from '../tools.js';
import { dataGate, decide, rederive } from '../approval.js';

const RUN = '00000000-0000-4000-8000-000000000001';
const HASH_A = 'a'.repeat(64);
const listed = JSON.parse(readFileSync(new URL('./fixtures/lakebridge-tools.json', import.meta.url), 'utf8')) as { tools: { name: string; inputSchema: Record<string, unknown> }[] };
const schemaOf = (name: string) => listed.tools.find(tool => tool.name === name)!.inputSchema;

let seq = 0;
const ev = (type: string, payload: unknown): StoredEvent => ({ seq: ++seq, type, payload });
function intentEvent(planId: string, planHash = HASH_A, extra: Record<string, unknown> = {}) {
  return ev(EVENT.intent, { intentId: intentId('t', RUN, planId), planId, planHash, expiresAt: '2030-01-01T00:00:00Z', createActionKey: 'k-' + planId, plan: { plan_id: planId, plan_hash: planHash, expires_at: '2030-01-01T00:00:00Z' }, ...extra });
}

describe('intent key', () => {
  it('pins the canonical bytes (golden vector)', () => {
    expect(INTENT_VERSION).toBe('holdfast.lakebridge.intent/v1');
    expect(intentId('tenant-a', RUN, 'plan_0123456789abcdef')).toBe('ops_e7e9323f14da10b6ba6b3f939a539f52fde1f0f3');
  });
  it('depends on tenant, run and plan only; one plan gives one key and a second plan a second key', () => {
    const k = intentId('t', RUN, 'plan_1');
    expect(k).toMatch(/^ops_[0-9a-f]{40}$/);
    expect(intentId('t', RUN, 'plan_1')).toBe(k);
    expect(intentId('t', RUN, 'plan_2')).not.toBe(k);
    expect(intentId('u', RUN, 'plan_1')).not.toBe(k);
    expect(intentId('t', '00000000-0000-4000-8000-000000000002', 'plan_1')).not.toBe(k);
    expect(k).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);
  });
});

describe('foldIntents and openIntent', () => {
  it('folds approval, submits, job, terminal and unresolved per intent in seq order', () => {
    const k = intentId('t', RUN, 'plan_1');
    const events = [
      ev('hook', {}), intentEvent('plan_1'),
      ev(EVENT.approval, { intentId: k, approvalId: 'approval_1', planHash: HASH_A }),
      ev(EVENT.approval, { intentId: k, approvalId: 'approval_x', planHash: HASH_A }),
      ev(EVENT.submit, { intentId: k, attempt: 1 }),
      ev(EVENT.unresolved, { intentId: k, cause: 'not_found' }),
      ev(EVENT.submit, { intentId: k, attempt: 2 }),
      ev(EVENT.job, { intentId: k, jobId: 'job_1', state: 'QUEUED', via: 'submit', row: { job_id: 'job_1', state: 'QUEUED' } }),
      ev(EVENT.job, { intentId: k, jobId: 'job_1', state: 'SUCCEEDED', via: 'reconcile', row: { job_id: 'job_1', state: 'SUCCEEDED' } }),
      ev(EVENT.terminal, { intentId: 'ops_unknown', code: 'EXPIRED', source: 'harness' }),
    ];
    const [view, ...rest] = foldIntents(events);
    expect(rest).toEqual([]);
    expect(view!.approval).toEqual({ approvalId: 'approval_1', planHash: HASH_A });
    expect(view!.submits).toBe(2);
    expect(view!.job).toMatchObject({ jobId: 'job_1', state: 'SUCCEEDED', via: 'submit' });
    expect(view!.unresolved).toBeUndefined();
    expect(view!.terminal).toBeUndefined();
    expect(openIntent([view!])).toBeUndefined();
  });
  it('keeps the first terminal', () => {
    const k = intentId('t', RUN, 'plan_2');
    const [view] = foldIntents([intentEvent('plan_2'), ev(EVENT.terminal, { intentId: k, code: 'STALE_PLAN', source: 'bridge' }), ev(EVENT.terminal, { intentId: k, code: 'EXPIRED', source: 'harness' })]);
    expect(view!.terminal).toEqual({ code: 'STALE_PLAN', source: 'bridge' });
  });
  it('an open intent is exactly one without a terminal and without a job; approval, submits and unresolved do not matter', () => {
    const k = intentId('t', RUN, 'plan_3');
    const base = [intentEvent('plan_3'), ev(EVENT.approval, { intentId: k, approvalId: 'approval_3', planHash: HASH_A }), ev(EVENT.submit, { intentId: k, attempt: 1 }), ev(EVENT.unresolved, { intentId: k, cause: 'read_failed' })];
    expect(openIntent(foldIntents(base))?.intentId).toBe(k);
    expect(openIntent(foldIntents([...base, ev(EVENT.unsubmitted, { intentId: k })]))?.intentId).toBe(k);
  });
  it('rejects malformed lakebridge records instead of guessing', () => {
    expect(() => foldIntents([ev(EVENT.intent, { intentId: 'x' })])).toThrow('LAKEBRIDGE_BAD_RECORD');
    expect(() => foldIntents([intentEvent('plan_4'), ev(EVENT.terminal, { intentId: intentId('t', RUN, 'plan_4'), code: 'NOPE', source: 'bridge' })])).toThrow('LAKEBRIDGE_BAD_RECORD');
  });
  it('REJECT has the ten Bridge rejection codes and PRELOCK the three pre-lock ones', () => {
    expect([...REJECT].sort()).toEqual(['APPROVAL_REQUIRED', 'CONFLICT', 'EXPIRED', 'FORBIDDEN', 'INCOMPATIBLE_SCHEMA', 'INCOMPLETE_DIFF', 'INTEGRITY_ERROR', 'INVALID_KEYS', 'NOT_FOUND', 'STALE_PLAN']);
    expect([...PRELOCK]).toEqual(['NOT_FOUND', 'FORBIDDEN', 'INTEGRITY_ERROR']);
  });
});

describe('parseApprovalInput', () => {
  it('accepts exactly approval_id and plan_hash in either order', () => {
    expect(parseApprovalInput(`approval_id=approval_1 plan_hash=${HASH_A}`)).toEqual({ approvalId: 'approval_1', planHash: HASH_A });
    expect(parseApprovalInput(`  plan_hash=${HASH_A}\n approval_id=approval_1 `)).toEqual({ approvalId: 'approval_1', planHash: HASH_A });
  });
  it('flags malformed approval text and leaves free text alone', () => {
    expect(parseApprovalInput('approval_id=approval_1')).toBe('invalid');
    expect(parseApprovalInput(`approval_id=approval_1 plan_hash=${HASH_A.toUpperCase()}`)).toBe('invalid');
    expect(parseApprovalInput(`approval_id=approval_1 plan_hash=${HASH_A} extra`)).toBe('invalid');
    expect(parseApprovalInput(`approval_id=-bad plan_hash=${HASH_A}`)).toBe('invalid');
    expect(parseApprovalInput('please continue')).toBeUndefined();
    expect(parseApprovalInput('rebuild instead')).toBeUndefined();
  });
});

describe('model-visible schema and results', () => {
  it('stripKey removes idempotency_key from ExecuteInput and makes job_id the only JobInput identity', () => {
    const execute = stripKey(schemaOf('execute_refresh'), 'ExecuteInput') as { $defs: { ExecuteInput: { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean } } };
    expect(Object.keys(execute.$defs.ExecuteInput.properties)).toEqual(['plan_id', 'approval_id']);
    expect(execute.$defs.ExecuteInput.required).toEqual(['plan_id', 'approval_id']);
    expect(execute.$defs.ExecuteInput.additionalProperties).toBe(false);
    const job = stripKey(schemaOf('get_refresh_job'), 'JobInput') as { $defs: { JobInput: { properties: Record<string, { type?: string }>; required: string[] } } };
    expect(Object.keys(job.$defs.JobInput.properties)).toEqual(['job_id']);
    expect(job.$defs.JobInput.required).toEqual(['job_id']);
    expect(job.$defs.JobInput.properties.job_id!.type).toBe('string');
    expect(JSON.stringify(execute) + JSON.stringify(job)).not.toContain('idempotency_key');
    expect(JSON.stringify(schemaOf('execute_refresh'))).toContain('idempotency_key');
  });
  it('redactJob deep-removes idempotency_key members without touching the input', () => {
    const row = { ok: true, data: { job_id: 'j', idempotency_key: 'ops_x', nested: [{ idempotency_key: 'ops_y', keep: 1 }] } };
    expect(redactJob(row)).toEqual({ ok: true, data: { job_id: 'j', nested: [{ keep: 1 }] } });
    expect(row.data.idempotency_key).toBe('ops_x');
  });
  it('names the seven LakeBridge tools', () => {
    expect([...LB.names].sort()).toEqual(listed.tools.map(tool => tool.name).sort());
  });
});

describe('decide and rederive', () => {
  const ids = { tenantId: 't', runId: RUN };
  const k1 = intentId('t', RUN, 'plan_1');
  const executeArgs = { request: { plan_id: 'plan_1', approval_id: 'approval_1' } };
  const views = (events: StoredEvent[]): IntentView[] => foldIntents(events);
  it('asks for execute only while its intent is open without a durable approval', () => {
    const open = views([intentEvent('plan_1')]);
    expect(decide({ name: 'lakebridge.execute_refresh', args: executeArgs, seq: 4 }, ids, open)).toEqual({ kind: 'ask', reason: 'APPROVAL_REQUIRED' });
    const approved = views([intentEvent('plan_1'), ev(EVENT.approval, { intentId: k1, approvalId: 'approval_1', planHash: HASH_A })]);
    const allowed = decide({ name: 'lakebridge.execute_refresh', args: executeArgs, seq: 4 }, ids, approved);
    expect(allowed).toEqual({ kind: 'allow', binding: { tenantId: 't', runId: RUN, tool: 'lakebridge.execute_refresh', actionKey: actionKey(RUN, 4, 'lakebridge.execute_refresh', executeArgs), argsHash: hash(executeArgs) } });
    expect(decide({ name: 'lakebridge.execute_refresh', args: executeArgs, seq: 4 }, ids, [])).toMatchObject({ kind: 'allow' });
    const final = views([intentEvent('plan_1'), ev(EVENT.terminal, { intentId: k1, code: 'SUPERSEDED', source: 'harness' })]);
    expect(decide({ name: 'lakebridge.execute_refresh', args: executeArgs, seq: 4 }, ids, final)).toMatchObject({ kind: 'allow' });
  });
  it('allows the other six names and denies anything else', () => {
    for (const name of LB.names.filter(n => n !== 'execute_refresh')) expect(decide({ name: `lakebridge.${name}`, args: {}, seq: 1 }, ids, [])).toMatchObject({ kind: 'allow' });
    expect(decide({ name: 'lakebridge.drop_table', args: {}, seq: 1 }, ids, [])).toMatchObject({ kind: 'deny' });
  });
  it('rederive returns a decide() allow for every reserved pending call and nothing else', () => {
    const cp = { pending: [
      { id: 'a', name: 'lakebridge.create_refresh_plan', args: { request: { comparison_id: 'c', consumer_id: 'x', rebuild: false } }, seq: 2, hooked: 'reserved' },
      { id: 'b', name: 'lakebridge.execute_refresh', args: executeArgs, seq: 3, hooked: 'ask' },
      { id: 'c', name: 'lakebridge.get_release', args: {}, seq: 5 },
    ] } as unknown as Checkpoint;
    const out = rederive(cp, ids, []);
    expect(out.map(d => d.binding.actionKey)).toEqual([actionKey(RUN, 2, 'lakebridge.create_refresh_plan', cp.pending[0]!.args)]);
    const gate = dataGate();
    gate.mint(out[0]!);
    expect(gate.approvals()).toEqual([out[0]!.binding]);
    gate.reset([]);
    expect(gate.approvals()).toEqual([]);
  });
});
