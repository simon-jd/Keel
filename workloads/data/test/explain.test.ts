import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createBridgeLookup, explain, scopedExplainReader, type TimelineEntry } from 'executor/explain';
import { explainSession } from '../incident/explainCli.js';
import { EVENT, RECOVER_EVENT } from '../idempotency.js';
import type { DataOutcome } from '../session.js';
import { latch } from './fixtures/scriptedBridge.js';
import { operator } from './fixtures/scriptedModel.js';
import { TASK, kit } from './kit.js';
import { TENANT, approvalText, events, intents, sleep } from './support.js';

/** B4.1b: explain over a data session, with Bridge's by-key lookup, on the scripted stack. The lost-reply shape is K7:
 * the scripted Bridge commits the job and holds the reply, the harness process is SIGKILLed, a new process recovers. */
const k = kit();
const WORKER = fileURLToPath(new URL('./crashWorker.ts', import.meta.url));
const CWD = fileURLToPath(new URL('..', import.meta.url));
type Child = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; result?: DataOutcome; mark: string };

function child(opts: { action: 'resume' | 'recover'; runId: string; input?: string; policy?: string; killOn?: Promise<void>; failpoint?: string }): Promise<Child> {
  const mark = randomUUID();
  const env: NodeJS.ProcessEnv = {
    ...process.env, CRASH_DB: k.url, CRASH_RUN: opts.runId, CRASH_ACTION: opts.action, CRASH_INPUT: opts.input ?? '', CRASH_POLICY: opts.policy ?? 'operator', CRASH_MARK: mark,
    CRASH_BRIDGE: JSON.stringify({ url: k.bridge.url, agentToken: k.bridge.agentToken, datasetId: k.bridge.datasetId }),
  };
  delete env['HOLDFAST_FAILPOINT']; delete env['CRASH_HOLD'];
  if (opts.failpoint) env['HOLDFAST_FAILPOINT'] = opts.failpoint;
  return new Promise(resolve => {
    const proc = spawn(process.execPath, ['--import', 'tsx', WORKER], { cwd: CWD, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    proc.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    void opts.killOn?.then(() => proc.kill('SIGKILL'));
    const timer = setTimeout(() => proc.kill('SIGKILL'), 90_000);
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      const line = stdout.split('\n').find(l => l.startsWith('RESULT '));
      resolve({ code, signal, stdout, stderr, mark, ...(line ? { result: JSON.parse(line.slice(7)) as DataOutcome } : {}) });
    });
  });
}
/** Processes still carrying the MCP child's mark after 5 s (the MCP child must die with its harness process). */
async function survivors(mark: string): Promise<number[]> {
  const deadline = Date.now() + 5000;
  let found: number[] = [];
  do {
    found = [];
    for (const entry of readdirSync('/proc')) {
      if (!/^\d+$/.test(entry)) continue;
      try { if (readFileSync(`/proc/${entry}/environ`, 'latin1').split('\0').includes(`HOLDFAST_LB_MCP_MARK=${mark}`)) found.push(Number(entry)); } catch { /* gone */ }
    }
    if (!found.length) return [];
    await sleep(100);
  } while (Date.now() < deadline);
  for (const pid of found) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  return found;
}
const deps = () => ({ reader: scopedExplainReader(k.url, TENANT), lookupRefreshJob: createBridgeLookup({ url: k.bridge.url, token: k.bridge.agentToken }) });
const harness = (t: TimelineEntry[]) => t.filter(e => e.plane !== 'mcp').map(e => e.event);
/** Positions of `wanted` in order inside `events`; fails if any is missing or out of order. */
function inOrder(events: string[], wanted: string[]): void {
  let at = -1;
  for (const name of wanted) {
    const next = events.indexOf(name, at + 1);
    expect(next, `${name} after position ${at} in ${events.join(',')}`).toBeGreaterThan(at);
    at = next;
  }
}

