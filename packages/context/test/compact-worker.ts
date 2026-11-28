import { writeSync } from 'node:fs';
import { Client } from 'pg';
import { z } from 'zod';
import type { ModelClient } from '../../models/src/types.js';
import { createHarness } from '../../runtime/src/kernel.js';
import type { Profile } from '../../runtime/src/profiles.js';
import { PostgresStore } from '../../runtime/src/store.js';
import { defineTool, type Tool } from '../../runtime/src/tools.js';
import { createPostgresArtifactStore } from '../src/artifacts.js';
import { contextExtension } from '../src/tools.js';

const role = process.env.COMPACT_ROLE ?? '';
const kind = process.env.COMPACT_KIND ?? '';
const mode = process.env.COMPACT_MODE === 'reset' ? 'reset' : 'compact';
const url = process.env.TEST_DATABASE_URL ?? '';
const runId = process.env.TEST_RUN_ID ?? '';
const TASK = 'do the task';
const PAD = 'p'.repeat(10_500);

function accounting(costUsd = 0.01) {
  return {
    model: 'local', provider: 'openaiCompatible' as const, status: 'success' as const, costUsd, costStatus: 'known' as const,
    attempts: [{ attempt: 1, outcome: 'success' as const, costStatus: 'known' as const, costUsd }],
  };
}

function fail(message: string): never {
  writeSync(2, `WORKER ${message}\n`);
  process.exit(1);
}

if (!url || !runId || (kind !== 'loop' && kind !== 'step') || (role !== 'seed' && role !== 'crash' && role !== 'resume')) fail('missing worker env');

const model: ModelClient = {
  async *stream(request) {
    const tools = request.tools ?? [];
    const summarized = request.messages.some(message => message.content.includes('<holdfast-summary') || message.content.includes('<holdfast-notes v="1">'));
    if (tools.length === 0) {
      yield { text: 'not-json', accounting: accounting() };
      return;
    }
    if (summarized) {
      yield { text: 'done', accounting: accounting() };
      return;
    }
    const assistants = request.messages.filter(message => message.role === 'assistant').length;
    if (kind === 'loop') {
      if (assistants === 0) {
        yield { text: 'first', toolCalls: [{ id: 'ledger-1', name: 'ledger.write', args: { value: 1 } }], accounting: accounting() };
        return;
      }
      if (assistants < 8) {
        yield { text: PAD, toolCalls: [{ id: `p${assistants}`, name: 'lookup', args: {} }], accounting: accounting() };
        return;
      }
      yield { text: 'done', accounting: accounting() };
      return;
    }
    const named = (name: string) => request.messages.some(message => message.toolCalls?.some(call => call.name === name));
    if (!named('ledger.write')) {
      yield { text: 'bump', toolCalls: [{ id: 'bump-1', name: 'ledger.write', args: { value: 1 } }], accounting: accounting() };
      return;
    }
    if (!named('echo')) {
      yield { text: 'echo', toolCalls: [{ id: 'echo-1', name: 'echo', args: { value: 1 } }], accounting: accounting() };
      return;
    }
    yield { text: 'done', accounting: accounting() };
  },
};

const profile: Profile = {
  name: `crash-${kind}-${mode}`, hooks: [], context: mode, offload: true, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 40, toolCalls: 40 },
};

const client = new Client({ connectionString: url });
await client.connect();
const ledger: Tool = defineTool({
  name: 'ledger.write', description: 'Record one effect', schema: z.object({ value: z.number() }).strict(), sideEffect: true,
  async run(_args, ctx) {
    await client.query('INSERT INTO effect_counter (action_key, n) VALUES ($1, 1) ON CONFLICT (action_key) DO UPDATE SET n = effect_counter.n + 1', [`${ctx.runId}:${ctx.actionKey}`]);
    return 1;
  },
});
const lookup: Tool = defineTool({
  name: 'lookup', description: 'Read a value', schema: z.object({}).strict(), sideEffect: false,
  async run() { return { ok: true }; },
});
const artifacts = createPostgresArtifactStore(url);
const context = contextExtension({ store: artifacts, mode, offload: true }, model);
const extension = {
  name: 'context',
  internalTools: (state: Parameters<NonNullable<typeof context.internalTools>>[0]) => [ledger, lookup, ...(context.internalTools?.(state) ?? [])],
  async prepareContext(state: Parameters<NonNullable<typeof context.prepareContext>>[0]) {
    const messages = state.checkpoint.messages;
    const assistants = messages.filter(message => message.role === 'assistant').length;
    const chars = messages.reduce((sum, message) => sum + message.content.length, 0);
    if (role === 'seed' && kind === 'loop' && assistants >= 8 && chars > 70_000) {
      writeSync(1, 'SEEDED\n');
      process.kill(process.pid, 'SIGKILL');
    }
    const prepare = context.prepareContext;
    if (!prepare) throw new Error('missing prepareContext');
    return prepare(state);
  },
};
const harness = createHarness({ profile, store: new PostgresStore(url), model, tools: [], extensions: [extension] });
const task = { tenantId: 'tenant-a', input: TASK, model: 'local', capabilities: ['lookup'] };

try {
  if (kind === 'loop') {
    const result = role === 'seed' ? await harness.run(runId, task) : await harness.resume(runId);
    writeSync(1, `RESULT ${JSON.stringify({ status: result.status, errorCode: result.errorCode ?? null })}\n`);
  } else if (role === 'seed') {
    await harness.step(runId, {
      model: 'local', messages: [{ role: 'user', content: TASK }],
      tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
    });
    writeSync(1, 'SEEDED\n');
    writeSync(1, 'RESULT {"status":"SEEDED"}\n');
  } else {
    const messages: { role: 'user' | 'assistant' | 'tool'; content: string; toolCalls?: { id: string; name: string; args: unknown }[]; toolCallId?: string }[] = [{ role: 'user', content: TASK }];
    messages.push({ role: 'tool', content: '{"ok":true}', toolCallId: 'echo-1' });
    for (let n = 0; n < 8; n += 1) {
      messages.push({ role: 'assistant', content: PAD, toolCalls: [{ id: `s${n}`, name: 'lookup', args: {} }] });
      messages.push({ role: 'tool', content: 'ok', toolCallId: `s${n}` });
    }
    await harness.step(runId, { model: 'local', messages, tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }] });
    writeSync(1, 'RESULT {"status":"DONE"}\n');
  }
} catch (error) {
  fail(error instanceof Error ? error.stack ?? error.message : String(error));
} finally {
  await client.end().catch(() => {});
}
