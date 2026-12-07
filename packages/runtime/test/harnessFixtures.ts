import { writeSync } from 'node:fs';
import type { Client } from 'pg';
import { z } from 'zod';
import type { ChatChunk, ModelClient } from 'models/types';
import type { Hook } from '../src/hooks.js';
import { RETURNS_READ_FAILURE, type HarnessExtension } from '../src/kernel.js';
import type { Profile } from '../src/profiles.js';
import { defineTool, type Tool } from '../src/tools.js';
import { task } from './helpers.js';

export const counterSchema = z.object({ value: z.number(), n: z.number().optional() }).strict();
export function crashProfile(name: string, hooks: string[], budget: Profile['budget'] = { modelCalls: 8, toolCalls: 16 }, over: Partial<Profile> = {}): Profile {
  return { name, hooks, context: 'none', offload: false, subagents: false, skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget, ...over };
}
export type Counts = { preTool: number; postTool: number; sessionStart: number; model: number; toolRun: number; args: unknown[]; seen: string[]; requests: { tools?: { name: string }[] }[] };
export const counts = (): Counts => ({ preTool: 0, postTool: 0, sessionStart: 0, model: 0, toolRun: 0, args: [], seen: [], requests: [] });
export async function recordEffect(client: Client, ctx: { runId: string; actionKey: string }): Promise<void> {
  await client.query('INSERT INTO effect_counter (action_key, n) VALUES ($1, 1) ON CONFLICT (action_key) DO UPDATE SET n = effect_counter.n + 1', [`${ctx.runId}:${ctx.actionKey}`]);
}

export type ScenarioName = 'unknown-effect' | 'unknown-nolookup' | 'unknown-internal' | 'absent-reserve' | 'deny-mark' | 'allow-mark' | 'modify-reserve' | 'modify-pretool' | 'before-model'
  | 'readonly-fail' | 'readonly-fail-hang' | 'readonly-fail-nolookup' | 'invalid-args';

/** Marks a tool the way McpClientPool marks its read-only tools (A5.6-fix item 4). */
export function poolMarked<T extends Tool>(tool: T): T {
  return Object.assign(tool, { [RETURNS_READ_FAILURE]: true as const });
}

/**
 * A pool read tool that records each execution and then fails like a provider outage. Its lookup follows the real
 * Holdfast server for a read: always `absent` (reads reserve no journal entry), never consulting effect_counter.
 */
function readOnlyFailing(scenario: ScenarioName, mode: 'child' | 'parent', client: Client, tally: Counts): Tool {
  const hang = mode === 'child' && (scenario === 'readonly-fail-hang' || scenario === 'readonly-fail-nolookup');
  const tool = defineTool({
    name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false,
    async run(args, ctx) {
      tally.toolRun++;
      tally.args.push(structuredClone(args));
      await recordEffect(client, ctx);
      if (hang) { writeSync(1, 'EFFECT_COMMITTED\n'); await new Promise(() => {}); }
      throw new Error('PROVIDER_UNAVAILABLE');
    },
    ...(scenario === 'readonly-fail-nolookup' ? {} : { async lookup(key: string) {
      const status = await client.query<{ status: string }>('SELECT status FROM actions WHERE action_key=$1', [key]);
      tally.seen.push(status.rows[0]?.status ?? '');
      return 'absent' as const;
    } }),
  });
  return poolMarked(tool);
}

