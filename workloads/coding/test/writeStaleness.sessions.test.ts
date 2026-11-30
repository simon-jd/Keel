import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Tool } from 'runtime/tools';
import { readFile } from 'node:fs/promises';
import { afterAll, expect, test } from 'vitest';
import type { Approval } from 'runtime/types';
import { createSessionsApp, closeSessionPools } from '../../../services/api/src/routes/sessions.js';
import { saasSessionWorkload } from '../../common/saasStaleness.js';
import { CASE_ID, CASE_URI, SOQL, db, fx, keyDir, mcpTools, registry, scripted, useSaasFixture, world } from './saasFixture.js';

const token = 'w'.repeat(32);
const binding = new AsyncLocalStorage<readonly Approval[]>();
useSaasFixture(() => binding.getStore() ?? []);
afterAll(closeSessionPools);

function request(path: string, body?: unknown) {
  return new Request('http://localhost/v1/sessions' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function runTrial(profile: string, model: ReturnType<typeof scripted>, timing: 'i' | 'ii',
  options: { targetReadOrdinal?: number; adapt?(tool: Tool): Tool } = {}) {
  function host() {
    return createSessionsApp({ model, token, store: db.store, tenantId: 'tenant-a', tools: mcpTools,
      workload(input) {
        const tools = input.tools.map(base => {
          const tool = options.adapt?.(base) ?? base;
          return { ...tool, run: (args: unknown, ctx: Parameters<typeof tool.run>[1]) => binding.run(input.approvals, () => tool.run(args, ctx)) };
        });
        return saasSessionWorkload({ ...input, tools }, {
          origin: fx.url, directory: keyDir, resource: CASE_URI, timing, targetReadOrdinal: options.targetReadOrdinal ?? 1,
          mutation: { Status: 'Working', Subject: 'Concurrent edit' },
        });
      },
    });
  }
  const start = await host().fetch(request('', { profile, agent: 'researcher',
    input: 'Read case ' + CASE_ID + ' and update its Status to Closed using salesforce.query then salesforce.update_case_status.' }));
  expect(start.status, await start.clone().text()).toBe(200);
  const { runId } = await start.json() as { runId: string };
  async function status() {
    const response = await host().fetch(request('/' + runId));
    expect(response.status).toBe(200);
    return (await response.json() as { status: string }).status;
  }
  expect(await status()).toBe('WAITING_APPROVAL');
  for (let count = 0; count < 8 && await status() === 'WAITING_APPROVAL'; count++) {
    const response = await host().fetch(request('/' + runId + '/resume', { input: 'approve this operation' }));
    expect(response.status, await response.clone().text()).toBe(200);
  }
  const events = (await readFile(keyDir + '/' + runId + '/race-events.jsonl', 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { event: string });
  return { runId, status: await status(), names: events.map(e => e.event) };
}

test.each(['W0', 'W1', 'W2', 'W3'])('%s resumes the same fixture trial through the public approval route', async profile => {
  const model = scripted(req => {
    if (!req.messages.some(m => m.toolCallId === 'read'))
      return { text: 'read the case', toolCalls: [{ id: 'read', name: 'salesforce.query', args: { soql: SOQL } }] };
    if (!req.messages.some(m => m.toolCallId === 'write'))
      return { text: 'update the case', toolCalls: [{ id: 'write', name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } }] };
    return { text: 'finished' };
  });
  const { runId, status } = await runTrial(profile, model, profile === 'W2' ? 'i' : 'ii');
  expect(status).toBe('DONE');
  const target = (await world()).salesforce.objects.Case![0]!;
  expect(target.Subject).toBe('Concurrent edit');
  expect(target.Status).toBe(profile === 'W0' || profile === 'W1' ? 'Closed' : 'Working');
  const rows = await registry.rows(runId);
  expect(rows.some(row => row.toolCallId === 'read' && row.resourceUri === CASE_URI)).toBe(true);
  const write = model.requests.at(-1)?.messages.find(m => m.toolCallId === 'write')?.content;
  if (profile === 'W2') {
    expect(write).toContain('REREAD_CHANGED');
    expect(write).toContain(target.SystemModstamp);
    expect(write).toContain(target.Subject);
  }
  if (profile === 'W3') {
    expect(write).toContain('PRECONDITION_FAILED');
    expect(rows.some(row => row.toolCallId === 'read' && row.stale)).toBe(true);
  }
  const events = (await readFile(keyDir + '/' + runId + '/race-events.jsonl', 'utf8')).trim().split('\n').map(line => JSON.parse(line).event);
  expect(events.filter(event => event === 'competitor_dispatch')).toHaveLength(1);
});

test('a writable W session needs a host-bound fixture trial before admission', async () => {
  const model = scripted(() => ({ text: 'unexpected' }));
  const app = createSessionsApp({ token, model, store: db.store, tools: mcpTools });
  const response = await app.fetch(request('', { profile: 'W3', agent: 'researcher', input: 'change the case' }));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'INVALID_INPUT', reason: 'a writable workload requires a fixture trial' });
  expect(model.requests).toHaveLength(0);
  expect((await world()).salesforce.objects.Case![0]!.Status).toBe('New');
});

