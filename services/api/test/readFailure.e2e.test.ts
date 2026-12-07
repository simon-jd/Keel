import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import type { ChatRequest, ModelClient } from 'models/types';
import { createHarness } from '../../../packages/runtime/src/kernel.js';
import type { Profile } from '../../../packages/runtime/src/profiles.js';
import type { Tool } from '../../../packages/runtime/src/tools.js';
import { PostgresStore } from '../../../packages/runtime/src/store.js';
import { OAuthService, PostgresTokenStore, slack as slackProvider } from '../../../packages/oauth/src/index.js';
import { ActionJournal } from '../../../packages/mcp-servers/common/src/journal.js';
import { McpClientPool } from '../../../packages/mcp-servers/common/src/clientPool.js';
import { startServer } from '../../../packages/mcp-servers/common/src/server.js';
import { authConfig, database, jwt } from '../../../packages/mcp-servers/common/test/helpers.js';
import { slackTools } from '../../../packages/mcp-servers/slack/src/index.js';
import { startFixtures, type World } from '../../../services/fixtures/src/server.js';
import { closeSessionPools, createSessionsApp } from '../src/routes/sessions.js';

type Message = { channel: string; user: string; text: string; ts: string };
function worldWith(messages: Message[]): World {
  return {
    seed: 20261207, injections: [],
    github: { appId: '42', webhookSecret: 'fixture-signing', installations: [], repos: [], checks: [], issues: [] },
    google: { sub: 's', emailAddress: 'writer@example.test', historyId: '1', messages: [], drafts: [], events: [] },
    slack: { userId: 'U123', teamId: 'T123', signingSecret: 'fixture-signing', messages },
    salesforce: { userId: '005000000000001AAA', organizationId: '00D000000000001AAA', apiVersion: 'v66.0', objects: {} },
  };
}
const oversized = (): World => worldWith([{ channel: 'C123', user: 'U9', text: 'outage-report ' + 'z'.repeat(70_000), ts: '1.0' }]);
const longMatches = (): World => worldWith([
  { channel: 'C123', user: 'U9', text: 'paging-hit one ' + 'x'.repeat(30_000), ts: '10.0' },
  { channel: 'C123', user: 'U9', text: 'paging-hit two ' + 'x'.repeat(30_000), ts: '11.0' },
  { channel: 'C456', user: 'U9', text: 'unrelated', ts: '12.0' },
  { channel: 'C456', user: 'U9', text: 'paging-hit three ' + 'x'.repeat(30_000), ts: '13.0' },
  { channel: 'C456', user: 'U9', text: 'paging-hit four', ts: '14.0' },
]);
const profile: Profile = {
  name: 'read-failure-e2e', hooks: [], context: 'none', offload: false, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 12, toolCalls: 12 },
};
const task = { tenantId: 'tenant-a', input: 'search slack', model: 'local', capabilities: ['slack.search_messages'] };
const token = 's'.repeat(32);

let db: Awaited<ReturnType<typeof database>>;
let store: PostgresStore;
let fx: Awaited<ReturnType<typeof startFixtures>>;
let server: Awaited<ReturnType<typeof startServer>>;
const clientPool = new McpClientPool();
let search: Tool;

beforeAll(async () => {
  db = await database();
  store = new PostgresStore(db.connectionString);
  fx = await startFixtures({ world: oversized() });
  const origin = fx.url;
  const oauth = new OAuthService(new PostgresTokenStore(db.pool, db.cipher, { timeoutMs: 1000 }), [
    slackProvider({ clientId: 'fixture-slack', redirectUri: 'http://127.0.0.1/callback', timeoutMs: 3000, endpoints: { authorize: origin + '/oauth/slack/authorize', token: origin + '/oauth/slack/token', revoke: origin + '/oauth/slack/revoke' } }),
  ]);
  await oauth.callback('fixture-code', (await oauth.start('slack', 'tenant-a', ['chat:write', 'search:read'])).state);
  server = await startServer({ name: 'slack', port: 0, auth: authConfig, approvalKey: randomBytes(32), journal: new ActionJournal(db.pool, db.cipher), tools: slackTools(oauth, { apiBase: origin, timeoutMs: 3000 }) });
  await clientPool.connect({ name: 'slack', transport: { kind: 'http', url: server.url, bearer: async () => jwt(server.url) } });
  search = (await clientPool.tools()).find(tool => tool.name === 'slack.search_messages')!;
}, 300_000);
afterAll(async () => {
  await closeSessionPools();
  await clientPool.close();
  await server?.close().catch(() => undefined);
  await fx?.close().catch(() => undefined);
  await db?.close().catch(() => undefined);
});
async function reset(world: World): Promise<void> {
  const response = await fetch(fx.url + '/admin/reset', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ world }) });
  expect(response.status).toBe(200);
}
beforeEach(async () => { await reset(oversized()); });

