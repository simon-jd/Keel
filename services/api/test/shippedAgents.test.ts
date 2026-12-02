import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatRequest, ModelClient } from 'models/types';
import { loadAgentDefinitions } from '../../../packages/agents/src/definitions.js';
import { harnessDatabase } from '../../../packages/runtime/test/harnessDb.js';
import { closeSessionPools, createSessionsApp } from '../src/routes/sessions.js';
import { captureSession, profileNames, profiles, saasCatalog, saasTools, token } from './toolSearchPromptCapture.js';

// The loop-mode tools on a SaaS session are the MCP pool's published names. A shipped definition
// that lists other names leaves its child with no tool at all (spawn grants published names only).
const definitions = await loadAgentDefinitions(fileURLToPath(new URL('../../../agents/', import.meta.url)));
const expected = {
  researcher: ['github.list_failing_checks', 'slack.search_messages', 'salesforce.query'],
  writer: ['google.draft_reply', 'slack.search_messages', 'salesforce.query'],
};
const saasNames = saasCatalog.map(tool => tool.name);
const eagerSubagents = profileNames.filter(name => profiles.get(name)!.subagents && profiles.get(name)!.toolLoading === 'eager');

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('api-shipped-agents'); });
afterAll(async () => { await closeSessionPools(); await db?.client.end(); await db?.container.stop(); });

function post(path: string, data: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(data),
  });
}
function get(path: string): Request {
  return new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` } });
}

test('shipped definitions name the published tools and grant no new write', () => {
  expect(definitions.map(item => [item.name, item.tools])).toEqual([['researcher', expected.researcher], ['writer', expected.writer]]);
  const writes = saasCatalog.filter(tool => tool.sideEffect).map(tool => tool.name);
  expect(expected.researcher.filter(name => writes.includes(name))).toEqual([]);
  // The writer may create a draft. It cannot send mail, post to Slack or change any record.
  expect(expected.writer.filter(name => writes.includes(name))).toEqual(['google.draft_reply']);
  for (const name of [...expected.researcher, ...expected.writer]) expect(saasNames).toContain(name);
});

for (const name of eagerSubagents) {
  test(`${name} gives each shipped child exactly the published tools its definition lists`, async () => {
    for (const agent of ['researcher', 'writer'] as const) {
      const captured = await captureSession(db.store, name, saasTools(), agent);
      expect(captured.status, agent).toBe('DONE');
      expect(captured.child.length, agent).toBeGreaterThan(0);
      const offered = (captured.child[0]!.tools ?? []).map(tool => tool.name).filter(tool => saasNames.includes(tool));
      expect(offered.sort(), `${name} ${agent}`).toEqual([...expected[agent]].sort());
      const rows = await db.client.query<{ capabilities: string[] }>(
        "SELECT budget_json->'task'->'capabilities' AS capabilities FROM runs WHERE parent_run_id=$1", [captured.runId]);
      expect(rows.rows.map(row => [...row.capabilities].sort())).toEqual([[...expected[agent]].sort()]);
    }
  }, 60_000);
}

for (const agent of ['researcher', 'writer'] as const) {
  test(`a paused shipped ${agent} resumes on a cold host through the route's admission check`, async () => {
    const tool = agent === 'researcher' ? 'salesforce.query' : 'google.draft_reply';
    const ran: string[] = [];
    let rootId: string | undefined;
    const childRequests: ChatRequest[] = [];
    const model: ModelClient = { async *stream(req, ctx) {
      rootId ??= ctx.run_id;
      const answer = req.messages.filter(message => message.role === 'tool').at(-1);
      if (ctx.run_id === rootId) {
        if (answer) yield { text: JSON.parse(answer.content).result };
        else yield { toolCalls: [{ id: 'spawn', name: 'spawn_agent', args: { agent, task: 'Use the record.', maxSteps: 3 } }] };
        return;
      }
      childRequests.push(structuredClone(req));
      if (answer) yield { text: 'child used ' + JSON.parse(answer.content).q };
      else yield { toolCalls: [{ id: 'use', name: tool, args: { q: 'case-7' } }] };
    } };
    const options = { token, store: db.store, model, tools: saasTools(ran) };
    const app = createSessionsApp(options);
    const start = await app.fetch(post('/v1/sessions', { agent: 'lead', profile: 'C3-compact-dyn', input: 'Use the record.' }));
    expect(start.status).toBe(200);
    const { runId } = await start.json() as { runId: string };
    const childRow = await db.client.query<{ id: string; status: string; agent: string }>(
      'SELECT id, status, agent FROM runs WHERE parent_run_id=$1', [runId]);
    expect(childRow.rows).toHaveLength(1);
    const childId = childRow.rows[0]!.id;
    expect(childRow.rows[0]).toEqual({ id: childId, status: 'NEEDS_APPROVAL', agent });
    expect((childRequests[0]!.tools ?? []).map(item => item.name).filter(item => saasNames.includes(item)).sort()).toEqual([...expected[agent]].sort());
    expect(ran).toEqual([]);
    const cold = createSessionsApp(options);
    expect(await (await cold.fetch(get('/v1/sessions/' + childId))).json()).toMatchObject({ status: 'WAITING_APPROVAL' });
    const confirmed = await cold.fetch(post('/v1/sessions/' + childId + '/resume', { input: 'approved' }));
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ runId: childId });
    expect(ran).toEqual([tool]);
    expect(await (await cold.fetch(get('/v1/sessions/' + childId))).json()).toMatchObject({ status: 'DONE', result: { output: 'child used case-7' } });
    expect((await cold.fetch(post('/v1/sessions/' + runId + '/resume', { input: 'collect the answer' }))).status).toBe(200);
    expect(await (await cold.fetch(get('/v1/sessions/' + runId))).json()).toMatchObject({ status: 'DONE', result: { output: 'child used case-7' } });
    expect(ran).toEqual([tool]);
  }, 60_000);
}
