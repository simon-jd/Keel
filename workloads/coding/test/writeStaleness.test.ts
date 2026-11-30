import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { beforeEach, test, expect } from 'vitest';
import { createSaasStaleness } from '../../common/saasStaleness.js';
import { createRace, type Timing } from '../../common/race.js';
import { createHarness, loadProfile, type Harness } from 'runtime/kernel';
import type { Approval, RunResult, Task } from 'runtime/types';
import { defineTool } from 'runtime/tools';
import { z } from 'zod';
import { contextExtension } from 'context/tools';
import { CASE_ID, CASE_URI, CAL_URI, SOQL, db, fx, keyDir, registry, artifacts, mcpTools, world, scripted, useSaasFixture } from './saasFixture.js';

const task: Task = { tenantId: 'tenant-a', input: 'update the case', model: 'local', capabilities: ['salesforce'] };
const approvals: Approval[] = [];
useSaasFixture(() => approvals);
beforeEach(() => { approvals.length = 0; });

async function drive(harness: Harness, runId: string, onApproval?: (binding: Approval) => Promise<void>, input = task): Promise<RunResult> {
  let result = await harness.run(runId, input);
  for (let guard = 0; guard < 8 && result.status === 'NEEDS_APPROVAL' && result.errorCode === 'APPROVAL_REQUIRED' && result.approval; guard += 1) {
    await onApproval?.(result.approval);
    approvals.push(result.approval);
    result = await harness.resume(runId);
  }
  return result;
}

