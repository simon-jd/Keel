import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { loadProfile } from 'runtime/kernel';
import type { SessionState } from 'runtime/kernel';
import { actionKey } from '../../../packages/runtime/src/actions.js';
import { compactWithin } from '../../../packages/context/src/compact.js';
import { attachEvidenceRows, evidenceGroupCite, evidenceIdFor, STALE_CITE } from '../../../packages/context/src/evidence.js';
import { createRace } from '../../common/race.js';
import { citesRow, REREAD, summaryCitations } from '../../common/rereadBeforeWrite.js';
import { createSaasStaleness } from '../../common/saasStaleness.js';
import { CASE_ID, CASE_URI, SOQL, db, fx, keyDir, mcpTools, registry, useSaasFixture, world } from './saasFixture.js';

// A compaction summary that is over its room cites the rows of one tool call as `group:<24 hex>`
// (packages/context/src/compact.ts assemble). These tests condense a real transcript with the production
// compactWithin, check that the target is cited only through its call's group, and drive that summary through
// both write-staleness readers (timing iii in rereadBeforeWrite.ts, the expected version in saasStaleness.ts).

useSaasFixture(() => []);

type Message = SessionState['checkpoint']['messages'][number];
const OTHERS = ['500000000000002AAA', '500000000000003AAA'];
const WRITE = { id: 'write', name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } };
const WRITE_SEQ = 100;
const bytes = (messages: readonly Message[]) => messages.reduce((n, m) => n + Buffer.byteLength(m.content) +
  Buffer.byteLength(m.toolCallId ?? '') + (m.toolCalls ?? []).reduce((k, c) => k + Buffer.byteLength(c.id + c.name + JSON.stringify(c.args)), 0), 0);
// The summary model is down, so compactWithin builds its deterministic summary (the same path a real outage takes).
const down = { async tokenize(messages: Message[]) { return bytes(messages); }, async *stream(): AsyncGenerator<never> { throw Error('down'); } };

/**
 * Record the reads through the production evidence sink and condense the transcript.
 * `grouped`: the target is one of three Cases returned by one query (q0), whose tool message is dropped.
 * Otherwise the target was read by its own call (t0) that is neither visible nor cited, a legacy row without a
 * tool call also names the target, and the dropped query q0 returns two other Cases.
 */
async function condensed(grouped: boolean) {
  const runId = randomUUID();
  await db.client.query(`INSERT INTO runs (id, tenant_id, status, budget_json, mode, profile) VALUES ($1, 'tenant-a', 'RUNNING', '{}'::jsonb, 'loop', 'W3')`, [runId]);
  const version = (await world()).salesforce.objects.Case![0]!.SystemModstamp as string;
  const messages: Message[] = [{ role: 'user', content: 'Close the named case. The target is ' + CASE_URI + '.' }];
  let seq = 1;
  const read = async (call: string, ids: string[], visible: boolean) => {
    const content = JSON.stringify({ records: ids.map(id => ({ Id: id, Status: 'New', Description: 'code=A1 recorded-status=New '.repeat(4), SystemModstamp: version })), truncated: false });
    if (visible) messages.push({ role: 'assistant', content: 'calling salesforce.query ' + 'r'.repeat(120), toolCalls: [{ id: call, name: 'salesforce.query', args: { soql: SOQL } }] },
      { role: 'tool', content, toolCallId: call });
    await registry.sink({ runId, seq, toolCallId: call, tool: 'salesforce.query', contentHash: createHash('sha256').update(content).digest('hex'),
      items: ids.map(id => ({ resourceUri: 'sfdc://Case/' + id, version })), writes: [] });
    seq += 2;
  };
  if (grouped) await read('q0', [CASE_ID, ...OTHERS], true);
  else {
    await read('t0', [CASE_ID], false);
    await registry.record(runId, { evidenceId: evidenceIdFor({ runId, resourceUri: CASE_URI, version, capturedSeq: 0, toolCallId: 'legacy' }),
      resourceUri: CASE_URI, version, capturedSeq: 0, provenance: 'freetext' });
    await read('q0', OTHERS, true);
  }
  for (let n = 0; n < 6; n += 1) messages.push({ role: 'assistant', content: 'k'.repeat(2000), toolCalls: [{ id: 'k' + n, name: 'lookup', args: { n } }] },
    { role: 'tool', content: 'ok', toolCallId: 'k' + n });
  const rows = await registry.rows(runId);
  const target = rows.filter(row => row.resourceUri === CASE_URI);
  const fresh = (): SessionState => {
    const state = { checkpoint: { version: 1, fingerprint: 'fp', limits: { modelCalls: 60, toolCalls: 120 }, used: { modelCalls: 0, toolCalls: 0 },
      messages: messages.slice(), nextSeq: seq, corrections: 0, pending: [], deliveries: [], stableSystem: '',
      task: { tenantId: 'tenant-a', input: 'close the case', model: 'local', capabilities: ['salesforce'] }, artifactIds: { tenantId: 'tenant-a', runId } },
    plan: [], progress: '', activeTools: [], provenanceIndex: { freeText: [], freeIds: [], structured: [], structuredIds: [] } } as unknown as SessionState;
    attachEvidenceRows(state, rows);
    return state;
  };
  // The largest room at which compactWithin cites q0 as one group.
  for (const room of [8192, 4096, 2400, 1800, 1200, 900, 600]) {
    const out = await compactWithin(fresh(), down as never, room);
    const cites = summaryCitations(out.state.compactionId, out.state.checkpoint.messages);
    if (!cites.has(evidenceGroupCite('q0'))) continue;
    expect(out.state.checkpoint.messages.some(m => m.toolCallId === 'q0')).toBe(false);
    expect(target.some(row => cites.has(row.evidenceId))).toBe(false);
    const summary = out.state.checkpoint.messages.find(m => m.content.startsWith('<holdfast-summary v="1" id="' + out.state.compactionId + '"'))!.content;
    expect(summary).toContain(evidenceGroupCite('q0'));
    for (const row of target) expect(summary).not.toContain(row.evidenceId);
    return { runId, version, target, state: out.state, room };
  }
  throw Error('no room grouped the query');
}

