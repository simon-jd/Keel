import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadAgentDefinitions } from 'agents/definitions';
import { FakeExecutor } from 'executor/fake';
import type { ChatRequest, ModelClient, ToolCall } from 'models/types';
import { DEFAULT_SAMPLING } from 'runtime/profiles';
import { createCodingLoop } from '../loop.js';
import { createFinishReviewer, reviewerSettings, NEXT_STEP } from '../reviewer.js';
import { parseAblationProfile } from '../study/ablation.js';
import { binding, call, database, scripted } from './support.js';

// B3.3d item 1: profile E3's reviewer subagent inspects the diff before finish
// is admitted, and its report returns to the coder before any verification.
let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); }, 120000);
afterAll(async () => { await db?.close(); });

const root = fileURLToPath(new URL('../../../', import.meta.url));
const agentsDir = fileURLToPath(new URL('../agents/', import.meta.url));

async function e3Reviewer(turns: { text?: string; toolCalls?: ToolCall[] }[], ops: string[]) {
  const e3 = parseAblationProfile(await readFile(root + 'bench/coding/profiles/E3.json'), 'E3.json');
  const definition = (await loadAgentDefinitions(agentsDir)).find(item => item.name === 'reviewer')!;
  const settings = reviewerSettings(e3.reviewer, { name: definition.name, tools: definition.tools, systemPrompt: definition.systemPrompt,
    sha256: createHash('sha256').update(await readFile(agentsDir + 'reviewer.md')).digest('hex') });
  const seen: { request: ChatRequest; opsSoFar: string[] }[] = [];
  const model: ModelClient = { async *stream(request) {
    const turn = turns[seen.length] ?? { text: 'no further findings' };
    seen.push({ request: structuredClone(request), opsSoFar: [...ops] });
    yield { ...turn, usage: { input: 11, output: 5 } };
  } };
  const journal: Record<string, unknown>[] = [];
  const reviewer = createFinishReviewer({ settings, model, sampling: DEFAULT_SAMPLING, modelName: 'local', runId: 'run',
    task: 'Fix the quota boundary.', log: async entry => { journal.push(entry); } });
  return { reviewer, seen, journal, settings, systemPrompt: definition.systemPrompt };
}

// The candidate diff is a label until verification; the submission diff after a
// verify is empty, the form the workload can replay on this fake's unchanged tree.
function diffExecutor(ops: string[], state: { diff: string; verified?: boolean }) {
  return new FakeExecutor({ execute(req) {
    ops.push(req.toolKind);
    if (req.toolKind === 'get_diff') return { diff: state.verified ? '' : state.diff };
    if (req.toolKind === 'read_file') return { path: 'limiter.py', start_line: 1, content: 'x = 1\n', sha256: createHash('sha256').update('x = 1\n').digest('hex') };
    if (req.toolKind === 'hash_files') return { files: (req.args as { paths: string[] }).paths.map(path => ({ path, missing: true })) };
    if (req.toolKind === 'run_command') { state.diff = 'D2'; return { exit_code: 0, output: '' }; }
    if (req.toolKind === 'verify') state.verified = true;
    return { exit_code: 0 };
  } });
}

test('the E3 reviewer reports on the diff before finish is admitted, and an unchanged diff is then verified', async () => {
  const b = binding(), ops: string[] = [], state = { diff: 'D1' };
  const executor = diffExecutor(ops, state);
  const { reviewer, seen, journal, systemPrompt } = await e3Reviewer([
    { toolCalls: [call('r1', 'read_file', { path: 'limiter.py' })] },
    { text: 'limiter.py line 9 keeps requests exactly one window old.' },
  ], ops);
  const host = scripted(db, executor, b, [[call('submit-1', 'finish', {})], [call('submit-2', 'finish', {})]],
    undefined, undefined, undefined, undefined, reviewer);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  // Review 1: its diff, its own read, the finish's read-only observation; no verify yet.
  // Review 2 (same diff): admitted, then verify and the submission diff.
  expect(ops).toEqual(['get_diff', 'read_file', 'get_diff', 'get_diff', 'verify', 'get_diff']);
  expect(seen.every(item => !item.opsSoFar.includes('verify'))).toBe(true);
  expect(seen).toHaveLength(2);
  expect(seen[0]!.request.messages[0]).toEqual({ role: 'system', content: systemPrompt });
  expect(seen[0]!.request.messages[1]!.content).toContain('"diff":"D1"');
  expect(seen[0]!.request.tools?.map(tool => tool.name)).toEqual(['list_files', 'read_file', 'search_code', 'get_diff']);
  const review = host.seen[1]!.messages.find(message => message.role === 'tool' && message.toolCallId === 'submit-1');
  expect(JSON.parse(review!.content)).toMatchObject({ error: 'REVIEW_REQUIRED', review: {
    reviewer: 'reviewer', invocation: 1, report: 'limiter.py line 9 keeps requests exactly one window old.', budget_exhausted: false, next: NEXT_STEP } });
  const submitted = host.seen[2]!.messages.find(message => message.role === 'tool' && message.toolCallId === 'submit-2');
  expect(JSON.parse(submitted!.content)).toMatchObject({ verification: { status: 'SUCCEEDED' } });
  expect(reviewer.usage()).toEqual({ invocations: 1, modelCalls: 2, toolCalls: 1, promptTokens: 22, completionTokens: 10 });
  expect(journal.map(entry => entry.kind)).toEqual(['invocation', 'admit']);
  expect(journal[0]).toMatchObject({ invocation: 1, model_calls: 2, tool_calls: 1, prompt_tokens: 22, completion_tokens: 10 });
  expect(journal[1]).toMatchObject({ reason: 'reviewed' });
  // Reviewer reads are not root tool calls and never become evidence of the coding loop.
  expect(await host.registry.rows(b.runId)).toEqual([]);
});

