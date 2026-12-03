import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface FixtureId { task_id: string; split: 'dev' | 'heldout' }
interface Trace extends FixtureId {
  status: 'not_run' | 'running' | 'error' | 'completed';
  stage?: string;
  error?: { stage: string; code: string; message: string };
  cleanup_error?: { stage: string; code: string; message: string };
  run_id?: string;
  workspace?: string;
  original?: unknown;
  apply_patch?: unknown;
  reference?: unknown;
  result?: { requalified: boolean } & Record<string, unknown>;
}

async function writeJson(path: string, value: unknown, mode: number) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

// A trace belongs to a single entry in the pinned manifest, including tasks the runner never reached.
export class ForgeEvidence {
  readonly traces: Trace[];
  readonly checks: ({ task_id: string; check: string } & Record<string, unknown>)[] = [];
  readonly checkTraces: unknown[] = [];
  readonly longOutput: ({ task_id: string } & Record<string, unknown>)[] = [];

  constructor(tasks: FixtureId[], private readonly devIds: string[], private readonly pins: Record<string, unknown>,
              private readonly record: string, private readonly directories: string[]) {
    if (tasks.length !== 30 || new Set(tasks.map(t => t.task_id)).size !== 30 ||
        tasks.filter(t => t.split === 'dev').length !== 10 || tasks.filter(t => t.split === 'heldout').length !== 20 ||
        new Set(devIds).size !== 2 || !devIds.every(id => tasks.some(t => t.task_id === id && t.split === 'dev'))) {
      throw new Error('invalid Forge evidence manifest');
    }
    this.traces = tasks.map(({ task_id, split }) => ({ task_id, split, status: 'not_run' }));
  }

  private summary() {
    const rows = this.traces.flatMap(t => t.status === 'completed' && t.result
      ? [{ ...t.result, task_id: t.task_id, split: t.split }] : []);
    const passed = rows.filter(r => r.requalified);
    const tally = (split: FixtureId['split']) => `${passed.filter(t => t.split === split).length}/${this.traces.filter(t => t.split === split).length}`;
    const result = { tasks: this.traces.length, requalified: passed.length, dev: tally('dev'), heldout: tally('heldout') };
    return { rows, result };
  }

  async checkpoint() {
    const { rows, result } = this.summary();
    const counts = { completed: 0, error: 0, running: 0, not_run: 0 };
    for (const t of this.traces) counts[t.status]++;
    const traces = this.traces.map(({ result: outcome, ...trace }) => ({ ...trace, requalified: outcome?.requalified ?? false }));
    await mkdir(dirname(this.record), { recursive: true, mode: 0o700 });
    await writeJson(this.record, { pins: this.pins, coverage: { ...result, ...counts },
      evidence: { three_checks: this.checks, requalification: rows },
      complete: { three_checks: this.checkTraces, requalification: traces, long_output: this.longOutput } }, 0o600);
  }

  async finish() {
    await this.checkpoint();
    const { rows, result } = this.summary();
    const checks = ['reference_patch', 'broken_line', 'deleted_test'];
    const devComplete = this.checks.length === 6 && this.longOutput.length === 2 && this.devIds.every(id =>
      this.longOutput.some(row => row.task_id === id) &&
      checks.every(check => this.checks.some(row => row.task_id === id && row.check === check)));
    if (rows.length !== this.traces.length || !devComplete) return false;

    const header = { schema: 1, generated_at: new Date().toISOString(), ...this.pins };
    for (const dir of this.directories) {
      await mkdir(dir, { recursive: true });
      await writeJson(join(dir, 'three-checks.json'), { ...header, cases: this.checks }, 0o644);
      await writeJson(join(dir, 'requalification.json'), { ...header, result, tasks: rows }, 0o644);
    }
    return true;
  }
}