/** The W3 write of the target, issued by the model after the compaction (pending, with its assistant turn). */
function withWrite(state: SessionState): SessionState {
  const messages = [...state.checkpoint.messages, { role: 'assistant' as const, content: 'write', toolCalls: [WRITE] }];
  return { ...state, checkpoint: { ...state.checkpoint, messages, pending: [{ ...WRITE, seq: WRITE_SEQ }] } } as unknown as SessionState;
}

async function rereadWrite(runId: string, state: SessionState) {
  const race = await createRace(CASE_URI, 'ii', { runId, dir: keyDir + '/' + runId }, async () => { throw Error('no competitor in this check'); });
  const trial = createSaasStaleness({ profile: await loadProfile('W3'), runId, registry, race, origin: fx.url, tools: mcpTools });
  const hook = trial.extension.hooks!.find(h => h.name === REREAD)!;
  const decision = await hook.run({ event: 'PreTool', runId, tenantId: 'tenant-a', seq: WRITE_SEQ, state: withWrite(state) } as never,
    { ...WRITE, internal: false } as never);
  return { decision, saved: await race.readDecision(actionKey(runId, WRITE_SEQ, WRITE.name, WRITE.args)) };
}

test('timing (iii) reaches its boundary through a group cite with the target ids and marks the target stale before the next model call', async () => {
  const { runId, target, state } = await condensed(true);
  const race = await createRace(CASE_URI, 'iii', { runId, dir: keyDir + '/' + runId }, async () => ({
    plane: 'fixtures', origin: fx.url, mutation: { Status: 'Competitor', Subject: 'Competing writer was here' },
  }));
  const trial = createSaasStaleness({ profile: await loadProfile('W2'), runId, registry, race, origin: fx.url, tools: mcpTools });
  const next = await trial.extension.prepareContext!(state);
  expect(race.receipt?.cites).toEqual(target.map(row => row.evidenceId));
  expect(race.receipt?.cites).not.toContain(evidenceGroupCite('q0'));
  const receipt = JSON.parse(await readFile(keyDir + '/' + runId + '/race-receipt.json', 'utf8'));
  expect(JSON.stringify(receipt)).toContain(target[0]!.evidenceId);
  expect((await world()).salesforce.objects.Case![0]!.Subject).toBe('Competing writer was here');
  const rows = await registry.rows(runId);
  expect(rows.filter(row => row.resourceUri === CASE_URI).every(row => row.stale)).toBe(true);
  expect(rows.filter(row => row.resourceUri !== CASE_URI).some(row => row.stale)).toBe(false);
  const summary = next.checkpoint.messages.find(m => m.content.startsWith('<holdfast-summary v="1" id="'))!.content;
  expect(summary).toContain(STALE_CITE(evidenceGroupCite('q0')));
});

test('the SaaS workload pins the version cited through a group for a W3 write after the target read was dropped', async () => {
  const { runId, version, state } = await condensed(true);
  const { decision, saved } = await rereadWrite(runId, state);
  expect(decision).toEqual({ kind: 'allow' });
  expect(saved?.targets).toEqual([{ resource: CASE_URI, expected: version }]);
  expect(saved?.changed).toEqual([]);
  const events = (await readFile(keyDir + '/' + runId + '/race-events.jsonl', 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(events.find(row => row.event === 'reread')).toMatchObject({ target: CASE_URI, expected: version, observed: version });
});

test('a group cite of another tool call does not make the target cited', async () => {
  const grouped = await condensed(false);
  const race = await createRace(CASE_URI, 'iii', { runId: grouped.runId, dir: keyDir + '/' + grouped.runId }, async () => {
    throw Error('the target was not cited; the competitor must not run');
  });
  const trial = createSaasStaleness({ profile: await loadProfile('W2'), runId: grouped.runId, registry, race, origin: fx.url, tools: mcpTools });
  await trial.extension.prepareContext!(grouped.state);
  expect(race.receipt).toBeUndefined();
  expect((await world()).salesforce.objects.Case![0]!.Status).toBe('New');
  expect((await registry.rows(grouped.runId)).some(row => row.stale)).toBe(false);

  const other = await condensed(false);
  const { saved } = await rereadWrite(other.runId, other.state);
  expect(saved?.targets).toEqual([{ resource: CASE_URI, expected: null }]);
});

test('a row without a tool call is never matched by a group cite', () => {
  const row = { evidenceId: 'e'.repeat(64), toolCallId: null };
  expect(citesRow(new Set([evidenceGroupCite('null'), evidenceGroupCite(''), evidenceGroupCite('undefined')]), row)).toBe(false);
  expect(citesRow(new Set([row.evidenceId]), row)).toBe(true);
  expect(citesRow(new Set([evidenceGroupCite('q0')]), { evidenceId: 'x', toolCallId: 'q0' })).toBe(true);
  expect(citesRow(new Set([evidenceGroupCite('q1')]), { evidenceId: 'x', toolCallId: 'q0' })).toBe(false);
});
