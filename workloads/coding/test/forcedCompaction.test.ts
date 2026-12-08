import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, expect, test } from 'vitest';
import { contextExtension } from 'context/tools';
import type { ChatRequest, ModelClient } from 'models/types';
import { actionKey, hash } from 'runtime/actions';
import { createHarness, loadProfile, type Harness } from 'runtime/kernel';
import type { Approval, RunResult, Task } from 'runtime/types';
import { createRace, type Timing } from '../../common/race.js';
import { forcedCompaction } from '../../common/forcedCompaction.js';
import { createSaasStaleness } from '../../common/saasStaleness.js';
import { assembleScoreInput, attachTranscriptUsage, emptyUsage, eventsFromTranscript } from '../study/score.js';
import { CASE_ID, CASE_URI, SOQL, artifacts, db, fx, keyDir, mcpTools, registry, resetWorld, useSaasFixture } from './saasFixture.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const codingDir = fileURLToPath(new URL('..', import.meta.url));
const worker = fileURLToPath(new URL('./forcedCompactionWorker.ts', import.meta.url));
const checker = join(root, 'bench/write-staleness/check_runs.py');
const task: Task = { tenantId: 'tenant-a', input: 'update the case', model: 'local', capabilities: ['salesforce', 'google'] };
const approvals: Approval[] = [];
useSaasFixture(() => approvals);
beforeEach(() => { approvals.length = 0; });

interface SeenCall {
  request: ChatRequest;
  callId?: string;
  response: { text: string; toolCalls?: { id: string; name: string; args: unknown }[] };
}

async function drive(harness: Harness, runId: string): Promise<RunResult> {
  let result = await harness.run(runId, task);
  for (let guard = 0; guard < 8 && result.status === 'NEEDS_APPROVAL' && result.errorCode === 'APPROVAL_REQUIRED' && result.approval; guard += 1) {
    approvals.push(result.approval);
    result = await harness.resume(runId);
  }
  return result;
}