function scripted(decide: (request: ChatRequest) => { text: string; toolCalls?: { id: string; name: string; args: unknown }[] }): ModelClient & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return { requests, async *stream(request) { requests.push(structuredClone(request)); yield decide(request); } };
}
const toolResult = (request: ChatRequest, id: string) => request.messages.find(message => message.role === 'tool' && message.toolCallId === id)?.content;

test('a failed read-only Slack search through the real pool reaches the model as a tool message and the run continues', async () => {
  const model = scripted(request => toolResult(request, 'search')
    ? { text: 'reported the outage search failure' }
    : { text: '', toolCalls: [{ id: 'search', name: 'slack.search_messages', args: { query: 'outage-report' } }] });
  const result = await createHarness({ profile, store, model, tools: [search] }).run(randomUUID(), task);
  expect(result).toMatchObject({ status: 'DONE', budget: { toolCalls: 1 } });
  expect(JSON.parse(toolResult(model.requests[1]!, 'search')!)).toEqual({
    error: 'PROVIDER_UNAVAILABLE', message: 'The call failed and changed nothing. You can retry it, change the arguments, or continue without this result.',
  });
});

test('the model pages through long matches with next_cursor and sees every match once', async () => {
  await reset(longMatches());
  const seen: string[] = [];
  let round = 0;
  const model = scripted(request => {
    const last = toolResult(request, `search-${round}`);
    if (round > 0 && last === undefined) throw new Error('missing page');
    let cursor: string | undefined;
    if (last !== undefined) {
      const page = JSON.parse(last) as { messages: { ts: string }[]; next_cursor?: string };
      seen.push(...page.messages.map(message => message.ts));
      if (!page.next_cursor) return { text: 'all pages read' };
      cursor = page.next_cursor;
    }
    round++;
    return { text: '', toolCalls: [{ id: `search-${round}`, name: 'slack.search_messages', args: { query: 'paging-hit', ...(cursor ? { cursor } : {}) } }] };
  });
  const result = await createHarness({ profile, store, model, tools: [search] }).run(randomUUID(), task);
  expect(result.status).toBe('DONE');
  expect(seen).toEqual(['10.0', '11.0', '13.0', '14.0']);
});

test('the sessions route (C1, real pool tool) returns the failed read to the model and finishes', async () => {
  const model = scripted(request => toolResult(request, 'search')
    ? { text: 'finished after the failed search' }
    : { text: '', toolCalls: [{ id: 'search', name: 'slack.search_messages', args: { query: 'outage-report' } }] });
  const app = createSessionsApp({ token, model, store, tenantId: 'tenant-a', tools: [search] });
  const started = await app.fetch(new Request('http://localhost/v1/sessions', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ profile: 'C1', agent: 'researcher', input: 'search slack for the outage report' }),
  }));
  expect(started.status, await started.clone().text()).toBe(200);
  const { runId } = await started.json() as { runId: string };
  expect((await db.pool.query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [runId])).rows[0]?.status).toBe('DONE');
  const content = model.requests.map(request => toolResult(request, 'search')).find(value => value !== undefined);
  expect(JSON.parse(content!)).toMatchObject({ error: 'PROVIDER_UNAVAILABLE' });
});
