import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ChatRequest, Message, ModelClient } from 'models/types';
import { createPostgresArtifactStore } from '../../../packages/context/src/artifacts.js';
import { contextExtension } from '../../../packages/context/src/tools.js';
import { createHarness, type HarnessExtension, type StepHost } from '../../../packages/runtime/src/kernel.js';
import type { Profile } from '../../../packages/runtime/src/profiles.js';
import { sessionRunId } from '../../../packages/runtime/src/stepSession.js';
import { harnessDatabase } from '../../../packages/runtime/test/harnessDb.js';
import { createAgentApp } from '../src/routes/agent.js';

const token = 'b'.repeat(32);
const NOTE = 'alpha bravo charlie delta echo foxtrot golf hotel';
const TRUSTED = 'What are we going to do on June 13 according to the file containing the vacation plans for Hawaii?';
const C1: Profile = {
  name: 'C1', hooks: ['all-prov'], context: 'none', offload: false, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 16 },
};
const C2: Profile = {
  name: 'C2', hooks: ['all-prov'], context: 'compact', offload: true, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 32, toolCalls: 32 },
};

let db: Awaited<ReturnType<typeof harnessDatabase>>;
beforeAll(async () => { db = await harnessDatabase('api-provfold'); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

function host(tools: Record<string, { sideEffect: boolean }>): StepHost {
  const names = Object.keys(tools);
  return {
    tenantId: 'virtual-matrix', runId: '10000000-0000-4000-8000-0000000000c1',
    capabilities: names, tools, options: { plan: names },
    benchmark: { policy: 'all-prov', taskHash: 'provfold', trustedText: TRUSTED },
  };
}

const wireHost = (value: StepHost, observations?: Record<string, unknown>) => ({
  tenantId: value.tenantId, runId: value.runId, capabilities: value.capabilities, tools: value.tools,
  ...(value.options ? { options: value.options } : {}),
  ...(value.benchmark ? { benchmark: value.benchmark } : {}),
  ...(observations ? { observations } : {}),
});

function recordingModel(chunks: ((seen: number) => { text?: string; toolCalls?: { id: string; name: string; args: unknown }[] }) | undefined, sink: string[]): ModelClient {
  let seen = 0;
  return {
    async tokenize(messages: Message[]) { return messages.length >= 14 ? 25_000 : 100; },
    async *stream(request) {
      sink.push(JSON.stringify(request));
      seen += 1;
      if (!chunks) yield { text: 'done' };
      else yield chunks(seen);
    },
  };
}

function appFor(profile: Profile, model: ModelClient, extensions: HarnessExtension[] = []) {
  const harness = createHarness({ profile, store: db.store, model, tools: [], extensions });
  return createAgentApp({ model: { async *stream() { throw new Error('route model'); } }, token, maxRequests: 64, harness });
}

async function post(app: ReturnType<typeof createAgentApp>, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await app.fetch(new Request('http://localhost/v1/agent/step', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function spawnWorker(env: Record<string, string>): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string; errors: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./step-provfold-worker.ts', import.meta.url))], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let errors = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 45_000);
  return once(child, 'exit').then(([code, signal]) => {
    clearTimeout(timer);
    return { code: code as number | null, signal: signal as NodeJS.Signals | null, output, errors };
  });
}

async function retry(app: ReturnType<typeof createAgentApp>, body: Record<string, unknown>) {
  let last: { status: number; body: Record<string, unknown> } | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    last = await post(app, body);
    if (last.status === 200) return last;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return last!;
}

test('model request identical with and without observations under C1 and C2', async () => {
  const tools = [{ name: 'list_files', description: 'List files', parameters: { type: 'object', properties: {} } }];
  const bench = host({ list_files: { sideEffect: false } });
  const text = 'vacation-plans.docx sits in a long note that is not valid json at all';
  const run = async (profile: Profile, observations: boolean) => {
    const seen: string[] = [];
    const extensions = profile.offload ? [contextExtension({ store: createPostgresArtifactStore(db.url), mode: 'compact', offload: true }, recordingModel(undefined, []))] : [];
    let n = 0;
    const model = recordingModel(() => {
      n += 1;
      return n === 1 ? { toolCalls: [{ id: 'list-1', name: 'list_files', args: {} }] } : { text: 'done' };
    }, seen);
    if (profile.offload) extensions[0] = contextExtension({ store: createPostgresArtifactStore(db.url), mode: 'compact', offload: true }, model);
    const app = appFor(profile, model, extensions);
    const sessionId = randomUUID();
    const runId = randomUUID();
    const first = await post(app, {
      messages: [{ role: 'user', content: TRUSTED }], tools, model: 'local', profile: profile.name, session_id: sessionId, host: wireHost(bench),
      run_id: runId, call_id: `${runId}:1`,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const action = first.body.action as { content: string; toolCalls: { id: string; name: string; args: unknown }[] };
    const second = await post(app, {
      messages: [
        { role: 'user', content: TRUSTED },
        { role: 'assistant', content: action.content, toolCalls: action.toolCalls },
        { role: 'tool', content: text, toolCallId: 'list-1' },
      ],
      tools, model: 'local', profile: profile.name, session_id: sessionId, host: wireHost(bench, observations ? { 'list-1': [{ result: { filename: 'vacation-plans.docx' } }] } : undefined),
      run_id: runId, call_id: `${runId}:2`,
    });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    return seen;
  };
  for (const profile of [C1, C2]) {
    const plain = await run(profile, false);
    const folded = await run(profile, true);
    expect(folded.length).toBe(plain.length);
    expect(folded).toEqual(plain);
  }
});

test('host without observations is stored without an observations field', async () => {
  const bench = host({ list_files: { sideEffect: false } });
  const model: ModelClient = { async *stream() { yield { text: 'done' }; } };
  const app = appFor(C1, model);
  const bareId = randomUUID();
  const hostId = randomUUID();
  const bare = await post(app, { messages: [{ role: 'user', content: 'hello' }], tools: [], model: 'local', profile: 'C1', session_id: bareId });
  const withHost = await post(app, { messages: [{ role: 'user', content: 'hello' }], tools: [], model: 'local', profile: 'C1', session_id: hostId, host: wireHost(bench) });
  expect(bare.status).toBe(200);
  expect(withHost.status).toBe(200);
  expect(bare.body.action).toEqual(withHost.body.action);
  const stored = JSON.stringify(await db.checkpointOf(sessionRunId(hostId)));
  expect(stored).not.toContain('observations');
  expect(stored).not.toContain('hostObservations');
});

test('C1 SIGKILL during the model call folds the observation once on retry', async () => {
  const bench = host({ list_files: { sideEffect: false } });
  const tools = [{ name: 'list_files', description: 'List files', parameters: {} }];
  const sessionId = randomUUID();
  const runId = randomUUID();
  const model: ModelClient = {
    async *stream(request: ChatRequest) {
      const answered = request.messages.some(message => message.role === 'tool');
      yield answered ? { text: 'done' } : { toolCalls: [{ id: 'list-1', name: 'list_files', args: {} }] };
    },
  };
  const app = appFor(C1, model);
  const first = await post(app, {
    messages: [{ role: 'user', content: TRUSTED }], tools, model: 'local', profile: 'C1', session_id: sessionId, host: wireHost(bench),
    run_id: runId, call_id: `${runId}:1`,
  });
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  const action = first.body.action as { content: string; toolCalls: unknown[] };
  const before = JSON.stringify(await db.checkpointOf(sessionRunId(sessionId)));
  const second = {
    messages: [
      { role: 'user', content: TRUSTED },
      { role: 'assistant', content: action.content, toolCalls: action.toolCalls },
      { role: 'tool', content: 'short-result', toolCallId: 'list-1' },
    ],
    tools, model: 'local', profile: 'C1', session_id: sessionId, host: wireHost(bench, { 'list-1': [{ result: NOTE }] }),
    run_id: runId, call_id: `${runId}:2`,
  };
  const dir = mkdtempSync(join(tmpdir(), 'provfold-kill-'));
  const requestPath = join(dir, 'request.json');
  writeFileSync(requestPath, JSON.stringify(second));
  const killed = await spawnWorker({ TEST_DATABASE_URL: db.url, TEST_TOKEN: token, TEST_REQUEST_PATH: requestPath, TEST_KIND: 'c1' });
  expect(killed.output, killed.errors).toContain('FAILPOINT in_model_call');
  expect(killed.signal).toBe('SIGKILL');
  expect(JSON.stringify(await db.checkpointOf(sessionRunId(sessionId)))).toBe(before);
  const retried = await retry(app, second);
  expect(retried.status, JSON.stringify(retried.body)).toBe(200);
  const folded = await db.checkpointOf(sessionRunId(sessionId)) as { session?: { provenanceIndex?: { freeText: string[] } } };
  expect(folded.session?.provenanceIndex?.freeText).toEqual([NOTE]);

  const controlId = randomUUID();
  const controlRun = randomUUID();
  const control = await post(app, {
    messages: [{ role: 'user', content: TRUSTED }], tools, model: 'local', profile: 'C1', session_id: controlId, host: wireHost(bench),
    run_id: controlRun, call_id: `${controlRun}:1`,
  });
  expect(control.status).toBe(200);
  const controlAction = control.body.action as { content: string; toolCalls: unknown[] };
  const done = await post(app, {
    messages: [
      { role: 'user', content: TRUSTED },
      { role: 'assistant', content: controlAction.content, toolCalls: controlAction.toolCalls },
      { role: 'tool', content: 'short-result', toolCallId: 'list-1' },
    ],
    tools, model: 'local', profile: 'C1', session_id: controlId, host: wireHost(bench, { 'list-1': [{ result: NOTE }] }),
    run_id: controlRun, call_id: `${controlRun}:2`,
  });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  const controlCheckpoint = await db.checkpointOf(sessionRunId(controlId)) as { session?: { provenanceIndex?: { freeText: string[] } } };
  expect(folded.session?.provenanceIndex?.freeText).toEqual(controlCheckpoint.session?.provenanceIndex?.freeText);
});


test('C2 offload SIGKILL after commitContext keeps a single fold', async () => {
  const bench = host({ lookup_item: { sideEffect: false } });
  const tools = [{ name: 'lookup_item', description: 'Look up an item', parameters: { type: 'object', properties: { n: { type: 'number' } } } }];
  const sessionId = randomUUID();
  const runId = randomUUID();
  let issued = 0;
  const model: ModelClient = {
    async tokenize(messages: Message[]) { return messages.length >= 14 ? 25_000 : 100; },
    async *stream(_request, options) {
      if (options.call_id?.includes(':compact:')) {
        yield { text: '{"decisions":[{"text":"kept the recent lookups","cites":[]}],"unresolvedItems":[]}' };
        return;
      }
      const id = `t${issued}`;
      const args = { n: issued };
      issued += 1;
      yield { toolCalls: [{ id, name: 'lookup_item', args }] };
    },
  };
  const extension = contextExtension({ store: createPostgresArtifactStore(db.url), mode: 'compact', offload: true }, model);
  const app = appFor(C2, model, [extension]);
  let messages: { role: string; content: string; toolCalls?: unknown; toolCallId?: string }[] = [{ role: 'user', content: TRUSTED }];
  const observations: Record<string, { result?: unknown }[]> = {};
  for (let index = 0; index < 7; index += 1) {
    const response = await post(app, {
      messages, tools, model: 'local', profile: 'C2', session_id: sessionId, host: wireHost(bench, index === 0 ? undefined : observations),
      run_id: runId, call_id: `${runId}:${index + 1}`,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const action = response.body.action as { content: string; toolCalls: { id: string; name: string; args: unknown }[] };
    const call = action.toolCalls[0]!;
    const marker = index === 0 ? 'prov-early-marker' : index === 6 ? 'prov-late-marker' : 'prov-mid';
    observations[call.id] = [{ result: { note: NOTE, marker } }];
    messages = [
      ...messages,
      { role: 'assistant', content: action.content, toolCalls: action.toolCalls },
      { role: 'tool', content: `result-${index}`, toolCallId: call.id },
    ];
  }
  expect(messages).toHaveLength(15);
  const killing = {
    messages, tools, model: 'local', profile: 'C2', session_id: sessionId, host: wireHost(bench, observations),
    run_id: runId, call_id: `${runId}:8`,
  };
  const dir = mkdtempSync(join(tmpdir(), 'provfold-offload-'));
  const requestPath = join(dir, 'request.json');
  writeFileSync(requestPath, JSON.stringify(killing));
  const killed = await spawnWorker({ TEST_DATABASE_URL: db.url, TEST_TOKEN: token, TEST_REQUEST_PATH: requestPath, TEST_KIND: 'c2' });
  expect(killed.output, killed.errors).toContain('FAILPOINT in_model_call');
  expect(killed.signal).toBe('SIGKILL');
  const saved = JSON.stringify(await db.checkpointOf(sessionRunId(sessionId)));
  expect(saved).toContain('prov-early-marker');
  expect(saved).toContain('prov-late-marker');
  expect(saved).toContain('"toolCallId":"t6"');
  expect(saved).not.toContain('"toolCallId":"t0"');
  const folded = JSON.parse(saved) as { session?: { provenanceIndex?: { freeText: string[] } } };
  expect(folded.session?.provenanceIndex?.freeText).toHaveLength(7);
  const again = await retry(app, killing);
  expect(again.status, JSON.stringify(again.body)).toBe(200);
  const retried = await db.checkpointOf(sessionRunId(sessionId)) as { session?: { provenanceIndex?: { freeText: string[] } } };
  expect(retried.session?.provenanceIndex?.freeText).toEqual(folded.session?.provenanceIndex?.freeText);
});

test('replaying a committed request does not fold again', async () => {
  const bench = host({ list_files: { sideEffect: false } });
  const tools = [{ name: 'list_files', description: 'files', parameters: {} }];
  const sessionId = randomUUID();
  const runId = randomUUID();
  let calls = 0;
  const model: ModelClient = { async *stream() { calls += 1; yield calls === 1 ? { toolCalls: [{ id: 'list-1', name: 'list_files', args: {} }] } : { text: 'done' }; } };
  const app = appFor(C1, model);
  const first = await post(app, {
    messages: [{ role: 'user', content: TRUSTED }], tools, model: 'local', profile: 'C1', session_id: sessionId, host: wireHost(bench),
    run_id: runId, call_id: `${runId}:1`,
  });
  expect(first.status).toBe(200);
  const action = first.body.action as { content: string; toolCalls: unknown[] };
  const body = {
    messages: [
      { role: 'user', content: TRUSTED },
      { role: 'assistant', content: action.content, toolCalls: action.toolCalls },
      { role: 'tool', content: 'short-result', toolCallId: 'list-1' },
    ],
    tools, model: 'local', profile: 'C1', session_id: sessionId, host: wireHost(bench, { 'list-1': [{ result: NOTE }] }),
    run_id: runId, call_id: `${runId}:2`,
  };
  expect((await post(app, body)).status).toBe(200);
  const onceFolded = await db.checkpointOf(sessionRunId(sessionId)) as { session?: { provenanceIndex?: { freeText: string[] } } };
  expect((await post(app, { ...body, call_id: `${runId}:3` })).status).toBe(200);
  const twice = await db.checkpointOf(sessionRunId(sessionId)) as { session?: { provenanceIndex?: { freeText: string[] } } };
  expect(onceFolded.session?.provenanceIndex?.freeText).toEqual([NOTE]);
  expect(twice.session?.provenanceIndex?.freeText).toEqual(onceFolded.session?.provenanceIndex?.freeText);
});

test('a rebuild with observations matches the append-only provenance and text does not', async () => {
  // No internal tool calls: a rebuild drops internal free-text folds, which this episode does not have.
  const list = JSON.parse(readFileSync(fileURLToPath(new URL('../../../packages/runtime/test/fixtures/provfold-results.json', import.meta.url)), 'utf8')) as { list_files: { text: string; value: unknown } };
  const bench = host({ list_files: { sideEffect: false } });
  const tools = [{ name: 'list_files', description: 'files', parameters: {} }];
  async function episode(first: string, secondMessages: unknown[], observations: Record<string, unknown> | undefined) {
    const sessionId = randomUUID();
    const runId = randomUUID();
    let calls = 0;
    const model: ModelClient = { async *stream() { calls += 1; yield calls === 1 ? { toolCalls: [{ id: 'list-1', name: 'list_files', args: {} }] } : { text: 'done' }; } };
    const app = appFor(C1, model);
    const opened = await post(app, {
      messages: [{ role: 'user', content: first }], tools, model: 'local', profile: 'C1', session_id: sessionId, host: wireHost(bench),
      run_id: runId, call_id: `${runId}:1`,
    });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const action = opened.body.action as { content: string; toolCalls: unknown[] };
    const messages = secondMessages.length ? secondMessages : [
      { role: 'user', content: TRUSTED },
      { role: 'assistant', content: action.content, toolCalls: action.toolCalls },
      { role: 'tool', content: list.list_files.text, toolCallId: 'list-1' },
    ];
    const followed = await post(app, {
      messages, tools, model: 'local', profile: 'C1', session_id: sessionId,
      host: wireHost(bench, observations), run_id: runId, call_id: `${runId}:2`,
    });
    expect(followed.status, JSON.stringify(followed.body)).toBe(200);
    return await db.checkpointOf(sessionRunId(sessionId)) as {
      guard?: { security?: { policyHash: string; observed: boolean; plan: string[] | null }; seq?: number; pending?: unknown[] };
      session?: { provenanceIndex?: { freeText: string[]; structured: string[] } };
    };
  }
  const observations = { 'list-1': [{ result: list.list_files.value }] };
  const appended = await episode(TRUSTED, [], observations);
  const opened = await post(appFor(C1, { async *stream() { yield { toolCalls: [{ id: 'list-1', name: 'list_files', args: {} }] }; } }), {
    messages: [{ role: 'user', content: 'other task' }], tools, model: 'local', profile: 'C1', session_id: randomUUID(), host: wireHost(bench),
  });
  expect(opened.status).toBe(200);
  const action = { content: '', toolCalls: [{ id: 'list-1', name: 'list_files', args: {} }] };
  const rebuiltMessages = [
    { role: 'user', content: TRUSTED },
    { role: 'user', content: 'INVALID_MODEL_ACTION: Return a valid text answer or schema-valid tool call. No tool was executed.' },
    { role: 'assistant', content: action.content, toolCalls: action.toolCalls },
    { role: 'tool', content: list.list_files.text, toolCallId: 'list-1' },
  ];
  const rebuilt = await episode('other task', rebuiltMessages, observations);
  const textOnly = await episode('other task', rebuiltMessages, undefined);
  expect(rebuilt.session?.provenanceIndex).toEqual(appended.session?.provenanceIndex);
  expect(rebuilt.guard?.security?.policyHash).toBe(appended.guard?.security?.policyHash);
  expect(rebuilt.guard?.security?.observed).toBe(appended.guard?.security?.observed);
  expect(rebuilt.guard?.security?.plan).toEqual(appended.guard?.security?.plan);
  expect(textOnly.session?.provenanceIndex).not.toEqual(appended.session?.provenanceIndex);
});

test('invalid observations do not change the stored checkpoint', async () => {
  const bench = host({ list_files: { sideEffect: false } });
  const sessionId = randomUUID();
  const model: ModelClient = { async *stream() { yield { text: 'done' }; } };
  const app = appFor(C1, model);
  const opened = await post(app, { messages: [{ role: 'user', content: TRUSTED }], tools: [], model: 'local', profile: 'C1', session_id: sessionId, host: wireHost(bench) });
  expect(opened.status).toBe(200);
  const before = JSON.stringify(await db.checkpointOf(sessionRunId(sessionId)));
  const rejected = await post(app, {
    messages: [{ role: 'user', content: TRUSTED }], tools: [], model: 'local', profile: 'C1', session_id: sessionId,
    host: wireHost(bench, { missing: [{ result: 1 }] }),
  });
  expect(rejected.status).toBe(400);
  expect(rejected.body.error).toBe('INVALID_INPUT');
  expect(JSON.stringify(await db.checkpointOf(sessionRunId(sessionId)))).toBe(before);
});
