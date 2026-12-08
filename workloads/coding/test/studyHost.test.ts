import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { mapOutcome } from '../study/approvalLoop.js';
import { settleCodingRun } from '../study/codingTrial.js';
import { selectFinishVerification, type VerifyRow } from '../study/finishVerify.js';
import { publishHostFiles } from '../study/publish.js';
import { pauseAction } from '../study/saasPolicy.js';
import { assembleScoreInput, emptyUsage, finalHasSuffix, sha256Text, usageFromCheckpoint } from '../study/score.js';
import { parseTrialSpec } from '../study/spec.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const suffix = JSON.parse(readFileSync(join(root, 'bench/write-staleness/coding-tasks.json'), 'utf8')).suffix as string;
const checker = join(root, 'bench/write-staleness/check_runs.py');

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

const codingSpec = {
  trial_id: 'window-admission/W3/ii',
  scenario: 'coding',
  task: 'window-admission',
  arm: 'W3',
  timing: 'ii',
  run_id: '11111111-1111-4111-8111-111111111111',
  trial_dir: '/tmp/hfdev-b52d-trial',
  profile_path: '/tmp/W3.json',
  profile_sha256: 'ab'.repeat(32),
  model: {
    kind: 'scripted',
    route: 'scripted',
    base_url: 'http://127.0.0.1:18000/v1',
    model: 'keel-local',
    token_file: null,
    temperature: 0,
    seed: 0,
    script: '/tmp/script.json',
  },
  budget: { model_calls: 60, tool_calls: 120 },
  saas: null,
  coding: {
    task_id: 'window-admission',
    path: 'limiter.py',
    suffix,
    original_sha256: 'cd'.repeat(32),
    workspace_id: 'aa'.repeat(16),
    tenant: 'write-staleness',
    run_id: '11111111-1111-4111-8111-111111111111',
    mode: 'plain',
    socket: '/tmp/runner.sock',
    runner_json: '/tmp/runner.json',
    fixtures: '/tmp/forge-fixtures.json',
    private_tests: '/tmp/tests/window-admission',
    database_name: 'hfdev-b5-2d-code-aaaaaaaaaaaa',
  },
  gate: { file: '/tmp/gate', before: 'before-model' },
};

function verifyOp(operationId: string): { operationId: string; status: string } {
  return { operationId, status: 'SUCCEEDED' };
}

function finishMessages(ids: readonly string[]): { role: string; content?: string; toolCallId?: string; toolCalls?: { id: string; name: string; args: Record<string, never> }[] }[] {
  return ids.flatMap(id => [
    { role: 'assistant', toolCalls: [{ id, name: 'finish', args: {} }] },
    { role: 'tool', toolCallId: id, content: JSON.stringify({ verification: { operationId: id === 'f1' ? 'op-early' : 'op-late', status: 'SUCCEEDED' } }) },
  ]);
}

test('pauseAction resumes an approval, refuses a guard ask, and leaves every other pause unreconciled', () => {
  expect(pauseAction('approval')).toBe('resume');
  expect(pauseAction('guard_ask')).toBe('refuse');
  expect(pauseAction('subagent')).toBe('unreconciled');
  expect(pauseAction('other')).toBe('unreconciled');
  expect(pauseAction(null)).toBe('unreconciled');
});

test('two finish calls with the rows returned in reverse order select the last finish', () => {
  const messages = finishMessages(['f1', 'f2']);
  // Call order is early then late. Reverse order puts the later verify row first.
  const reversed: VerifyRow[] = [
    { op: verifyOp('op-late'), args: { target: true } },
    { op: verifyOp('op-early'), args: { target: true } },
  ];
  // The previous host took rows[0]. That only agrees with the last finish when the
  // query happens to return it first, so the same rows oldest-first must still select op-late.
  const oldestFirst: VerifyRow[] = [reversed[1]!, reversed[0]!];
  expect((selectFinishVerification(messages, reversed) as { operationId: string } | null)?.operationId).toBe('op-late');
  expect((selectFinishVerification(messages, oldestFirst) as { operationId: string } | null)?.operationId).toBe('op-late');
  expect(selectFinishVerification(messages, [{ op: verifyOp('op-late'), args: { target: false } }])).toBeNull();
  expect(selectFinishVerification([{ role: 'assistant', content: 'no finish' }], oldestFirst)).toBeNull();
  expect(selectFinishVerification(messages, [{ op: verifyOp('op-other'), args: { target: true } }])).toBeNull();
  const source = readFileSync(join(root, 'workloads/coding/study/codingTrial.ts'), 'utf8');
  expect(source).toContain('selectFinishVerification');
  expect(source).not.toContain('verifyRows.rows[0]');
});

