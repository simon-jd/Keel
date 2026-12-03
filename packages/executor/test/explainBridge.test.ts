import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createBridgeLookup, explain, ExplainError, type BridgeJob, type ExplainSnapshot, type IntentObservation } from '../src/explain.js';

const INTENT = 'ops_' + 'a'.repeat(40);
const RUN = '11111111-1111-4111-8111-111111111111';
const job = (over: Partial<BridgeJob> = {}): BridgeJob => ({ job_id: 'job_1', plan_id: 'plan_1', approval_id: 'approval_1', state: 'SUCCEEDED', output_consumer_release: 'crel_1', confirmed: false, error: null, ...over });

let server: Server | undefined;
afterEach(async () => { if (server) await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined; });
async function bridge(handler: (req: IncomingMessage) => { status: number; body: string }): Promise<{ url: string; seen: { path: string; auth: string | undefined }[] }> {
  const seen: { path: string; auth: string | undefined }[] = [];
  server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', auth: req.headers.authorization });
    const out = handler(req);
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(out.body);
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

describe('createBridgeLookup: Bridge GET /refresh-jobs/by-key/{key} for the submitting principal', () => {
  it('returns the job row without idempotency_key or principal_id, and null for {"job": null}', async () => {
    const b = await bridge(req => req.url!.endsWith(INTENT)
      ? { status: 200, body: JSON.stringify({ job: { ...job(), idempotency_key: INTENT, principal_id: 'agent' } }) }
      : { status: 200, body: '{"job":null}' });
    const lookup = createBridgeLookup({ url: b.url, token: 't'.repeat(43) });
    const found = await lookup(INTENT);
    expect(found).toEqual(job());
    expect(JSON.stringify(found)).not.toContain('idempotency_key');
    expect(await lookup('ops_' + 'b'.repeat(40))).toBeNull();
    expect(b.seen[0]).toEqual({ path: `/refresh-jobs/by-key/${INTENT}`, auth: `Bearer ${'t'.repeat(43)}` });
  });

  it('throws on a non-2xx reply, a non-JSON body, a body without "job", a malformed job, and a malformed key (no request sent)', async () => {
    const replies = [{ status: 503, body: '{"error":{"code":"UNAVAILABLE"}}' }, { status: 200, body: 'not json' }, { status: 200, body: '{}' }, { status: 200, body: '{"job":{"job_id":"j"}}' }];
    let i = 0;
    const b = await bridge(() => replies[i++]!);
    const lookup = createBridgeLookup({ url: b.url, token: 't'.repeat(43) });
    for (let n = 0; n < replies.length; n++) await expect(lookup(INTENT)).rejects.toThrow('BRIDGE_LOOKUP_FAILED');
    await expect(lookup('../consumers/x')).rejects.toThrow('BRIDGE_LOOKUP_FAILED');
    expect(b.seen).toHaveLength(replies.length);
  });
});

/** A data-session snapshot with one intent settled as `settled`; the reader is faked, explain() does the Bridge part. */
function snapshot(settled: IntentObservation['settled'], outcome: 'receipt' | 'resent' | 'manual' = 'receipt', recordedJobId: string | null = 'job_1'): ExplainSnapshot {
  return {
    timeline: [{ at: '2026-12-02T10:00:00.000Z', plane: 'harness', event: 'intent_generated', detail: { intentId: INTENT } }],
    actions: [{ key: `lakebridge:${INTENT}`, at: '2026-12-02T10:00:01.000Z', outcome, ...(outcome === 'manual' ? { reason: 'SUBMISSION_UNRESOLVED' } : {}) }],
    observations: [],
    intents: [{ runId: RUN, intentId: INTENT, planId: 'plan_1', approvalId: 'approval_1', recordedJobId, settled }],
  };
}
const reader = (s: ExplainSnapshot) => ({ readSnapshot: async () => structuredClone(s) });
const now = () => new Date('2026-12-02T10:05:00.000Z');

describe('explain with Bridge by-key lookups', () => {
  it('adds one bridge-plane entry per approved intent; agreement keeps the harness outcome', async () => {
    const asked: string[] = [];
    const out = await explain({ sessionId: RUN }, { reader: reader(snapshot('job')), lookupRefreshJob: async key => { asked.push(key); return job(); }, now });
    expect(asked).toEqual([INTENT]);
    expect(out.outcome).toBe('receipt');
    expect(out.timeline.at(-1)).toEqual({ at: '2026-12-02T10:05:00.000Z', plane: 'bridge', event: 'job_by_key', detail: { intentId: INTENT, found: true, jobId: 'job_1', planId: 'plan_1', approvalId: 'approval_1', state: 'SUCCEEDED', consumerRelease: 'crel_1', agrees: true } });
  });

  it.each([
    ['recorded job, Bridge has none', snapshot('job'), null],
    ['recorded job, Bridge has another job for the key', snapshot('job'), job({ job_id: 'job_2' })],
    ['recorded job, Bridge job bound to another approval', snapshot('job'), job({ approval_id: 'approval_2' })],
    ['terminal recorded, Bridge has a job for this plan and approval', snapshot('terminal', 'receipt', null), job()],
    ['approved but provably never submitted, Bridge has a job', snapshot('unsubmitted', 'receipt', null), job()],
  ])('%s → manual review, reason BRIDGE_DISAGREES', async (_name, snap, found) => {
    const out = await explain({ sessionId: RUN }, { reader: reader(snap), lookupRefreshJob: async () => found, now });
    expect(out).toMatchObject({ outcome: 'manual', reason: 'BRIDGE_DISAGREES' });
    expect((out.timeline.at(-1)!.detail as { agrees: boolean }).agrees).toBe(false);
  });

  it('a terminal whose by-key read hit another plan (CONFLICT) agrees with Bridge returning that other job; no job and no record agree', async () => {
    expect((await explain({ sessionId: RUN }, { reader: reader(snapshot('terminal', 'receipt', null)), lookupRefreshJob: async () => job({ plan_id: 'plan_9' }), now })).outcome).toBe('receipt');
    expect((await explain({ sessionId: RUN }, { reader: reader(snapshot('terminal', 'receipt', null)), lookupRefreshJob: async () => null, now })).outcome).toBe('receipt');
    expect((await explain({ sessionId: RUN }, { reader: reader(snapshot('job', 'resent')), lookupRefreshJob: async () => job(), now })).outcome).toBe('resent');
  });

  it('a failed lookup or no lookup configured is a lookup_error entry and leaves the outcome alone', async () => {
    for (const deps of [{ lookupRefreshJob: async () => { throw new Error('down'); } }, {}]) {
      const out = await explain({ sessionId: RUN }, { reader: reader(snapshot('job')), now, ...deps });
      expect(out.outcome).toBe('receipt');
      expect(out.timeline.at(-1)).toMatchObject({ plane: 'bridge', event: 'lookup_error', detail: { intentId: INTENT } });
    }
  });

  it('an unresolved intent stays manual with its own reason whatever Bridge says', async () => {
    const out = await explain({ sessionId: RUN }, { reader: reader(snapshot('unresolved', 'manual', null)), lookupRefreshJob: async () => job(), now });
    expect(out).toMatchObject({ outcome: 'manual', reason: 'SUBMISSION_UNRESOLVED' });
  });

  it('an unsettled snapshot is refused before Bridge is asked', async () => {
    const snap = snapshot('open');
    snap.actions[0] = { key: `lakebridge:${INTENT}`, at: '2026-12-02T10:00:01.000Z', outcome: 'pending' };
    let asked = 0;
    await expect(explain({ sessionId: RUN }, { reader: reader(snap), lookupRefreshJob: async () => { asked++; return job(); }, now })).rejects.toMatchObject({ code: 'explain_unsettled' });
    expect(asked).toBe(0);
    expect(new ExplainError('explain_unsettled').code).toBe('explain_unsettled');
  });
});
