import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { ForgeEvidence, type FixtureId } from './forgeEvidence.js';

const tasks: FixtureId[] = Array.from({ length: 30 }, (_, i) => ({ task_id: 'fixture-' + i, split: i < 10 ? 'dev' : 'heldout' }));
const devIds = tasks.slice(0, 2).map(t => t.task_id);

test('checks the complete configured split and unique task ids before starting an attempt', () => {
  const duplicate = [tasks[0]!, ...tasks.slice(0, 9), ...tasks.slice(10)];
  const wrongSplit = tasks.map((t, i) => i === 10 ? { ...t, split: 'dev' as const } : t);
  for (const bad of [tasks.slice(1), duplicate, wrongSplit]) {
    expect(() => new ForgeEvidence(bad, devIds, {}, '', [])).toThrow(/manifest/);
  }
});

test('an error on the second task preserves completed evidence and the full attempt denominator', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'holdfast-fixture-evidence-'));
  try {
    const publicDir = join(dir, 'published');
    const previous = new ForgeEvidence(tasks, devIds, {}, join(dir, 'complete.json'), [publicDir]);
    for (const task_id of devIds) {
      for (const check of ['reference_patch', 'broken_line', 'deleted_test']) previous.checks.push({ task_id, check });
      previous.longOutput.push({ task_id });
    }
    for (const trace of previous.traces) {
      trace.status = 'completed';
      trace.result = { task_id: trace.task_id, split: trace.split, requalified: true };
    }
    expect(await previous.finish()).toBe(true);
    const published = () => Promise.all(['requalification.json', 'three-checks.json'].map(name => readFile(join(publicDir, name), 'utf8')));
    const before = await published();
    expect(JSON.parse(before[0]!).result).toEqual({ tasks: 30, requalified: 30, dev: '10/10', heldout: '20/20' });

    const path = join(dir, 'interrupted.json');
    const attempt = new ForgeEvidence(tasks, devIds, {}, path, [publicDir]);
    attempt.checks.push(...previous.checks);
    attempt.longOutput.push(...previous.longOutput);
    Object.assign(attempt.traces[0]!, previous.traces[0]);
    const second = attempt.traces[1]!;
    Object.assign(second, { status: 'running', original: { operation: { operation_id: 'original-2' }, verdict: 'failed' } });
    second.stage = 'apply_patch';
    await attempt.checkpoint();
    expect(JSON.parse(await readFile(path, 'utf8')).coverage).toMatchObject({ running: 1, not_run: 28, dev: '1/10' });
    second.status = 'error';
    second.error = { stage: second.stage, code: 'conflict', message: 'revision conflict' };
    expect(await attempt.finish()).toBe(false);
    expect(await published()).toEqual(before);
    const record = JSON.parse(await readFile(path, 'utf8'));
    expect(record.coverage).toEqual({ tasks: 30, requalified: 1, dev: '1/10', heldout: '0/20', completed: 1, error: 1, running: 0, not_run: 28 });
    expect(record.complete.requalification[1]).toMatchObject({ task_id: tasks[1]!.task_id, error: second.error, original: second.original });
    expect(record.complete.requalification.slice(2).every((r: { status: string }) => r.status === 'not_run')).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// B32-R3-1 (codex/reviews/B3.2-r3.md, r4): the two publication guards of finish().
function completeAttempt(dir: string, publicDir: string, name: string) {
  const attempt = new ForgeEvidence(tasks, devIds, {}, join(dir, name), [publicDir]);
  for (const task_id of devIds) {
    for (const check of ['reference_patch', 'broken_line', 'deleted_test']) attempt.checks.push({ task_id, check });
    attempt.longOutput.push({ task_id });
  }
  for (const trace of attempt.traces) {
    trace.status = 'completed';
    trace.result = { task_id: trace.task_id, split: trace.split, requalified: true };
  }
  return attempt;
}

test('all 30 traces complete but five check records or one long-output record publish nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'holdfast-fixture-evidence-'));
  try {
    const publicDir = join(dir, 'published');
    expect(await completeAttempt(dir, publicDir, 'baseline.json').finish()).toBe(true);
    const published = () => Promise.all(['requalification.json', 'three-checks.json'].map(name => readFile(join(publicDir, name), 'utf8')));
    const before = await published();

    const fiveChecks = completeAttempt(dir, publicDir, 'five-checks.json');
    fiveChecks.checks.pop();
    expect(fiveChecks.checks).toHaveLength(5);
    expect(await fiveChecks.finish()).toBe(false);
    expect(await published()).toEqual(before);

    const oneLongOutput = completeAttempt(dir, publicDir, 'one-long-output.json');
    oneLongOutput.longOutput.pop();
    expect(oneLongOutput.longOutput).toHaveLength(1);
    expect(await oneLongOutput.finish()).toBe(false);
    expect(await published()).toEqual(before);

    for (const name of ['five-checks.json', 'one-long-output.json']) {
      expect(JSON.parse(await readFile(join(dir, name), 'utf8')).coverage).toMatchObject({ tasks: 30, completed: 30, error: 0 });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a trace with a result but status error from cleanup publishes nothing and counts one error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'holdfast-fixture-evidence-'));
  try {
    const publicDir = join(dir, 'published');
    const attempt = completeAttempt(dir, publicDir, 'cleanup-error.json');
    const failed = attempt.traces[12]!;
    failed.status = 'error';
    failed.cleanup_error = { stage: 'release', code: 'unavailable', message: 'release failed after the check' };
    expect(failed.result).toMatchObject({ requalified: true });
    expect(await attempt.finish()).toBe(false);
    await expect(readFile(join(publicDir, 'requalification.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(publicDir, 'three-checks.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const record = JSON.parse(await readFile(join(dir, 'cleanup-error.json'), 'utf8'));
    expect(record.coverage).toMatchObject({ tasks: 30, completed: 29, error: 1, running: 0, not_run: 0, requalified: 29 });
    expect(record.complete.requalification[12]).toMatchObject({ task_id: failed.task_id, status: 'error', cleanup_error: failed.cleanup_error });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