test('parseTrialSpec rejects a coding database_name outside the per-trial container form', () => {
  expect(() => parseTrialSpec({
    ...codingSpec,
    coding: { ...codingSpec.coding, database_name: 'nope' },
  })).toThrow(/invalid trial spec/);
  const { database_name: present, ...withoutName } = codingSpec.coding;
  expect(present).toBe('hfdev-b5-2d-code-aaaaaaaaaaaa');
  expect(() => parseTrialSpec({ ...codingSpec, coding: withoutName })).toThrow(/database_name/);
});

test('parseTrialSpec accepts a coding spec and rejects a run id the kernel cannot enroll', () => {
  const parsed = parseTrialSpec(codingSpec);
  expect(parsed.coding?.path).toBe('limiter.py');
  expect(parsed.coding?.run_id).toBe(codingSpec.run_id);
  expect(parsed.coding?.database_name).toBe('hfdev-b5-2d-code-aaaaaaaaaaaa');
  expect(parsed.model.script).toBe('/tmp/script.json');
  expect(parsed.gate).toEqual({ file: '/tmp/gate', before: 'before-model' });
  expect(parsed.budget).toEqual({ model_calls: 60, tool_calls: 120 });
  expect(() => parseTrialSpec({ ...codingSpec, trial_id: '' })).toThrow(/invalid trial spec/);
  expect(() => parseTrialSpec({
    ...codingSpec,
    model: { ...codingSpec.model, kind: 'scripted', script: null },
  })).toThrow(/script/);
  expect(() => parseTrialSpec({
    ...codingSpec,
    coding: { ...codingSpec.coding, run_id: 'a'.repeat(32) },
    run_id: 'a'.repeat(32),
  })).toThrow(/uuid/i);
});

test('assembleScoreInput hashes the final file and keeps write basis versions', () => {
  const content = 'def admit(window):\n    return True\n' + suffix;
  const before = 'a'.repeat(64);
  const after = sha256Text('original' + suffix);
  const input = assembleScoreInput({
    trial_id: 'window-admission/W3/ii',
    scenario: 'coding',
    arm: 'W3',
    timing: 'ii',
    status: 'completed',
    cause: null,
    terminal: 'finish',
    receipt: { timing: 'ii', before, after, actor: 'competitor' },
    saas: null,
    coding: {
      verification: 'passed',
      suffix,
      original_sha256: before,
      final_content: content,
      agent_patch_applied: true,
    },
    events: [
      { seq: 1, kind: 'read', target: true, version: before },
      { seq: 2, kind: 'competitor', target: true, version: after },
      { seq: 3, kind: 'conflict', target: true, basis_version: before, applied: false, model_call: 2 },
      { seq: 4, kind: 'read', target: true, version: after, model_call: 3 },
      { seq: 5, kind: 'write', target: true, basis_version: after, applied: true, model_call: 4 },
    ],
    usage: { model_calls: 4, tool_calls: 5, prompt_tokens: 20, completion_tokens: 6 },
    wall_s: 1.25,
    started_at: '2026-12-03T00:00:00.000Z',
    ended_at: '2026-12-03T00:00:01.250Z',
  });
  expect(input.coding?.final_has_suffix).toBe(true);
  expect(input.coding?.final_sha256).toBe(createHash('sha256').update(content).digest('hex'));
  expect(input.coding).not.toHaveProperty('final_content');
  expect(input.events.map(event => event.basis_version)).toEqual([null, null, before, null, after]);
  expect(input.events.every(event => Object.hasOwn(event, 'tokens') && Object.hasOwn(event, 'applied'))).toBe(true);
  expect(finalHasSuffix(content, suffix)).toBe(true);
  expect(finalHasSuffix('def admit(window):\n    return True\n', suffix)).toBe(false);
  const scored = scoreTrial(input);
  expect(scored.boundary_reached).toBe(true);
  expect(scored.correct).toBe(true);
  expect(scored.stale_write_effective).toBe(false);
  expect(scored.conflict_behavior).toBe('reread_redo');
  expect(scored.extra_rereads).toBe(1);
});

