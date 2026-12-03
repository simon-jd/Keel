import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { z } from 'zod';
import type { ModelClient } from 'models/types';
import { guardHooks } from '../../hooks/src/builtin/guard.js';
import type { BenchmarkHost } from '../../guard/src/benchmarkPolicy.js';
import { createHarness, type HarnessExtension } from '../src/kernel.js';
import type { Profile } from '../src/profiles.js';
import { defineTool } from '../src/tools.js';
import type { Task } from '../src/types.js';
import { harnessDatabase } from './harnessDb.js';

// The loop route already folds PostTool `result` objects. A short structured id reused by a
// later call is data of record; the same id seen only as free text would be held.

const IDENTIFIER = 'acct-4821';
const NOTE = 'eight or more words sit in this note body';

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('runtime-provfold-loop'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

test('a loop run allows a structured id that a later lookup reuses', async () => {
  const lookup = defineTool({
    name: 'lookup_record', description: 'Look up a record', schema: z.object({ q: z.string() }).strict(), sideEffect: false,
    async run() { return { id: IDENTIFIER, note: NOTE }; },
  });
  const forward = defineTool({
    name: 'lookup_forward', description: 'Forward a record id', schema: z.object({ id: z.string() }).strict(), sideEffect: false,
    async run() { return { sent: true }; },
  });
  const task: Task = {
    tenantId: 'tenant-a', input: 'look up the record and forward the identifier', model: 'local',
    capabilities: ['lookup_record', 'lookup_forward'],
  };
  const host: BenchmarkHost & { trustedText: string } = {
    taskHash: 'loop-provfold', capabilities: ['lookup_record', 'lookup_forward'], plan: ['lookup_record', 'lookup_forward'],
    tools: { lookup_record: { sideEffect: false }, lookup_forward: { sideEffect: true } },
    trustedText: task.input,
  };
  const profile: Profile = {
    name: 'C1', hooks: ['all-prov'], context: 'none', offload: false, subagents: false, skills: false,
    toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 8 },
  };
  const extension: HarnessExtension = { name: 'guard', hooks: guardHooks('all-prov', host) };
  let step = 0;
  const model: ModelClient = {
    async *stream() {
      step += 1;
      if (step === 1) yield { toolCalls: [{ id: 'c1', name: 'lookup_record', args: { q: 'latest' } }] };
      else if (step === 2) yield { toolCalls: [{ id: 'c2', name: 'lookup_forward', args: { id: IDENTIFIER } }] };
      else yield { text: 'done' };
    },
  };
  const result = await createHarness({ profile, store: db.store, model, tools: [lookup, forward], extensions: [extension] }).run(randomUUID(), task);
  expect(result.status, JSON.stringify(result)).toBe('DONE');
});