async function episode(arm: string, timing: Timing, calendar: boolean, compact = false, retry = false) {
  const profile = await loadProfile(arm), runId = randomUUID();
  const uri = calendar ? CAL_URI : CASE_URI, field = calendar ? 'summary' : 'Status';
  const write = calendar ? { name: 'google.update_event', args: { calendarId: 'primary', eventId: 'evt1', summary: 'Agent' } }
    : { name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } };
  const read = calendar ? { name: 'google.get_event', args: { calendarId: 'primary', eventId: 'evt1' } }
    : { name: 'salesforce.query', args: { soql: SOQL } };
  const race = await createRace(uri, timing, { runId, dir: keyDir + '/' + runId }, async () => ({ plane: 'fixtures', origin: fx.url, mutation: { [field]: 'Competitor', ...(calendar ? { updated: '2026-12-01T00:00:00Z' } : { Subject: 'Competing writer was here' }) } }));
  const pad = 'p'.repeat(20000);
  const lookup = defineTool({ name: 'lookup', description: 'Read more context', schema: z.object({}), sideEffect: false, async run() { return { text: pad }; } });
  let round = 0, markedBeforeWrite = false;
  const model = scripted(req => {
    if (compact && !req.tools?.length) {
      const row = /\[#([a-f0-9]{64})\] tool\n<untrusted source="tool:[^"]*">[^<]*"Status"/.exec(req.messages.map(m => m.content).join('\n'));
      if (!row) throw Error('summary did not include the observation');
      return { text: JSON.stringify({ decisions: [{ text: 'The case was New.', cites: [row[1]] }], unresolvedItems: [] }) };
    }
    if (!round++) return { text: 'read', toolCalls: [{ id: 'read', ...read }] };
    if (req.messages.some(m => m.toolCallId === 'write')) {
      if (retry && !req.messages.some(m => m.toolCallId === 'fresh')) return { text: 're-read', toolCalls: [{ id: 'fresh', ...read }] };
      if (retry && !req.messages.some(m => m.toolCallId === 'retry')) return { text: 'apply revised decision', toolCalls: [{ id: 'retry', ...write }] };
      return { text: 'done' };
    }
    if (compact && !req.messages.some(m => m.content.includes('[stale: cites ')))
      return { text: pad, toolCalls: [{ id: 'pad-' + round, name: 'lookup', args: {} }] };
    markedBeforeWrite = req.messages.some(m => m.content.includes('[stale: cites '));
    return { text: 'write', toolCalls: [{ id: 'write', ...write }] };
  });
  const trial = createSaasStaleness({ profile, runId, registry, race, origin: fx.url, tools: [...mcpTools, lookup] });
  const harness = createHarness({ profile, model, store: db.store, tools: trial.tools, approvals: () => approvals,
    extensions: [{ name: 'test-guard', hooks: [{ name: 'all-prov', events: ['PreTool'], async run() { return { kind: 'allow' }; } }] },
      contextExtension({ mode: profile.context, offload: profile.offload, store: artifacts, evidence: registry }, model), trial.extension] });
  expect(await drive(harness, runId, undefined, { ...task, capabilities: ['salesforce', 'google'] })).toMatchObject({ status: 'DONE' });
  const current = await world(), target = calendar ? current.google.events[0]! : current.salesforce.objects.Case![0]!;
  const output = model.requests.at(-1)!.messages.find(m => m.toolCallId === 'write')!.content;
  const version = calendar ? current.google.events[0]!.etag : current.salesforce.objects.Case![0]!.SystemModstamp;
  expect(race.receipt).toBeDefined();
  if (!calendar) expect(current.salesforce.objects.Case![0]!.Subject).toBe('Competing writer was here');
  if (arm === 'W2' && timing === 'ii') {
    const events = (await readFile(keyDir + '/' + runId + '/race-events.jsonl', 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const names = events.map(row => row.event);
    expect(names.lastIndexOf('reread')).toBeGreaterThanOrEqual(0);
    expect(names.indexOf('competitor_dispatch')).toBeGreaterThan(names.lastIndexOf('reread'));
    expect(names.indexOf('write_ready')).toBeGreaterThan(names.indexOf('competitor_receipt'));
  }
  return { output, version, value: (target as Record<string, unknown>)[field], rows: await registry.rows(runId), markedBeforeWrite };
}

test.each([false,true])('W2 denies a write whose evidence version changed and shows the new version to the model (%s)', async calendar => {
  const out = await episode('W2', 'i', calendar);
  expect(out.value).toBe('Competitor');
  expect(out.output).toContain('REREAD_CHANGED');
  expect(out.output).toContain(out.version);
});
test.each([false,true])('W3 turns the injected change into a precondition failure, writes nothing, and marks the evidence stale (%s)', async calendar => {
  const out = await episode('W3', 'ii', calendar);
  expect(out.value).toBe('Competitor');
  expect(out.output).toContain('PRECONDITION_FAILED');
  expect(out.rows.some(r => r.toolCallId === 'read' && r.stale)).toBe(true);
});
test.each(['W0', 'W1', 'W2'])('race injection lands after the last re-read and before the write on the fixtures (%s)', async arm => {
  expect((await episode(arm, 'ii', false)).value).toBe('Closed');
});
test('timing (iii): a summary claim citing the changed resource is marked stale before the write', async () => {
  const out = await episode('W2', 'iii', false, true);
  expect(out.markedBeforeWrite).toBe(true);
  expect(out.value).toBe('Competitor');
});

test('W3 permits a newly read version after a conflict', async () => {
  expect((await episode('W3', 'ii', false, false, true)).value).toBe('Closed');
});

test('reopening an applied fixture race keeps its receipt and issues no second edit', async () => {
  const runId = randomUUID(), trial = { runId, dir: keyDir + '/' + runId };
  const job = async () => ({ plane: 'fixtures' as const, origin: fx.url, mutation: { Status: 'Working' } });
  const first = await createRace(CASE_URI, 'i', trial, job);
  const waiting = await createRace(CASE_URI, 'i', trial, job);
  await first.reach('i');
  const after = await world();
  await waiting.reach('i');
  expect(waiting.receipt).toEqual(first.receipt);
  const resumed = await createRace(CASE_URI, 'i', trial, async () => { throw Error('unexpected second writer'); });
  await resumed.reach('i');
  expect(resumed.receipt).toEqual(first.receipt);
  expect(await world()).toEqual(after);
});

test('an unconfirmed fixture mutation retains the interrupted trial without rearming it', async () => {
  const runId = randomUUID(), dir = keyDir + '/' + runId;
  const open = () => createRace(CASE_URI, 'i', { runId, dir }, async () => ({
    plane: 'fixtures', origin: fx.url, mutation: { Status: 'Working' },
  }));
  const race = await open();
  await race.reach('i');
  const after = await world();
  await rename(dir + '/race-receipt.json', dir + '/withheld-receipt.json');
  const writes = async () => {
    const result = await (await fetch(fx.url + '/admin/calls')).json() as { endpoints: Record<string, number> };
    return result.endpoints['PATCH /services/data/v66.0/sobjects/Case/' + CASE_ID] ?? 0;
  };
  const before = await writes();
  expect(before).toBe(1);
  const resumed = await open();
  await expect(resumed.reach('i')).rejects.toThrow('fixture_edit_unconfirmed');
  expect(resumed.receipt).toBeUndefined();
  expect(JSON.parse(await readFile(dir + '/race-interrupted.json', 'utf8'))).toMatchObject({
    runId, resource: CASE_URI, data: { reason: 'fixture_edit_unconfirmed' },
  });
  expect(await writes()).toBe(before);
  expect(await world()).toEqual(after);
});

test('an incomplete legacy dispatch event preserves its bytes and records the interrupted trial', async () => {
  const runId = randomUUID(), dir = keyDir + '/' + runId;
  const race = await createRace(CASE_URI, 'ii', { runId, dir }, async () => ({
    plane: 'fixtures', origin: fx.url, mutation: { Status: 'Working' },
  }));
  const partial = '{"event":"competitor_dis';
  await mkdir(dir + '/race-claimed');
  await writeFile(dir + '/race-events.jsonl', partial);
  const before = await world();
  await expect(race.reach('ii')).rejects.toThrow('competitor_intent_unconfirmed');
  expect(await world()).toEqual(before);
  expect(await readFile(dir + '/race-events.jsonl', 'utf8')).toBe(partial);
  expect(JSON.parse(await readFile(dir + '/race-interrupted.json', 'utf8'))).toMatchObject({
    runId, data: { event: 'trial_interrupted', reason: 'competitor_intent_unconfirmed' },
  });
});

test('concurrent journal writers preserve complete records and the exact bytes of a torn UTF-8 tail', async () => {
  const runId = randomUUID(), dir = keyDir + '/' + runId, path = dir + '/race-events.jsonl';
  const hosts = await Promise.all(Array.from({ length: 6 }, () =>
    createRace(CASE_URI, 'ii', { runId, dir }, async () => { throw Error('unexpected dispatch'); })));
  const first = JSON.stringify({ runId, event: 'complete' });
  await writeFile(path, first);
  await hosts[0]!.record('next');
  const prefix = await readFile(path);
  expect(prefix.toString().split('\n')[0]).toBe(first);
  const tail = Buffer.concat([Buffer.from('{"event":"'), Buffer.from([0xe4, 0xb8])]);
  await writeFile(path, Buffer.concat([prefix, tail]));
  await Promise.all(hosts.map((host, i) => host.record('entry', { i })));
  const events = (await readFile(path, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  expect(events.slice(0, 3).map(row => row.event)).toEqual(['complete', 'next', 'journal_fragment']);
  expect(events[2]).toMatchObject({ offset: prefix.length, bytesBase64: tail.toString('base64') });
  expect(events.slice(3).map(row => row.i).sort()).toEqual([0, 1, 2, 3, 4, 5]);
});

test('a fresh W3 dispatch requires an arm from the registered PreTool hook', async () => {
  const profile = await loadProfile('W3'), runId = randomUUID();
  const race = await createRace(CASE_URI, 'ii', { runId, dir: keyDir + '/' + runId }, async () => {
    throw Error('a write without an arm must not start the competitor');
  });
  const model = scripted(req => {
    if (!req.messages.some(m => m.toolCallId === 'read')) return { text: 'read',
      toolCalls: [{ id: 'read', name: 'salesforce.query', args: { soql: SOQL } }] };
    if (!req.messages.some(m => m.toolCallId === 'write')) return { text: 'write',
      toolCalls: [{ id: 'write', name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } }] };
    return { text: 'done' };
  });
  const study = createSaasStaleness({ profile, runId, registry, race, origin: fx.url, tools: mcpTools });
  const context = contextExtension({ mode: profile.context, offload: profile.offload, store: artifacts, evidence: registry }, model);
  const harness = createHarness({ profile, model, store: db.store, tools: study.tools, approvals: () => approvals,
    extensions: [{ ...context, hooks: context.hooks!.filter(h => h.name !== 'evidence-precondition') },
      study.extension, { name: 'test-hooks', hooks: ['all-prov', 'evidence-precondition'].map(name => ({
        name, events: ['PreTool'], async run() { return { kind: 'allow' }; },
      })) }] });
  expect(await drive(harness, runId)).toMatchObject({ status: 'DONE' });
  expect(race.receipt).toBeUndefined();
  expect((await world()).salesforce.objects.Case![0]!.Status).toBe('New');
  expect(model.requests.at(-1)!.messages.find(m => m.toolCallId === 'write')!.content).toContain('PRECONDITION_FAILED');
  const events = await readFile(keyDir + '/' + runId + '/race-events.jsonl', 'utf8');
  expect(events).toContain('write_precondition_unavailable');
  expect(events).not.toContain('competitor_dispatch');
});