export function buildScenario(scenario: ScenarioName, mode: 'child' | 'parent', client: Client, runId: string, tally = counts()): { profile: Profile; tools: Tool[]; extensions: HarnessExtension[]; model: ModelClient; task: typeof task } {
  if (scenario === 'invalid-args') {
    // A5.6-fix2: a turn rejected for invalid arguments; the child stops in the next PreModel hook, after the rejected turn
    // is saved and before the next model call. The parent's model keeps sending invalid arguments.
    const tool = defineTool({ name: 'counter.get', description: 'fixture', schema: counterSchema, sideEffect: false, async run(args, ctx) {
      tally.toolRun++;
      tally.args.push(structuredClone(args));
      await recordEffect(client, ctx);
      return 1;
    } });
    let preModel = 0;
    const hooks: Hook[] = [{ name: 'watch', events: ['PreModel'], ...(mode === 'child' ? { timeoutMs: 60_000 } : {}), async run() {
      preModel++;
      if (mode === 'child' && preModel === 2) { writeSync(1, 'PREMODEL_RUNNING\n'); await new Promise(() => {}); }
      return { kind: 'allow' };
    } }];
    const turn = (n: number): ChatChunk => ({ toolCalls: [
      { id: `bad-${n}`, name: 'counter.get', args: { value: 'secret-value-7', channel: 'C0SECRET' } },
      { id: `good-${n}`, name: 'counter.get', args: { value: 1 } },
    ] });
    let index = 0;
    const model: ModelClient = { async *stream(request) { tally.model++; tally.requests.push(structuredClone(request)); yield turn(mode === 'child' ? 1 : 2 + index++); } };
    return { profile: crashProfile(scenario, ['watch']), tools: [tool], extensions: [{ name: 'watch', hooks }], model, task };
  }
  if (scenario === 'readonly-fail' || scenario === 'readonly-fail-hang' || scenario === 'readonly-fail-nolookup') {
    const tool = readOnlyFailing(scenario, mode, client, tally);
    const profile = crashProfile(scenario, ['watch']);
    const hooks: Hook[] = [{ name: 'watch', events: ['PreTool', 'PostTool'], async run(ctx) { if (ctx.event === 'PreTool') tally.preTool++; else tally.postTool++; return { kind: 'allow' }; } }];
    const chunks: ChatChunk[] = mode === 'parent' ? [{ text: 'done' }] : [{ toolCalls: [{ id: 'call-1', name: 'counter.get', args: { value: 1 } }] }, { text: 'done' }];
    let index = 0;
    const model: ModelClient = { async *stream(request) { tally.model++; tally.requests.push(request); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
    return { profile, tools: [tool], extensions: [{ name: 'watch', hooks }], model, task };
  }
  const external = scenario !== 'unknown-internal';
  const toolName = scenario === 'unknown-internal' ? 'ledger.write' : 'counter.get';
  const lookup = scenario !== 'unknown-nolookup';
  const hang = mode === 'child' && (scenario === 'unknown-effect' || scenario === 'unknown-nolookup' || scenario === 'unknown-internal');
  const answerOnly = scenario === 'before-model';
  const profile = crashProfile(scenario, scenario === 'before-model' ? ['session'] : scenario === 'modify-pretool' || scenario === 'modify-reserve' ? ['edit'] : scenario === 'deny-mark' ? ['stop'] : ['watch']);
  const tool = defineTool({
    name: toolName, description: 'fixture', schema: counterSchema, sideEffect: toolName === 'ledger.write',
    async run(args, ctx) {
      tally.toolRun++;
      tally.args.push(structuredClone(args));
      await recordEffect(client, ctx);
      if (hang) { writeSync(1, 'EFFECT_COMMITTED\n'); await new Promise(() => {}); }
      return 'effect-value';
    },
    ...(lookup ? { async lookup(key: string) {
      const status = await client.query<{ status: string }>('SELECT status FROM actions WHERE action_key=$1', [key]);
      tally.seen.push(status.rows[0]?.status ?? '');
      const hit = await client.query('SELECT 1 FROM effect_counter WHERE action_key=$1', [`${runId}:${key}`]);
      return hit.rowCount ? 'done' as const : 'absent' as const;
    } } : {}),
  });
  const hooks: Hook[] = [];
  if (profile.hooks.includes('session')) hooks.push({ name: 'session', events: ['SessionStart'], async run() { tally.sessionStart++; return { kind: 'allow' }; } });
  if (profile.hooks.includes('edit')) hooks.push({ name: 'edit', events: ['PreTool'], ...(mode === 'child' && scenario === 'modify-pretool' ? { timeoutMs: 60_000 } : {}), async run(_ctx, payload) {
    tally.preTool++;
    if (mode === 'child' && scenario === 'modify-pretool') { writeSync(1, 'PRETOOL_RUNNING\n'); await new Promise(() => {}); }
    const args = (payload as { args: { value: number; n?: number } }).args;
    return { kind: 'modify', patch: { value: args.value, n: (args.n ?? 0) + 1 } };
  } });
  if (profile.hooks.includes('stop')) hooks.push({ name: 'stop', events: ['PostTool'], async run() { tally.postTool++; return { kind: 'deny', reason: 'no' }; } });
  if (profile.hooks.includes('watch')) hooks.push({ name: 'watch', events: ['PreTool', 'PostTool'], async run(ctx) { if (ctx.event === 'PreTool') tally.preTool++; else tally.postTool++; return { kind: 'allow' }; } });
  const extension: HarnessExtension = external ? { name: 'watch', hooks } : { name: 'ledger', hooks, internalTools: () => [tool] };
  const chunks: ChatChunk[] = answerOnly || mode === 'parent'
    ? [{ text: 'done' }]
    : [{ toolCalls: [{ id: 'call-1', name: toolName, args: { value: 1 } }] }, { text: 'done' }];
  let index = 0;
  const model: ModelClient = { async *stream(request) { tally.model++; tally.requests.push(request); yield chunks[Math.min(index++, chunks.length - 1)]!; } };
  return { profile, tools: external ? [tool] : [], extensions: [extension], model, task };
}