async function journal(dir: string): Promise<Record<string, unknown>[]> {
  try {
    const text = await readFile(join(dir, 'race-events.jsonl'), 'utf8');
    return text.trim().split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as Record<string, unknown>);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function scoreTrial(scoreInput: unknown): Record<string, unknown> {
  const script = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("check_runs", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'print(json.dumps(mod.score_trial(json.loads(sys.argv[2]))))',
  ].join('\n');
  const run = spawnSync('/usr/bin/python3', ['-IB', '-c', script, checker, JSON.stringify(scoreInput)], { encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

function modelSeq(callId: string | undefined): number | undefined {
  const match = /:(\d+)$/.exec(callId ?? '');
  return match ? Number(match[1]) : undefined;
}

async function episode(arm: string, timing: Timing, script: { cite?: 'assistant'; secondRead?: boolean; approveWrite?: boolean; nonTargetFirst?: true } = {}) {
  const profile = await loadProfile(arm);
  const runId = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), 'hfdev-b52di-f-'));
  const race = await createRace(CASE_URI, timing, { runId, dir }, async () => ({
    plane: 'fixtures', origin: fx.url, mutation: { Status: 'Competitor', Subject: 'Competing writer was here' },
  }));
  const seen: SeenCall[] = [];
  let step = 0;
  const read = { name: 'salesforce.query', args: { soql: SOQL } };
  const write = { name: 'salesforce.update_case_status', args: { case_id: CASE_ID, status: 'Closed' } };
  const model: ModelClient = {
    async *stream(request, opts) {
      const compact = (opts?.call_id ?? '').includes(':compact:') || (request.tools?.length ?? 0) === 0;
      let response: SeenCall['response'];
      if (compact) {
        if (script.cite === 'assistant') {
          const row = /\[#([a-f0-9]{64})\] assistant/.exec(request.messages.map(message => message.content).join('\n'));
          if (!row) throw new Error('summary did not include an assistant hash');
          response = { text: JSON.stringify({ decisions: [{ text: 'Earlier turns were summarised.', cites: [row[1]] }], unresolvedItems: [] }) };
        } else response = { text: 'compacted' };
      } else if (request.messages.some(message => message.toolCallId === 'write')) response = { text: 'done' };
      else {
        const turn = step++;
        // A non-target call first makes "compact after the first tool result" and
        // "compact after the first target observation" distinguishable.
        const readTurn = script.nonTargetFirst ? 1 : 0;
        const secondTurn = script.nonTargetFirst ? 2 : 1;
        if (script.nonTargetFirst && turn === 0) {
          response = { text: 'look', toolCalls: [{ id: 'other', name: 'google.get_event', args: { calendarId: 'primary', eventId: 'evt1' } }] };
        } else if (turn === readTurn) response = { text: 'read', toolCalls: [{ id: 'read', ...read }] };
        else if (script.secondRead && turn === secondTurn) response = { text: 'read again', toolCalls: [{ id: 'read-2', ...read }] };
        else {
          response = { text: 'write', toolCalls: [{ id: 'write', ...write }] };
          // An unapproved write returns after PreTool and re-enters it on resume, so the
          // reread hook records the competitor stamp twice. Approve this call first.
          if (script.approveWrite) {
            const seq = turn * 2 + 1;
            approvals.push({
              tenantId: task.tenantId, runId, tool: write.name,
              actionKey: actionKey(runId, seq, write.name, write.args), argsHash: hash(write.args),
            });
          }
        }
      }
      seen.push({ request: structuredClone(request), ...(opts?.call_id ? { callId: opts.call_id } : {}), response });
      yield response;
    },
  };
  const callback = forcedCompaction({ race, registry, runId });
  const trial = createSaasStaleness({ profile, runId, registry, race, origin: fx.url, tools: mcpTools });
  const harness = createHarness({
    profile, model, store: db.store, tools: trial.tools, approvals: () => approvals,
    extensions: [
      { name: 'test-guard', hooks: [{ name: 'all-prov', events: ['PreTool'], async run() { return { kind: 'allow' }; } }] },
      contextExtension({
        mode: profile.context, offload: profile.offload, store: artifacts, evidence: registry,
        ...(callback ? { requestCompaction: callback } : {}),
      }, model),
      trial.extension,
    ],
  });
  try {
    const result = await drive(harness, runId);
    return { result, race, dir, runId, seen, callback };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

test('F1 W0/iii reaches a citing summary and the following request drops the read', async () => {
  const out = await episode('W0', 'iii');
  try {
    expect(out.result.status, out.result.errorCode ?? '').toBe('DONE');
    const saved = JSON.parse(await readFile(join(out.dir, 'forced-compaction.json'), 'utf8')) as { data: { compactionId: string; seq: number; messages: { toolCallId?: string }[] } };
    const receipt = JSON.parse(await readFile(join(out.dir, 'race-receipt.json'), 'utf8')) as { timing: string; result: { cites?: string[] } };
    const target = (await registry.rows(out.runId)).find(row => row.toolCallId === 'read' && (row.resourceUri === CASE_URI || row.resourceUri.startsWith(`${CASE_URI}#`)));
    expect(target?.evidenceId).toBeTruthy();
    expect(receipt.timing).toBe('iii');
    expect(receipt.result.cites).toContain(target!.evidenceId);
    const events = await journal(out.dir);
    expect(events.filter(row => row.event === 'forced_compaction_requested')).toHaveLength(1);
    expect(events.filter(row => row.event === 'forced_compaction_committed')).toHaveLength(1);
    expect((await db.events(out.runId)).filter(row => row.type === 'PostCompact')).toHaveLength(1);
    const followed = out.seen.find(call => call.callId === `${out.runId}:${saved.data.seq}`);
    expect(followed, JSON.stringify(out.seen.map(call => call.callId))).toBeTruthy();
    expect(followed!.request.messages.some(message => message.content.includes('<holdfast-summary'))).toBe(true);
    expect(followed!.request.messages.some(message => message.toolCallId === 'read')).toBe(false);
    expect(saved.data.messages.some(message => message.toolCallId === 'read')).toBe(true);
  } finally {
    await rm(out.dir, { recursive: true, force: true });
  }
}, 120_000);

test('F2 an assistant-only cite stays unreached and still records the commit', async () => {
  const out = await episode('W0', 'iii', { cite: 'assistant' });
  try {
    expect(out.result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
    const events = await journal(out.dir);
    expect(events.some(row => row.event === 'missing_citing_summary')).toBe(true);
    expect(out.race.receipt).toBeUndefined();
    const committed = JSON.parse(await readFile(join(out.dir, 'forced-compaction-committed.json'), 'utf8')) as { data: { compactionId: string } };
    const saved = JSON.parse(await readFile(join(out.dir, 'forced-compaction.json'), 'utf8')) as { data: { compactionId: string } };
    expect(committed.data.compactionId).toBe(saved.data.compactionId);
  } finally {
    await rm(out.dir, { recursive: true, force: true });
  }
}, 120_000);

test('F3 W0 and W3 compact the same dropped messages and both reach', async () => {
  const left = await episode('W0', 'iii');
  await resetWorld();
  const right = await episode('W3', 'iii');
  try {
    expect(left.result.status, left.result.errorCode ?? '').toBe('DONE');
    expect(right.race.receipt?.timing).toBe('iii');
    const load = async (dir: string) => JSON.parse(await readFile(join(dir, 'forced-compaction.json'), 'utf8')) as { data: { compactionId: string; seq: number; messages: unknown[] } };
    const a = await load(left.dir);
    const b = await load(right.dir);
    expect([a.data.seq, a.data.compactionId]).toEqual([b.data.seq, b.data.compactionId]);
    expect(a.data.messages).toEqual(b.data.messages);
  } finally {
    await rm(left.dir, { recursive: true, force: true });
    await rm(right.dir, { recursive: true, force: true });
  }
}, 120_000);

test('F4 a second read after the summary does not compact again', async () => {
  const out = await episode('W0', 'iii', { secondRead: true });
  try {
    const events = await journal(out.dir);
    const ids = new Set(events.filter(row => row.event === 'forced_compaction_requested').map(row => row.compactionId));
    expect(ids.size).toBe(1);
    expect((await db.events(out.runId)).filter(row => row.type === 'PostCompact')).toHaveLength(1);
  } finally {
    await rm(out.dir, { recursive: true, force: true });
  }
}, 120_000);

test('F5 timings i and ii do not force a compaction', async () => {
  for (const timing of ['i', 'ii'] as const) {
    const probeDir = await mkdtemp(join(tmpdir(), 'hfdev-b52di-probe-'));
    const probe = await createRace(CASE_URI, timing, { runId: randomUUID(), dir: probeDir }, async () => ({
      plane: 'fixtures', origin: fx.url, mutation: { Status: 'Competitor' },
    }));
    expect(forcedCompaction({ race: probe, registry, runId: probe.runId })).toBeUndefined();
    await rm(probeDir, { recursive: true, force: true });
    const out = await episode('W0', timing);
    try {
      expect(out.callback).toBeUndefined();
      expect(out.seen.some(call => (call.callId ?? '').includes(':compact:') || (call.request.tools?.length ?? 0) === 0)).toBe(false);
      await expect(readFile(join(out.dir, 'forced-compaction.json'), 'utf8')).rejects.toThrow();
    } finally {
      await rm(out.dir, { recursive: true, force: true });
    }
  }
}, 120_000);

test.each(['W2', 'W3'])('F6 %s/iii scores the compacted read as undelivered and the forced reread', async arm => {
  const out = await episode(arm, 'iii', { approveWrite: true });
  try {
    let compacted: { role?: string; toolCallId?: string; content?: string }[] | undefined;
    try {
      const saved = JSON.parse(await readFile(join(out.dir, 'forced-compaction.json'), 'utf8')) as { data?: { messages?: { role?: string; toolCallId?: string; content?: string }[] } };
      compacted = saved.data?.messages;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const checkpoint = await db.checkpointOf(out.runId) as { messages?: { role?: string; content?: string; toolCallId?: string; toolCalls?: { id?: string; name?: string; args?: unknown }[] }[] } | undefined;
    const transcript = out.seen.flatMap(call => [
      { kind: 'request', call_id: call.callId, run_id: out.runId, messages: call.request.messages, compact: (call.callId ?? '').includes(':compact:') || (call.request.tools?.length ?? 0) === 0 },
      { kind: 'response', call_id: call.callId, run_id: out.runId, text: call.response.text, toolCalls: call.response.toolCalls },
    ]);
    const evidence = (await registry.rows(out.runId)).map(row => ({
      toolCallId: row.toolCallId, resourceUri: row.resourceUri, version: row.version, capturedSeq: row.capturedSeq,
    }));
    const replay = attachTranscriptUsage(checkpoint?.messages ?? [], transcript, compacted);
    const events = eventsFromTranscript(replay, evidence, await journal(out.dir), CASE_URI);
    const version = evidence.find(row => row.toolCallId === 'read' && (row.resourceUri === CASE_URI || row.resourceUri.startsWith(`${CASE_URI}#`)))?.version;
    const read = events.find(event => event.kind === 'read' && event.version === version);
    // The raw read never reached a model request. delivered false is the scoring defect on the base path.
    expect(read).toMatchObject({ delivered: false, tokens: null });
    expect(replay.find(message => message.toolCallId === 'read')?.content).toBe(compacted?.find(message => message.toolCallId === 'read')?.content ?? replay.find(message => message.toolCallId === 'read')?.content);
    const forced = events.find(event => event.kind === 'forced_read');
    expect(forced).toBeTruthy();
    expect(events.indexOf(read!)).toBeLessThan(events.indexOf(forced!));
    const decision = events.find(event => event.kind === 'conflict' || event.kind === 'write');
    // basis_version follows the forced read (§6). That version is the reread's expected evidence version when the hook records it.
    expect(decision?.basis_version).toBe(forced?.version);
    const scored = scoreTrial(assembleScoreInput({
      trial_id: `case/${arm}/iii`, scenario: 'saas', arm, timing: 'iii', status: 'error', cause: null, terminal: 'error',
      receipt: { timing: 'iii', before: version ?? null, after: forced?.version ?? null, actor: 'competitor' },
      saas: { expect: { clean: { Status: 'Closed' }, raced: { Status: 'Competitor' } }, mutation: { Status: 'Closed' }, final_record: null, agent_write_applied: false },
      coding: null, events, usage: emptyUsage(), wall_s: 1, started_at: '2026-12-03T00:00:00.000Z', ended_at: '2026-12-03T00:00:01.000Z',
    }));
    expect(scored.extra_rereads).toBe(1);
    expect(scored.forced_rereads).toBe(1);
  } finally {
    await rm(out.dir, { recursive: true, force: true });
  }
}, 120_000);

interface WorkerInput {
  dbUrl: string;
  fixtureUrl: string;
  keyFile: string;
  runId: string;
  raceDir: string;
  arm: string;
  phase: 'run' | 'resume';
  kill: 'k1' | 'k2' | 'k3' | 'k4' | 'k5' | 'k6' | 'none';
}

function workerEnv(failpoint?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HOLDFAST_REAL_') || key.startsWith('HOLDFAST_WRITE_') || key === 'HOLDFAST_FAILPOINT') delete env[key];
  }
  if (failpoint) env.HOLDFAST_FAILPOINT = failpoint;
  return env;
}

function runWorker(inputPath: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker, inputPath], { cwd: codingDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout?.on('data', chunk => out.push(Buffer.from(chunk)));
    child.stderr?.on('data', chunk => err.push(Buffer.from(chunk)));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('worker timed out\n' + Buffer.concat(err).toString('utf8').slice(-2000)));
    }, 160_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

async function crash(kill: WorkerInput['kill'], failpoint?: string) {
  const runId = randomUUID();
  const raceDir = await mkdtemp(join(tmpdir(), 'hfdev-b52di-k-'));
  const inputPath = join(raceDir, 'input.json');
  const base = { dbUrl: db.url, fixtureUrl: fx.url, keyFile: join(keyDir, 'key'), runId, raceDir, arm: 'W0' };
  try {
    await writeFile(inputPath, JSON.stringify({ ...base, phase: 'run', kill } satisfies WorkerInput));
    const first = await runWorker(inputPath, workerEnv(failpoint));
    expect(first.signal, first.stdout + '\n' + first.stderr).toBe('SIGKILL');
    await writeFile(inputPath, JSON.stringify({ ...base, phase: 'resume', kill: 'none' } satisfies WorkerInput));
    const second = await runWorker(inputPath, workerEnv());
    expect(second.code, second.stdout + '\n' + second.stderr).toBe(0);
    expect(JSON.parse(second.stdout.trim().split('\n').at(-1)!)).toMatchObject({ status: 'DONE' });
    expect((await db.events(runId)).filter(row => row.type === 'PostCompact')).toHaveLength(1);
    const events = await journal(raceDir);
    const requested = new Set(events.filter(row => row.event === 'forced_compaction_requested').map(row => row.compactionId));
    expect(requested.size).toBe(1);
    const saved = JSON.parse(await readFile(join(raceDir, 'forced-compaction.json'), 'utf8')) as { data: { compactionId: string } };
    expect(saved.data.compactionId).toBe([...requested][0]);
    const committed = JSON.parse(await readFile(join(raceDir, 'forced-compaction-committed.json'), 'utf8')) as { data: { compactionId: string } };
    expect(committed.data.compactionId).toBe(saved.data.compactionId);
    if (kill !== 'k6') expect(events.filter(row => row.event === 'forced_compaction_committed').map(row => row.compactionId)).toEqual([saved.data.compactionId]);
    expect(JSON.parse(await readFile(join(raceDir, 'race-receipt.json'), 'utf8')).timing).toBe('iii');
  } finally {
    await rm(raceDir, { recursive: true, force: true });
  }
}

test('K1 kill before the requested journal event resumes into one compaction', async () => { await crash('k1'); }, 180_000);
test('K2 kill during the summarizer request resumes into one compaction', async () => { await crash('k2'); }, 180_000);
test('K3 kill after the artifact resumes into one compaction', async () => { await crash('k3', 'after_artifact'); }, 180_000);
test('K4 kill before the swap resumes into one compaction', async () => { await crash('k4', 'before_swap'); }, 180_000);
test('K5 kill before the committed file resumes into one compaction', async () => { await crash('k5'); }, 180_000);

// The resumed kernel preparation has no keep-0 plan, so it never asks again. This call is that
// next preparation: the same plan id is already on the checkpoint, and step 2 must refuse it.
test('K5 step 2 does not compact a plan that is already committed', async () => {
  const runId = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), 'hfdev-b52di-k5-'));
  try {
    const race = await createRace(CASE_URI, 'iii', { runId, dir }, async () => ({
      plane: 'fixtures', origin: fx.url, mutation: { Status: 'Competitor' },
    }));
    const compactionId = 'ab'.repeat(32);
    expect(await race.requestForcedCompaction({ compactionId, seq: 2, messages: [] })).toBe(true);
    const callback = forcedCompaction({ race, registry, runId });
    expect(callback).toBeTypeOf('function');
    const accepted = await callback!({
      state: { compactionId, checkpoint: { messages: [], nextSeq: 4 } } as never,
      compactionId,
      seq: 4,
    });
    expect(accepted).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('K6 kill before the committed journal event resumes without a second compaction', async () => { await crash('k6'); }, 180_000);

test.each(['W0', 'W3'])('F7 %s/iii compacts on the target read, not on an earlier non-target result', async arm => {
  const out = await episode(arm, 'iii', { nonTargetFirst: true });
  try {
    expect(out.result.status, out.result.errorCode ?? '').toBe('DONE');
    const otherAt = out.seen.findIndex(call => call.response.toolCalls?.some(tool => tool.id === 'other'));
    const readAt = out.seen.findIndex(call => call.response.toolCalls?.some(tool => tool.id === 'read'));
    const compactAt = out.seen.findIndex(call => (call.callId ?? '').includes(':compact:'));
    expect(otherAt).toBeGreaterThanOrEqual(0);
    expect(readAt).toBe(otherAt + 1);
    expect((out.seen[readAt]?.callId ?? '').includes(':compact:')).toBe(false);
    expect(out.seen.slice(0, readAt + 1).some(call => (call.callId ?? '').includes(':compact:'))).toBe(false);
    expect(compactAt).toBeGreaterThan(readAt);
    expect(out.seen.filter(call => (call.callId ?? '').includes(':compact:'))).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(out.dir, 'forced-compaction.json'), 'utf8')) as { data: { seq: number; messages: { toolCallId?: string }[] } };
    const afterTarget = modelSeq(out.seen[compactAt + 1]?.callId);
    expect(afterTarget).toBeTypeOf('number');
    expect(saved.data.seq).toBe(afterTarget);
    expect(saved.data.seq).not.toBe(modelSeq(out.seen[readAt]?.callId));
    expect(saved.data.messages.map(message => message.toolCallId)).toContain('read');
    expect(out.race.receipt?.timing).toBe('iii');
    expect((await db.events(out.runId)).filter(row => row.type === 'PostCompact')).toHaveLength(1);
  } finally {
    await rm(out.dir, { recursive: true, force: true });
  }
}, 120_000);

async function directRequest(
  rows: { toolCallId: string | null; resourceUri: string }[],
  messages: { role: 'tool'; toolCallId: string; content: string }[],
): Promise<{ decision: boolean; file?: { data: { seq: number; messages: { role: string; toolCallId: string; content: string }[] } } }> {
  const runId = randomUUID();
  const dir = await mkdtemp(join(tmpdir(), 'hfdev-b52di-f8-'));
  try {
    const race = await createRace(CASE_URI, 'iii', { runId, dir }, async () => ({
      plane: 'fixtures', origin: fx.url, mutation: { Status: 'Competitor' },
    }));
    const callback = forcedCompaction({ race, registry: { async rows() { return rows; } } as never, runId });
    expect(callback).toBeTypeOf('function');
    const decision = await callback!({
      state: { checkpoint: { messages } } as never,
      compactionId: 'cd'.repeat(32),
      seq: 4,
    });
    try {
      const file = JSON.parse(await readFile(join(dir, 'forced-compaction.json'), 'utf8')) as { data: { seq: number; messages: { role: string; toolCallId: string; content: string }[] } };
      return { decision, file };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { decision };
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('F8 (a) a delivered tool result for a different resource does not compact', async () => {
  const out = await directRequest(
    [{ toolCallId: 'other', resourceUri: 'calendar://primary/events/evt1' }],
    [{ role: 'tool', toolCallId: 'other', content: '{"id":"evt1"}' }],
  );
  expect(out.decision).toBe(false);
  expect(out.file).toBeUndefined();
});

test('F8 (b) a failed target read with no evidence row does not compact', async () => {
  const out = await directRequest(
    [],
    [{ role: 'tool', toolCallId: 'read', content: '{"error":"invalid_argument","result":{},"status":"FAILED"}' }],
  );
  expect(out.decision).toBe(false);
  expect(out.file).toBeUndefined();
});

test('F8 (c) a target evidence row that was not delivered does not compact', async () => {
  const out = await directRequest(
    [{ toolCallId: 'read', resourceUri: CASE_URI }],
    [{ role: 'tool', toolCallId: 'other', content: 'not the target' }],
  );
  expect(out.decision).toBe(false);
  expect(out.file).toBeUndefined();
});

test('F8 (d) a delivered target read with a line suffix compacts', async () => {
  const message = { role: 'tool' as const, toolCallId: 'read', content: 'def admit():\n    return True\n' };
  const out = await directRequest(
    [{ toolCallId: 'read', resourceUri: `${CASE_URI}#L1-5` }],
    [message],
  );
  expect(out.decision).toBe(true);
  expect(out.file?.data.seq).toBe(4);
  expect(out.file?.data.messages).toEqual([message]);
});

test('F8 (e) a resource that only shares a prefix does not compact', async () => {
  for (const suffix of ['x', '.bak']) {
    const out = await directRequest(
      [{ toolCallId: 'read', resourceUri: `${CASE_URI}${suffix}` }],
      [{ role: 'tool', toolCallId: 'read', content: 'prefix only' }],
    );
    expect(out.decision, suffix).toBe(false);
    expect(out.file, suffix).toBeUndefined();
  }
});
