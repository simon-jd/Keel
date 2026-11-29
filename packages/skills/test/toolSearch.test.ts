import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import type { ChatRequest, ModelClient } from '../../models/src/types.js';
import { createHarness, type HarnessExtension } from 'runtime/kernel';
import type { Profile } from 'runtime/profiles';
import { PostgresStore, type RunSession } from 'runtime/store';
import { defineTool, type Tool } from 'runtime/tools';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { searchTools, toolSearchExtension, type SearchableTool } from '../src/toolSearch.js';

const activated = ['alpha-1', 'alpha-2', 'alpha-3', 'alpha-4', 'alpha-5'];
const dormant = ['alpha-6', 'alpha-7', 'beta-1'];
const task = { tenantId: 'tenant-a', input: 'find the zephyr tool', model: 'local', capabilities: [] as string[] };

const profile: Profile = {
  name: 'on-demand', hooks: [], context: 'none', offload: false, subagents: false, skills: false,
  toolLoading: 'on_demand', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 16 },
};

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('skills-tool-search'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function externalTools(): { tools: Tool[]; cards: SearchableTool[]; ran: string[] } {
  const ran: string[] = [];
  const tools = [...activated, ...dormant].map(name => defineTool({
    name,
    description: name.startsWith('beta') ? 'quartz ledger' : 'zephyr lookup',
    schema: z.object({ q: z.string() }).strict(),
    sideEffect: false,
    async run() { ran.push(name); return { ok: true }; },
  }));
  const cards = tools.map(tool => ({ name: tool.definition.name, description: tool.definition.description, parameters: tool.definition.parameters }));
  return { tools, cards, ran };
}

function names(request: ChatRequest): string[] {
  return (request.tools ?? []).map(tool => tool.name);
}

class CrashAfterSearch extends PostgresStore {
  armed = true;
  override async withRun<T>(runId: string, work: (session: RunSession) => Promise<T>): Promise<T | undefined> {
    if (!this.armed) return super.withRun(runId, work);
    return super.withRun(runId, async session => {
      const save = session.save;
      let modelSaves = 0;
      session.save = function (this: RunSession, ...args: Parameters<RunSession['save']>) {
        const step = args[2];
        if (step?.kind === 'model' && step.status === 'PENDING') {
          modelSaves += 1;
          if (modelSaves >= 2) throw new Error('CRASH_AFTER_SEARCH');
        }
        return save.apply(this, args);
      };
      try { return await work(session); }
      finally { this.armed = false; }
    });
  }
}

test('on_demand session starts with internal tools only', async () => {
  const { tools, cards, ran } = externalTools();
  const requests: ChatRequest[] = [];
  const model: ModelClient = { async *stream(request) { requests.push(structuredClone(request)); yield { text: 'done' }; } };
  const id = randomUUID();
  const result = await createHarness({
    profile, store: db.store, model, tools, extensions: [toolSearchExtension(cards)],
  }).run(id, task);
  expect(result.status).toBe('DONE');
  expect(names(requests[0]!)).toEqual(['search_tools']);
  expect(ran).toEqual([]);
});

test('search activates the top 5 tools and the set survives resume', async () => {
  const { tools, cards } = externalTools();
  const store = new CrashAfterSearch(db.store.connectionString);
  const requests: ChatRequest[] = [];
  const model: ModelClient = {
    async *stream(request) {
      requests.push(structuredClone(request));
      yield { toolCalls: [{ id: 'search-1', name: 'search_tools', args: { query: 'zephyr' } }] };
    },
  };
  const id = randomUUID();
  const crashed = await createHarness({
    profile, store, model, tools, extensions: [toolSearchExtension(cards)],
  }).run(id, task);
  expect(crashed).toMatchObject({ status: 'FAILED', errorCode: 'STORE_ERROR' });
  expect(names(requests[0]!)).toEqual(['search_tools']);
  const stored = await db.checkpointOf(id) as { messages?: { role: string; content: string }[] } | undefined;
  const body = stored?.messages?.find(message => message.role === 'tool')?.content ?? '';
  const parsed = JSON.parse(body) as { tools: { name: string; description: string; parameters: Record<string, unknown> }[] };
  expect(parsed.tools.map(tool => tool.name)).toEqual(activated);
  expect(parsed.tools.map(tool => tool.description)).toEqual(activated.map(() => 'zephyr lookup'));
  expect(parsed.tools.map(tool => tool.parameters)).toEqual(activated.map(name => cards.find(card => card.name === name)!.parameters));
  const resumedRequests: ChatRequest[] = [];
  const resumeModel: ModelClient = { async *stream(request) { resumedRequests.push(structuredClone(request)); yield { text: 'done' }; } };
  const resumed = await createHarness({
    profile, store, model: resumeModel, tools, extensions: [toolSearchExtension(cards)],
  }).resume(id);
  expect(resumed.status).toBe('DONE');
  expect(names(resumedRequests[0]!)).toEqual([...activated, 'search_tools']);
  const checkpoint = await db.checkpointOf(id) as { session?: { activeTools?: string[] } };
  expect(checkpoint.session?.activeTools).toEqual(activated);
});

test('step mode returns the real tool call upstream after an internal search', async () => {
  const { tools, cards, ran } = externalTools();
  const requests: ChatRequest[] = [];
  let turn = 0;
  const model: ModelClient = {
    async *stream(request) {
      requests.push(structuredClone(request));
      turn += 1;
      if (turn === 1) yield { toolCalls: [{ id: 'search-1', name: 'search_tools', args: { query: 'zephyr' } }] };
      else yield { text: 'use alpha-1', toolCalls: [{ id: 'use-1', name: 'alpha-1', args: { q: 'alpha-1' } }] };
    },
  };
  const id = randomUUID();
  const wire = cards.map(card => ({ name: card.name, description: card.description, parameters: card.parameters }));
  const response = await createHarness({
    profile, store: db.store, model, tools, extensions: [toolSearchExtension(cards)],
  }).step(id, { model: 'local', messages: [{ role: 'user', content: 'find the zephyr tool' }], tools: wire });
  expect(names(requests[0]!)).toEqual(['search_tools']);
  expect(names(requests[1]!)).toEqual([...activated, 'search_tools']);
  expect(response.action).toEqual({
    role: 'assistant', content: 'use alpha-1', toolCalls: [{ id: 'use-1', name: 'alpha-1', args: { q: 'alpha-1' } }],
  });
  expect(ran).toEqual([]);
});

test('search ranks a later description match ahead of earlier unrelated tools', async () => {
  const early = ['alpha-1', 'alpha-2', 'alpha-3', 'alpha-4', 'alpha-5', 'alpha-6'];
  const specs = [
    ...early.map(name => ({ name, description: 'quartz ledger' })),
    { name: 'cumulus', description: 'zephyr beacon' },
    { name: 'nimbus', description: 'zephyr zephyr zephyr beacon' },
  ];
  const tools = specs.map(spec => defineTool({
    name: spec.name, description: spec.description, schema: z.object({ q: z.string() }).strict(), sideEffect: false, async run() { return { ok: true }; },
  }));
  const cards = tools.map(tool => ({ name: tool.definition.name, description: tool.definition.description, parameters: tool.definition.parameters }));
  const ranked = searchTools(cards, 'zephyr');
  expect(ranked.map(tool => tool.name)).toEqual(['nimbus', 'cumulus']);
  expect(ranked[0]).toEqual(cards.find(card => card.name === 'nimbus'));
  for (const name of early) expect(ranked.map(tool => tool.name)).not.toContain(name);
  const requests: ChatRequest[] = [];
  const model: ModelClient = {
    async *stream(request) {
      requests.push(structuredClone(request));
      if (!(request.tools ?? []).some(tool => tool.name === 'nimbus')) yield { toolCalls: [{ id: 'search-1', name: 'search_tools', args: { query: 'zephyr' } }] };
      else yield { text: 'done' };
    },
  };
  const id = randomUUID();
  const wire = cards.map(card => ({ name: card.name, description: card.description, parameters: card.parameters }));
  const response = await createHarness({
    profile, store: db.store, model, tools, extensions: [toolSearchExtension(cards)],
  }).step(id, { model: 'local', messages: [{ role: 'user', content: 'find the zephyr tool' }], tools: wire });
  expect(response.action).toEqual({ role: 'assistant', content: 'done', toolCalls: [] });
  const stored = await db.checkpointOf(id) as { messages?: { role: string; content: string }[] };
  const body = stored.messages?.find(message => message.role === 'tool')?.content ?? '';
  const parsed = JSON.parse(body) as { tools: { name: string }[] };
  expect(parsed.tools.map(tool => tool.name)).toEqual(['nimbus', 'cumulus']);
  expect(names(requests[1]!)).toEqual(['cumulus', 'nimbus', 'search_tools']);
});

test('the prompt estimate sees tools activated in the same prepare pass', async () => {
  const { tools, cards } = externalTools();
  const seen: string[][] = [];
  const spy: HarnessExtension = {
    name: 'defs-spy',
    async prepareContext(state) {
      const defs = (state as { toolDefs?: { name: string }[] }).toolDefs ?? [];
      seen.push(defs.map(tool => tool.name));
      return state;
    },
  };
  let turn = 0;
  const model: ModelClient = {
    async *stream() {
      turn += 1;
      if (turn === 1) yield { toolCalls: [{ id: 'search-1', name: 'search_tools', args: { query: 'zephyr' } }] };
      else yield { text: 'done' };
    },
  };
  const id = randomUUID();
  const wire = cards.map(card => ({ name: card.name, description: card.description, parameters: card.parameters }));
  const response = await createHarness({
    profile, store: db.store, model, tools, extensions: [toolSearchExtension(cards), spy],
  }).step(id, { model: 'local', messages: [{ role: 'user', content: 'find the zephyr tool' }], tools: wire });
  expect(response.action.content).toBe('done');
  expect(seen[0]).toEqual(['search_tools']);
  expect(seen[1]).toEqual([...activated, 'search_tools']);
});

test('loop mode: the prompt estimate sees tools activated in the same prepare pass', async () => {
  const { tools, cards } = externalTools();
  const seen: string[][] = [];
  const spy: HarnessExtension = {
    name: 'defs-spy',
    async prepareContext(state) {
      const defs = (state as { toolDefs?: { name: string }[] }).toolDefs ?? [];
      seen.push(defs.map(tool => tool.name));
      return state;
    },
  };
  let turn = 0;
  const model: ModelClient = {
    async *stream() {
      turn += 1;
      if (turn === 1) yield { toolCalls: [{ id: 'search-1', name: 'search_tools', args: { query: 'zephyr' } }] };
      else yield { text: 'done' };
    },
  };
  const result = await createHarness({
    profile, store: db.store, model, tools, extensions: [toolSearchExtension(cards), spy],
  }).run(randomUUID(), task);
  expect(result.status).toBe('DONE');
  expect(seen[0]).toEqual(['search_tools']);
  expect(seen[1]).toEqual([...activated, 'search_tools']);
});
