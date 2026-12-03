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
