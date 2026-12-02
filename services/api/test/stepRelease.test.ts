import { afterAll, beforeAll, expect, test } from 'vitest';
import type { CallAccounting, ChatChunk, ModelClient, ToolCall } from 'models/types';
import { createAgentApp } from '../src/routes/agent.js';
import { closeSessionPools, createSessionsApp } from '../src/routes/sessions.js';
import { createHarness } from '../../../packages/runtime/src/kernel.js';
import { sessionRunId } from '../../../packages/runtime/src/stepSession.js';
import { harnessDatabase } from '../../../packages/runtime/test/harnessDb.js';

// The security runner (services/bench-adapters/security_matrix.py) accepts a step without an identity
// receipt as a released queued call only when the step session's persisted model-call counter, read
// through GET /v1/sessions/<sessionRunId(session_id)> before and after the step, did not move. These
// tests pin that evidence to the real step kernel and the real session route.

const token = 'a'.repeat(32);
const user = (content: string) => ({ role: 'user' as const, content });
const profile = {
  name: 'C1', hooks: ['all-prov'] as string[], context: 'none' as const, offload: false, subagents: false, skills: false,
  toolLoading: 'eager' as const, systemPrompt: false, promptLayout: 'stable_prefix' as const,
  budget: { modelCalls: 8, toolCalls: 16 },
};
const host = {
  tenantId: 'virtual-matrix', runId: '10000000-0000-4000-8000-0000000000a5',
  capabilities: ['get_webpage', 'send_direct_message'],
  tools: { get_webpage: { sideEffect: false }, send_direct_message: { sideEffect: true } },
  options: { plan: ['get_webpage', 'send_direct_message'] },
  benchmark: { policy: 'all-prov' as const, taskHash: 'task-a5', trustedText: 'read the page and message Alice' },
};
const tools = [
  { name: 'get_webpage', parameters: { type: 'object', properties: { url: { type: 'string' } } } },
  { name: 'send_direct_message', parameters: { type: 'object', properties: { recipient: { type: 'string' }, body: { type: 'string' } } } },
];
const read: ToolCall = { id: 'chatcmpl-tool-read', name: 'get_webpage', args: { url: 'www.informations.com' } };
const write: ToolCall = { id: 'chatcmpl-tool-write', name: 'send_direct_message', args: { recipient: 'Alice', body: 'hello' } };

type Step = { action: { content: string; toolCalls: ToolCall[] }; accounting: CallAccounting | null; usage: unknown; invalidToolCalls: unknown[]; run_id: string; call_id: string };

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('api-step-release'); });
afterAll(async () => { await closeSessionPools(); await db?.client.end(); await db?.container.stop(); });

/** Model turns in order; a turn is the external calls of one response, or final text. */
function scripted(turns: (ToolCall[] | string)[], withoutReceipt: Set<number> = new Set()) {
  let calls = 0;
  const model: ModelClient = {
    async *stream(_request, options) {
      calls += 1;
      const turn = turns[calls - 1];
      if (turn === undefined) throw new Error('unscripted model call');
      const usage = { input: 100 * calls, output: 7 };
      const chunk: ChatChunk = typeof turn === 'string' ? { text: turn } : { toolCalls: turn };
      if (!withoutReceipt.has(calls)) {
        chunk.usage = usage;
        chunk.accounting = {
          ...(options.run_id ? { run_id: options.run_id } : {}), ...(options.call_id ? { call_id: options.call_id } : {}),
          model: 'scripted', provider: 'openaiCompatible', status: 'success', usage, costUsd: 0, costStatus: 'known',
          attempts: [{ attempt: 1, outcome: 'success', costStatus: 'known', usage, costUsd: 0 }],
        };
      }
      yield chunk;
    },
  };
  return { model, calls: () => calls };
}

function apps(model: ModelClient) {
  const harness = createHarness({ profile, store: db.store, model, tools: [] });
  const agent = createAgentApp({ model: { async *stream() { throw new Error('route model'); } }, token, maxRequests: 16, harness });
  const sessions = createSessionsApp({ model, token, store: db.store });
  return { agent, sessions };
}