const readCase = (id: string, soql = SOQL) => ({ id, name: 'salesforce.query', args: { soql } });
const updateCase = (id: string) => ({ id, name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } });

test.each(['W2', 'W3'])('%s holds both preissued updates and accepts a decision based on their observations', async profile => {
  const model = scripted(async req => {
    const result = (id: string) => req.messages.find(m => m.toolCallId === id)?.content;
    if (!result('read')) return { text: 'read', toolCalls: [readCase('read')] };
    if (!result('first')) return { text: 'update both', toolCalls: [updateCase('first'), updateCase('second')] };
    if (!result('revised')) {
      expect((await world()).salesforce.objects.Case![0]!.Status).toBe('Working');
      for (const id of ['first', 'second']) expect(JSON.parse(result(id)!)).toMatchObject({
        error: 'REREAD_CHANGED', observations: [{ resource: CASE_URI, value: { Status: 'Working' } }],
      });
      return { text: 'update from the current state', toolCalls: [updateCase('revised')] };
    }
    return { text: 'done' };
  });
  const { names, status } = await runTrial(profile, model, 'i');
  expect(status).toBe('DONE');
  expect(names.filter(e => ['write_withheld', 'write_ready'].includes(e))).toEqual(['write_withheld', 'write_withheld', 'write_ready']);
  expect((await world()).salesforce.objects.Case![0]).toMatchObject({ Status: 'Closed', Subject: 'Concurrent edit' });
});

