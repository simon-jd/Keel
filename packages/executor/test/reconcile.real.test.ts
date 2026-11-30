import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const real = test.skipIf(process.env.HOLDFAST_REAL_RUNNER !== '1');
const execute = promisify(execFile);

interface Evidence {
  operation_id: string;
  attempts: string[];
  effect_lines: string[];
  outcome: 'receipt' | 'resent' | 'manual';
  reason?: string;
  before: { local: string; runner: string | null; start_intent: boolean; dispatched: boolean };
  starts: {
    operationId: string; argsSha256: string; canonicalArgs: string; deadlineMs: number;
    expectedRevision: number
  }[];
  first_terminal?: { status: string; result: { never_started?: boolean }; receiptRef: string };
  repeat_starts: number;
  checkpoint: { status: string; result: { status: string; errorCode: string } };
  events: { type: string; reason?: string }[];
}
interface Explanation {
  outcome: string;
  reason?: string;
  timeline: { plane: string; at: string; event: string; detail: unknown }[];
}

// Each case gets a fresh workspace, action and actual CLI transcript. The controller
// keeps its private recovery journal outside this disposable export directory.
async function trial(name: string): Promise<{ row: Evidence; explain: Explanation }> {
  const dir = await mkdtemp(join(tmpdir(), 'hf-b12-case-'));
  try {
    await execute(
      '/usr/bin/python3', ['-I', 'bench/cross-plane-faults/run_matrix.py', '--test-case', name, '--out', dir],
      { cwd: root, timeout: 300_000 });
    const row = JSON.parse(await readFile(join(dir, 'trial.json'), 'utf8')) as Evidence;
    expect(row.operation_id).toMatch(/^[a-f0-9]{64}$/);
    const explain =
      JSON.parse(await readFile(join(dir, 'explain', row.operation_id + '.json'), 'utf8')) as Explanation;
    return { row, explain };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

real('reconcile resolves PENDING via inspect', async () => {
  const { row } = await trial('lost-reply');
  expect(['PENDING', 'UNKNOWN']).toContain(row.before.local);
  expect(row.before.runner).toBe('SUCCEEDED');
  expect(row.starts.map(s => s.operationId)).toEqual([row.operation_id]);
  expect(row.outcome).toBe('receipt');
  expect(row.effect_lines).toEqual([row.operation_id]);
}, 330_000);

real('an id the runner has no record of is re-sent with the same id', async () => {
  const { row } = await trial('lost-request');
  expect(row.before.runner).toBeNull();
  expect(row.attempts).toEqual([row.operation_id]);
  expect(row.starts).toHaveLength(2);
  expect(row.starts[0]).toMatchObject({
    operationId: row.operation_id,
    expectedRevision: 1,
    argsSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
  });
  expect(row.starts[1]).toEqual(row.starts[0]);
  expect(row.outcome).toBe('resent');
  expect(row.effect_lines).toEqual([row.operation_id]);
}, 330_000);

real(
  'an operation the runner proved never started is re-sent under a new attempt id and the attempt chain is recorded',
  async () => {
    const { row } = await trial('after-prepared');
    expect(row.before).toMatchObject({ runner: 'PREPARED', dispatched: false, start_intent: false });
    expect(row.first_terminal)
      .toMatchObject({ status: 'CANCELLED', result: { never_started: true }, receiptRef: expect.any(String) });
    expect(row.attempts).toEqual([row.operation_id, row.operation_id + '-a2']);
    expect(row.effect_lines).toEqual([row.operation_id + '-a2']);
    expect(row.repeat_starts).toBe(0);
    expect(row.outcome).toBe('resent');
  },
  330_000);

real(
  "an operation the runner itself reports as UNKNOWN pauses the session in WAITING_APPROVAL with the runner's reason",
  async () => {
    const { row } = await trial('after-start-intent');
    expect(row.before.start_intent).toBe(true);
    expect(row.outcome).toBe('manual');
    expect(row.reason).toBeTruthy();
    expect(row.checkpoint).toMatchObject({
      status: 'NEEDS_APPROVAL',
      result: { status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' }
    });
    expect(row.events.filter(e => e.type === 'reconciliation')).toEqual([expect.objectContaining(
      { reason: row.reason })]);
    expect(row.events.at(-1)?.type).toBe('waiting_approval');
    expect(row.effect_lines).toEqual([]);
  },
  330_000);

real(
  "explain joins the action, its run_events and the runner's InspectOperation into one timeline", async () => {
    const { row, explain } = await trial('explain-unknown');
    expect(explain.outcome).toBe('manual');
    expect(explain.reason).toBe(row.reason);
    expect(explain.timeline).toEqual(expect.arrayContaining([
      expect.objectContaining({ plane: 'harness', event: 'attempt_reserved' }),
      expect.objectContaining({ plane: 'harness', event: 'reconciliation' }),
      expect.objectContaining({
        plane: 'runner',
        detail: expect.objectContaining({ operationId: row.operation_id, status: 'UNKNOWN' })
      }),
    ]));
    const times = explain.timeline.map(e => Date.parse(e.at));
    expect(times.every(Number.isFinite)).toBe(true);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  }, 330_000);