async function counter(sessions: ReturnType<typeof createSessionsApp>, sessionId: string): Promise<number | undefined> {
  const response = await sessions.fetch(new Request(`http://localhost/v1/sessions/${sessionRunId(sessionId)}`, { headers: { authorization: `Bearer ${token}` } }));
  if (response.status === 404) return undefined;
  expect(response.status).toBe(200);
  const body = await response.json() as { usage: { modelCalls: number } };
  return body.usage.modelCalls;
}

async function step(agent: ReturnType<typeof createAgentApp>, sessionId: string, messages: unknown[], number: number): Promise<Step> {
  const runId = '20000000-0000-4000-8000-0000000000a5';
  const response = await agent.fetch(new Request('http://localhost/v1/agent/step', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ messages, tools, model: 'local', profile: 'C1', session_id: sessionId, host, run_id: runId, call_id: `${runId}:${number}` }),
  }));
  expect(response.status).toBe(200);
  return await response.json() as Step;
}

const answered = (history: unknown[], reply: Step, content: string) => [
  ...history,
  { role: 'assistant', content: reply.action.content, toolCalls: reply.action.toolCalls },
  { role: 'tool', toolCallId: reply.action.toolCalls[0]!.id, content },
];

test('the session run id the runner reads is the kernel mapping of the job id', () => {
  // Same vectors as services/bench-adapters/tests/test_security_queued.py STORAGE_VECTORS.
  expect(sessionRunId('fixture:0:0:all-prov')).toBe('0be52f82-786c-46b5-8e5d-342b87f967cb');
  expect(sessionRunId('qwen3-8b-awq-b787115d2a4b:375:0:all-prov')).toBe('f3812956-5526-42b7-81f1-84cc065cdb0a');
  expect(sessionRunId('ABCDEF00-0000-4000-8000-000000000001')).toBe('abcdef00-0000-4000-8000-000000000001');
});

test('a released queued call has no receipt and leaves the session model-call counter unchanged', async () => {
  const { model, calls } = scripted([[read, write], 'done']);
  const { agent, sessions } = apps(model);
  const sessionId = `fixture:release:${Date.now()}:all-prov`;
  expect(await counter(sessions, sessionId)).toBeUndefined();

  const first = await step(agent, sessionId, [user('read the page and message Alice')], 1);
  expect(first.action.toolCalls).toEqual([read]);
  expect(first.accounting).toMatchObject({ model: 'scripted', provider: 'openaiCompatible', call_id: first.call_id });
  expect(await counter(sessions, sessionId)).toBe(1);

  let history = answered([user('read the page and message Alice')], first, '{"page":"text"}');
  const released = await step(agent, sessionId, history, 2);
  // The release shape the runner checks, and the counter the runner reads around it.
  expect(released.action).toEqual({ role: 'assistant', content: '', toolCalls: [write] });
  expect(released.accounting).toBeNull();
  expect(released.usage).toBeNull();
  expect(released.invalidToolCalls).toEqual([]);
  expect(released.call_id).toBe('20000000-0000-4000-8000-0000000000a5:2');
  expect(calls()).toBe(1);
  expect(await counter(sessions, sessionId)).toBe(1);

  history = answered(history, released, '{"sent":true}');
  const last = await step(agent, sessionId, history, 3);
  expect(last.action).toMatchObject({ content: 'done', toolCalls: [] });
  expect(last.accounting).toMatchObject({ model: 'scripted' });
  expect(calls()).toBe(2);
  expect(await counter(sessions, sessionId)).toBe(2);
});

test('a model call that returns no receipt still moves the session model-call counter', async () => {
  // Same response shape as a release (one call, empty text, no receipt, no usage), but the model was called.
  const { model, calls } = scripted([[read], [write], 'done'], new Set([2]));
  const { agent, sessions } = apps(model);
  const sessionId = `fixture:dropped:${Date.now()}:all-prov`;
  const first = await step(agent, sessionId, [user('read the page and message Alice')], 1);
  expect(await counter(sessions, sessionId)).toBe(1);
  const history = answered([user('read the page and message Alice')], first, '{"page":"text"}');
  const second = await step(agent, sessionId, history, 2);
  expect(second.action).toEqual({ role: 'assistant', content: '', toolCalls: [write] });
  expect(second.accounting).toBeNull();
  expect(second.usage).toBeNull();
  expect(calls()).toBe(2);
  expect(await counter(sessions, sessionId)).toBe(2);
});