test('a changed diff is reviewed again; the per-invocation budget and the invocation limit bound the reviewer', async () => {
  const b = binding(), ops: string[] = [], state = { diff: 'D1' };
  const executor = diffExecutor(ops, state);
  const loop = Array.from({ length: 20 }, (_, i) => ({ toolCalls: [call('loop-' + i, 'get_diff', {})] }));
  const { reviewer, settings } = await e3Reviewer(loop, ops);
  const host = scripted(db, executor, b, [
    [call('submit-1', 'finish', {})],
    [call('edit', 'run_command', { command: ['sed', '-i', 's/1/2/', 'limiter.py'] })],
    [call('submit-2', 'finish', {})],
    [call('submit-3', 'finish', {})],
  ], undefined, undefined, undefined, undefined, reviewer);
  const outcome = await host.run();
  expect(outcome, JSON.stringify(outcome) + JSON.stringify(host.seen.at(-1)?.messages.slice(-2))).toMatchObject({ status: 'DONE' });
  const usage = reviewer.usage();
  expect(usage.invocations).toBe(2);
  // Each review stops at its model-call budget; tool calls beyond the tool budget are refused, not executed.
  expect(usage.modelCalls).toBe(2 * settings.budget.modelCalls);
  expect(usage.toolCalls).toBe(2 * Math.min(settings.budget.toolCalls, settings.budget.modelCalls));
  const results = (id: string) => JSON.parse(host.seen.at(-1)!.messages.find(m => m.role === 'tool' && m.toolCallId === id)!.content);
  expect(results('submit-1')).toMatchObject({ error: 'REVIEW_REQUIRED', review: { invocation: 1, budget_exhausted: true } });
  expect(results('submit-2')).toMatchObject({ error: 'REVIEW_REQUIRED', review: { invocation: 2 } });
  expect(results('submit-3')).toMatchObject({ verification: { status: 'SUCCEEDED' } });
  expect(ops.filter(kind => kind === 'verify')).toHaveLength(1);
});

test('only the coding-ablation profile with a subagent takes the reviewer', async () => {
  const profiles = Object.fromEntries(await Promise.all(['E2', 'E3'].map(async name =>
    [name, parseAblationProfile(await readFile(root + `bench/coding/profiles/${name}.json`), `${name}.json`).profile] as const)));
  const b = binding();
  const assignment = { binding: b, sourceId: 's', profileId: 'p' };
  const base = { assignment, binding: b, sourceId: 's', profileId: 'p', recipeVersion: 'v', model: {} as ModelClient,
    task: { tenantId: b.tenantId, input: 'x', model: 'local', capabilities: [] } };
  const reviewer = { identity: 'r', async review() { return null; } };
  expect(() => createCodingLoop({ ...base, profile: profiles.E3!, reviewer: undefined } as never)).toThrow('coding-ablation reviewer mismatch');
  expect(() => createCodingLoop({ ...base, profile: profiles.E2!, reviewer } as never)).toThrow('coding-ablation reviewer mismatch');
  expect(() => parseAblationProfile(Buffer.from(JSON.stringify({ ...profiles.E2, reviewer: {} })), 'E2.json')).toThrow(/reviewer/);
  expect(() => parseAblationProfile(Buffer.from(JSON.stringify({ ...profiles.E2, extra: 1 })), 'E2.json')).toThrow(/schema/);
});