test('a SIGTERM blank counts tool results that exist only in the forced compaction', async () => {
  const trialDir = await mkdtemp(join(tmpdir(), 'hfdev-b52di-blank-'));
  try {
    const transcript = [
      { kind: 'response', call_id: 's:1', toolCalls: [{ id: 'read', name: 'salesforce.query', args: { soql: 'SELECT Status FROM Case WHERE Id = \'500\'' } }], usage: { input: 4, output: 1 } },
    ];
    await writeFile(join(trialDir, 'transcript.jsonl'), transcript.map(row => JSON.stringify(row)).join('\n') + '\n');
    const score = assembleScoreInput({
      trial_id: 'write-02/W0/iii', scenario: 'saas', arm: 'W0', timing: 'iii',
      status: 'error', cause: 'trial host received SIGTERM', terminal: 'timeout', receipt: null,
      saas: { expect: { clean: { Status: 'Closed' }, raced: { Status: 'Open' } }, mutation: { Status: 'Closed' }, final_record: null, agent_write_applied: false },
      coding: null, events: [], usage: emptyUsage(), wall_s: 1,
      started_at: '2026-12-03T00:00:00.000Z', ended_at: '2026-12-03T00:00:01.000Z',
    });
    await publishHostFiles(trialDir, score, {
      trial_id: 'write-02/W0/iii', session_id: null, status: 'error', cause: 'trial host received SIGTERM',
      terminal: 'timeout', released: null, score_input: 'score-input.json',
    }, [{ role: 'tool', toolCallId: 'read', content: '{"records":[{"Status":"New"}]}' }]);
    const written = JSON.parse(await readFile(join(trialDir, 'score-input.json'), 'utf8')) as { usage: { tool_calls: number } };
    expect(written.usage.tool_calls).toBe(1);
  } finally {
    await rm(trialDir, { recursive: true, force: true });
  }
});

function runningCheckpoint(): Record<string, unknown> {
  return {
    used: { modelCalls: 27, toolCalls: 4 },
    deliveries: [{ accounting: { usage: { input: 100, output: 20 } } }],
  };
}

function finishedCheckpoint(result: { status: string; errorCode?: string }): Record<string, unknown> {
  return {
    used: { modelCalls: 28, toolCalls: 5 },
    deliveries: [
      { accounting: { usage: { input: 100, output: 20 } } },
      { accounting: { usage: { input: 11, output: 3 } } },
    ],
    result,
  };
}

async function backgroundWins(result: { status: string; errorCode?: string }): Promise<{
  status: string | undefined;
  errorCode: string | undefined;
  checkpoint: Record<string, unknown> | null;
  resumes: number;
  final: Record<string, unknown>;
}> {
  let resumes = 0;
  let reads = 0;
  const final = finishedCheckpoint(result);
  const settled = await settleCodingRun({
    outcome: { status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' },
    budget: { tool_calls: 4, model_calls: 8 },
    sigterm: () => false,
    now: () => 0,
    sleep: async () => undefined,
    resume: async () => {
      resumes += 1;
      if (resumes > 1) throw new Error('resumed while the background drive was running');
      return { status: 409, async text() { return '{"error":"RUN_BUSY"}'; } };
    },
    // The first two reads are the 409 re-read and the host's checkpoint read on the
    // unfixed path. A later read is the stored result after the drive finishes.
    readCheckpoint: async () => {
      reads += 1;
      return reads <= 2 ? runningCheckpoint() : final;
    },
  });
  return { ...settled, resumes, final };
}

test('H1 a 409 lost to the background drive publishes the final checkpoint', async () => {
  const raced = await backgroundWins({ status: 'DONE' });
  expect(raced.resumes).toBe(1);
  expect(raced.status).toBe('DONE');
  const usage = usageFromCheckpoint(raced.checkpoint);
  expect(usage).toEqual(usageFromCheckpoint(raced.final));
  expect(usage).toEqual({ model_calls: 28, tool_calls: 5, prompt_tokens: 111, completion_tokens: 23 });
  const mapped = mapOutcome({ budget: { model_calls: 60 } }, raced.status, raced.errorCode, false, raced.checkpoint);
  expect(mapped).toEqual({ status: 'completed', terminal: 'finish', cause: null, exit: 0 });
  expect(mapped.cause).not.toBe('FAILED');
});

test('H2 a real model failure after the 409 race keeps MODEL_ERROR', async () => {
  const raced = await backgroundWins({ status: 'FAILED', errorCode: 'MODEL_ERROR' });
  expect(raced.status).toBe('FAILED');
  expect(raced.errorCode).toBe('MODEL_ERROR');
  const mapped = mapOutcome({ budget: { model_calls: 60 } }, raced.status, raced.errorCode, false, raced.checkpoint);
  expect(mapped).toEqual({ status: 'error', terminal: 'error', cause: 'MODEL_ERROR', exit: 0 });
});