/** Approved run whose submit reply is held by the scripted Bridge after the job commit; the harness process is SIGKILLed. */
async function lostReply() {
  const h = await k.harness();
  const { intent, approvalId } = await k.pausedAndApproved(h);
  const held = latch();
  k.bridge.faults.holdReply = { route: 'POST /refresh-jobs', committed: held.signalCommitted, released: held.released };
  const killed = await child({ action: 'resume', runId: h.runId, input: approvalText(approvalId, intent.planHash), killOn: held.committed });
  expect(killed.signal, killed.stderr).toBe('SIGKILL');
  expect(killed.result).toBeUndefined();
  expect(await survivors(killed.mark)).toEqual([]);
  held.release();
  return { runId: h.runId, intent, approvalId };
}

describe('B4.1b explain over a data session with Bridge by-key lookups (scripted stack)', () => {
  it('lost reply, SIGKILL, restart: explain shows intent, approval, submit with no durable reply, restart, the job found by key and the final state; one job row', async () => {
    const { runId, intent, approvalId } = await lostReply();
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    await expect(explain({ sessionId: runId }, deps())).rejects.toMatchObject({ code: 'explain_unsettled' });

    const recovered = await child({ action: 'recover', runId });
    expect(recovered.code, recovered.stderr).toBe(0);
    expect(recovered.result!.status).toBe('DONE');
    const restarts = (await events(k.url, runId)).filter(e => e.type === RECOVER_EVENT);
    expect(restarts.map(e => e.payload)).toEqual([{ runStatus: 'RUNNING', unanswered: [{ intentId: intent.intentId, attempt: 1 }] }]);

    const out = await explain({ sessionId: runId }, deps());
    expect(out.outcome).toBe('receipt');
    expect(out.reason).toBeUndefined();
    inOrder(harness(out.timeline), ['intent_generated', 'waiting_approval', 'approval_recorded', 'submit_sent', 'submit_unanswered', 'control_restarted', 'job_found_by_key', 'run_finished', 'job_by_key']);
    const [job] = k.bridge.jobsFor(intent.planId, approvalId);
    const by = (name: string) => out.timeline.filter(e => e.event === name).map(e => e.detail as Record<string, unknown>);
    expect(by('submit_sent')).toEqual([expect.objectContaining({ intentId: intent.intentId, attempt: 1 })]);
    expect(by('submit_unanswered')).toEqual([expect.objectContaining({ intentId: intent.intentId, attempt: 1, detectedBy: 'restart' })]);
    expect(by('reply_lost')).toEqual([]);
    expect(by('job_found_by_key')).toEqual([expect.objectContaining({ intentId: intent.intentId, jobId: job!.job_id })]);
    expect(by('run_finished')).toEqual([expect.objectContaining({ status: 'DONE' })]);
    expect(by('job_by_key')).toEqual([{ intentId: intent.intentId, found: true, jobId: job!.job_id, planId: intent.planId, approvalId, state: job!.state, consumerRelease: job!.output_consumer_release, agrees: true }]);
    expect(out.timeline.filter(e => e.event === 'job_by_key').map(e => e.plane)).toEqual(['bridge']);
    expect(JSON.stringify(out)).not.toContain('idempotency_key');
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    expect(k.posts()).toBe(1);

    const cli = await explainSession({ databaseUrl: k.url, tenant: TENANT, runId, bridge: { url: k.bridge.url, token: k.bridge.agentToken } });
    expect(cli.exitCode, cli.stderr).toBe(0);
    expect(cli.json).toMatchObject({ outcome: 'receipt' });
    inOrder(harness((cli.json as { timeline: TimelineEntry[] }).timeline), ['intent_generated', 'approval_recorded', 'submit_sent', 'submit_unanswered', 'control_restarted', 'job_found_by_key', 'run_finished', 'job_by_key']);
  });

  it('starts the explain endpoint with a long multibyte temporary directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), '界'.repeat(33)));
    try {
      vi.stubEnv('TMPDIR', dir);
      const cli = await explainSession({ databaseUrl: k.url, tenant: TENANT, runId: randomUUID() });
      expect(cli.json).toMatchObject({ code: 'not_found' });
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('killed after the submit record, before the POST: the restart shows submit_unanswered, not reply_lost; the same key is resubmitted (resent), one job', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const killed = await child({ action: 'resume', runId: h.runId, input: approvalText(approvalId, intent.planHash), failpoint: 'lb_before_submit' });
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    expect(killed.stdout).toContain('FAILPOINT lb_before_submit');
    expect(await survivors(killed.mark)).toEqual([]);
    expect(k.posts()).toBe(0);
    const recovered = await child({ action: 'recover', runId: h.runId });
    expect(recovered.result?.status, recovered.stderr).toBe('DONE');
    const out = await explain({ sessionId: h.runId }, deps());
    expect(out.outcome).toBe('resent');
    const by = (name: string) => out.timeline.filter(e => e.event === name).map(e => e.detail as Record<string, unknown>);
    expect(by('submit_unanswered')).toEqual([expect.objectContaining({ intentId: intent.intentId, attempt: 1, detectedBy: 'restart' })]);
    expect(by('reply_lost')).toEqual([]);
    inOrder(harness(out.timeline), ['submit_sent', 'submit_unanswered', 'control_restarted', 'submit_sent', 'job_recorded', 'run_finished', 'job_by_key']);
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
  });

  it('a reply received before the receipt commit remains unanswered in the journal', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const killed = await child({ action: 'resume', runId: h.runId, input: approvalText(approvalId, intent.planHash), failpoint: 'lb_after_submit_reply' });
    expect(killed.signal).toBe('SIGKILL');
    expect(killed.stdout).toContain('FAILPOINT lb_after_submit_reply');
    expect((await child({ action: 'recover', runId: h.runId })).result?.status).toBe('DONE');
    const out = await explain({ sessionId: h.runId }, deps());
    expect(out.outcome).toBe('receipt');
    expect(out.timeline.filter(e => e.event === 'reply_lost')).toEqual([]);
    inOrder(harness(out.timeline), ['submit_sent', 'submit_unanswered', 'control_restarted', 'job_found_by_key']);
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
  });

  it('one restart record per stop: a recover killed right after writing it, then another recover, leaves one record and one control_restarted', async () => {
    const { runId, intent, approvalId } = await lostReply();
    const first = await child({ action: 'recover', runId, failpoint: 'lb_after_restart_note' });
    expect(first.signal, first.stderr).toBe('SIGKILL');
    expect(first.stdout).toContain('FAILPOINT lb_after_restart_note');
    expect(await survivors(first.mark)).toEqual([]);
    expect((await events(k.url, runId)).filter(e => e.type === RECOVER_EVENT)).toHaveLength(1);
    const second = await child({ action: 'recover', runId });
    expect(second.result?.status, second.stderr).toBe('DONE');
    expect((await events(k.url, runId)).filter(e => e.type === RECOVER_EVENT)).toHaveLength(1);
    const out = await explain({ sessionId: runId }, deps());
    expect(out.outcome).toBe('receipt');
    expect(out.timeline.filter(e => e.event === 'control_restarted')).toHaveLength(1);
    expect(out.timeline.filter(e => e.event === 'submit_unanswered')).toHaveLength(1);
    expect(out.timeline.filter(e => e.event === 'reply_lost')).toHaveLength(0);
    expect(k.posts()).toBe(1);
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
  });

  it('a Bridge that disagrees with the recorded job turns the outcome into manual review; a failed lookup does not', async () => {
    const { runId } = await lostReply();
    expect((await child({ action: 'recover', runId })).result!.status).toBe('DONE');
    const reader = scopedExplainReader(k.url, TENANT);
    expect(await explain({ sessionId: runId }, { reader, lookupRefreshJob: async () => null })).toMatchObject({ outcome: 'manual', reason: 'BRIDGE_DISAGREES' });
    const failed = await explain({ sessionId: runId }, { reader, lookupRefreshJob: async () => { throw new Error('down'); } });
    expect(failed.outcome).toBe('receipt');
    expect(failed.timeline.at(-1)).toMatchObject({ plane: 'bridge', event: 'lookup_error' });
  });

  it('a reply lost in-band and a same-key resubmit: explained as resent, the lost reply on the mcp plane, two submits, one job', async () => {
    const h = await k.harness(operator());
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.dropPost = true;
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).status).toBe('DONE');
    expect(k.bridge.jobsFor(intent.planId, approvalId)).toHaveLength(1);
    const out = await explain({ sessionId: h.runId }, deps());
    expect(out.outcome).toBe('resent');
    expect(out.timeline.filter(e => e.event === 'submit_sent').map(e => (e.detail as { attempt: number }).attempt)).toEqual([1, 2]);
    const lost = out.timeline.filter(e => e.event === 'reply_lost');
    expect(lost.map(e => [e.plane, (e.detail as { detectedBy: string }).detectedBy])).toEqual([['mcp', 'tool_result']]);
    expect(out.timeline.filter(e => e.event === 'job_recorded')).toHaveLength(1);
    expect(out.timeline.some(e => e.event === 'control_restarted')).toBe(false);
  });

  it('SUBMISSION_UNRESOLVED is manual review with that reason; Bridge has no job', async () => {
    const h = await k.harness(operator({ retryUnknown: false }));
    const { intent, approvalId } = await k.pausedAndApproved(h);
    k.bridge.faults.dropPost = true;
    expect((await h.s.resume(h.runId, approvalText(approvalId, intent.planHash))).reason).toBe('SUBMISSION_UNRESOLVED');
    const out = await explain({ sessionId: h.runId }, deps());
    expect(out).toMatchObject({ outcome: 'manual', reason: 'SUBMISSION_UNRESOLVED' });
    expect(out.timeline.find(e => e.event === 'job_by_key')!.detail).toMatchObject({ found: false, agrees: true });
  });

  it('a run waiting for approval is unsettled; the reader is scoped to its tenant and permitted run', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    await expect(explain({ sessionId: h.runId }, deps())).rejects.toMatchObject({ code: 'explain_unsettled' });
    const [intent] = await intents(k.url, h.runId);
    const approval = await k.humanApprove(intent!.planId, intent!.planHash);
    expect((await h.s.resume(h.runId, approvalText(approval.body.approval_id!, intent!.planHash))).status).toBe('DONE');
    expect((await explain({ sessionId: h.runId }, deps())).outcome).toBe('receipt');
    await expect(explain({ sessionId: h.runId }, { reader: scopedExplainReader(k.url, 'another-tenant') })).rejects.toMatchObject({ code: 'not_found' });
    await expect(explain({ sessionId: h.runId }, { reader: scopedExplainReader(k.url, TENANT, randomUUID()) })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('recover writes the restart record only for a run stored RUNNING (not for a finished or waiting run)', async () => {
    const h = await k.harness();
    await h.s.start(h.runId, TASK);
    await h.s.recover(h.runId);
    expect((await events(k.url, h.runId)).some(e => e.type === RECOVER_EVENT)).toBe(false);
    const [intent] = await intents(k.url, h.runId);
    const approval = await k.humanApprove(intent!.planId, intent!.planHash);
    await h.s.resume(h.runId, approvalText(approval.body.approval_id!, intent!.planHash));
    await h.s.recover(h.runId);
    expect((await events(k.url, h.runId)).some(e => e.type === RECOVER_EVENT)).toBe(false);
    expect((await events(k.url, h.runId)).filter(e => e.type === EVENT.job)).toHaveLength(1);
  });
});