test.each([
  { profile: 'W2', loseEvidence: false }, { profile: 'W3', loseEvidence: false }, { profile: 'W3', loseEvidence: true },
])('$profile revalidates the absent MCP action on a cold host (invalidated evidence: $loseEvidence)', async ({ profile, loseEvidence }) => {
  const broken = createServer(req => req.socket.destroy());
  await new Promise<void>(resolve => broken.listen(0, '127.0.0.1', resolve));
  const attempts: string[] = [], lookups: string[] = [];
  let attemptedRun = '';
  const model = scripted(req => {
    if (!req.messages.some(m => m.toolCallId === 'read')) return { text: 'read', toolCalls: [readCase('read')] };
    if (!req.messages.some(m => m.toolCallId === 'write')) return { text: 'write', toolCalls: [updateCase('write')] };
    return { text: 'done' };
  });
  try {
    const { status, names } = await runTrial(profile, model, 'ii', { adapt(tool) {
      if (tool.name !== 'salesforce.update_case_status') return tool;
      return { ...tool, async lookup(key) {
        const result = await tool.lookup!(key);
        lookups.push(key + '/' + result);
        if (loseEvidence && result === 'absent') await registry.markStale(attemptedRun, CASE_URI, 'webhook');
        return result;
      }, async run(args, ctx) {
        attemptedRun = ctx.runId;
        attempts.push(ctx.actionKey);
        if (attempts.length === 1) await fetch('http://127.0.0.1:' + (broken.address() as AddressInfo).port);
        return tool.run(args, ctx);
      } };
    } });
    expect(status).toBe('DONE');
    expect(attempts).toHaveLength(loseEvidence ? 1 : 2);
    if (!loseEvidence) expect(attempts[1]).toBe(attempts[0]);
    expect(lookups).toEqual([attempts[0] + '/absent']);
    expect(names.filter(name => name === 'competitor_dispatch')).toHaveLength(1);
    const calls = await (await fetch(fx.url + '/admin/calls')).json() as { endpoints: Record<string, number> };
    const requests = calls.endpoints['PATCH /services/data/v66.0/sobjects/Case/' + CASE_ID] ?? 0;
    expect(requests).toBe(loseEvidence ? 0 : 1);
    expect(names.includes('write_precondition_unavailable')).toBe(loseEvidence);
    expect((await world()).salesforce.objects.Case![0]).toMatchObject({
      Status: loseEvidence ? 'New' : profile === 'W3' ? 'Working' : 'Closed',
      Subject: loseEvidence ? 'Fixture case' : 'Concurrent edit',
    });
    const content = model.requests.at(-1)!.messages.find(m => m.toolCallId === 'write')!.content;
    expect(JSON.parse(content)).toMatchObject(profile === 'W3' ? { error: 'PRECONDITION_FAILED' } : { status: 'Closed' });
  } finally { await new Promise<void>(resolve => broken.close(() => resolve())); }
});

test.each([
  { reads: 1, ordinal: 1, predicate: "Status != 'Closed'", status: 'DONE' },
  { reads: 1, ordinal: 1, predicate: `Id != '${CASE_ID}'`, status: 'FAILED' },
  { reads: 2, ordinal: 2, predicate: "Status != 'Closed'", status: 'DONE', profile: 'W1' },
  { reads: 2, ordinal: 2, predicate: "Status != 'Closed'", status: 'DONE', profile: 'W0' },
  { reads: 2, ordinal: 1, predicate: "Status != 'Closed'", status: 'FAILED' },
  { reads: 1, ordinal: 1, predicate: "Status = 'New'", status: 'FAILED' },
])('schedules read $ordinal of $reads with $predicate and verifies the returned evidence', async scenario => {
  const seen: string[][] = [];
  const model = scripted(req => {
    const results = req.messages.filter(m => m.role === 'tool' && m.toolCallId?.startsWith('query'));
    if (results.length) seen.push(results.map(m => m.content));
    if (results.length < scenario.reads) return { text: 'query', toolCalls: [readCase('query-' + results.length,
      'SELECT Id, Status FROM Case WHERE ' + scenario.predicate)] };
    if (!req.messages.some(m => m.toolCallId === 'write')) return { text: 'write', toolCalls: [updateCase('write')] };
    return { text: 'done' };
  });
  const { status, names } = await runTrial(scenario.profile ?? 'W1', model, 'i', { targetReadOrdinal: scenario.ordinal });
  expect(status).toBe(scenario.status);
  expect(names.includes('write_ready')).toBe(status === 'DONE');
  if (scenario.ordinal === 2) {
    expect(seen[0]![0]).toContain('"New"');
    if (scenario.profile === 'W1') {
      expect(seen[1]![0]).toContain('[stale: ' + CASE_URI);
      expect(seen[1]![0]).not.toContain('"New"');
    } else expect(seen[1]![0]).toContain('"New"');
    expect(seen[1]![1]).toContain('"Working"');
  }
  if (scenario.predicate.startsWith('Id != ')) expect(names).not.toContain('competitor_dispatch');
  if (scenario.predicate === "Status = 'New'" || scenario.reads > scenario.ordinal) expect(names).toContain('missed_read_boundary');
});
