import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { COMPACTION_MEDIA_TYPE, modelWindow } from '../src/compact.js';

// The tail shape of compact-tail-worker.ts: five 22,000-character turns (about 6,286 tokens each at 3.5 characters per
// token) exceed window - reserve on their own, so the largest number of newest complete segments that can fit is four.
// Loop: the ledger exchange and five turns (six complete segments). Step: also the client's echo exchange (seven).
const LIMITS = modelWindow('local')!;
const ROOM = LIMITS.window - LIMITS.reserve;
const TAIL_SLACK = 32;
const PAD_CHARS = 22_000;
const KEEP = 4;
const COMPLETE = { loop: 6, step: 7 } as const;
type Tail = { n: number; k: number; verbatim: boolean; tokens: number; compactionId: string };

const KINDS = ['loop', 'step'] as const;
const MODES = ['compact'] as const;
const NAMES = ['after_summary', 'after_artifact', 'before_swap'] as const;
type Kind = (typeof KINDS)[number];
type Mode = (typeof MODES)[number];
type Name = (typeof NAMES)[number];
type Child = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };
type Snapshot = {
  status: string;
  budget: unknown;
  steps: { seq: number; kind: string; payload_json: unknown; status: string }[];
  actions: { action_key: string; tool: string; args_hash: string; status: string; result_json: unknown }[];
  events: { seq: string; type: string; payload_json: unknown }[];
  budgetRow?: { limit_json: unknown; used_json: unknown; reserved_json: unknown };
  artifacts: { sha256: string; tenant_id: string }[];
  effects: { action_key: string; n: number }[];
};
type Observation = {
  kind: Kind; mode: Mode; name: Name; signal: string | null; exitCode: number | null; failpointLine: string | null;
  budgetMatchesP: boolean; compactionRows: number; artifactShas: string[]; recoveryMs: number | null;
  pair: boolean; compactionId: string | null; budgetMatchesC: boolean; duplicateSideEffects: number;
  resumeStatus: string | null; resumeErrorCode: string | null; resumeCode: number | null; autoRecovered: boolean;
  keep: number | null; keptTokens: number | null;
};

const cases: Observation[] = [];
const worker = fileURLToPath(new URL('./compact-tail-worker.ts', import.meta.url));
const cwd = fileURLToPath(new URL('../../runtime/', import.meta.url));
let db: Awaited<ReturnType<typeof harnessDatabase>>;

function spawnChild(runId: string, kind: Kind, mode: Mode, role: 'seed' | 'crash' | 'resume', failpoint?: Name): Promise<Child> {
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_DATABASE_URL: db.url, TEST_RUN_ID: runId, COMPACT_ROLE: role, COMPACT_KIND: kind, COMPACT_MODE: mode };
  delete env.HOLDFAST_FAILPOINT;
  if (failpoint) env.HOLDFAST_FAILPOINT = failpoint;
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx', worker], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    };
    child.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 60_000);
    child.on('close', finish);
  });
}

function line(stdout: string, prefix: string): string | null {
  const lines = stdout.split('\n').map(item => item.trim()).filter(item => item.startsWith(prefix));
  return lines.at(-1) ?? null;
}

function tailOf(stdout: string): Tail | null {
  const found = line(stdout, 'TAIL ');
  return found ? JSON.parse(found.slice('TAIL '.length)) as Tail : null;
}

async function snapshot(runId: string): Promise<Snapshot> {
  const runs = (await db.client.query<{ status: string; budget_json: unknown }>('SELECT status, budget_json FROM runs WHERE id=$1', [runId])).rows[0];
  if (!runs) throw new Error('missing run');
  const steps = (await db.client.query<Snapshot['steps'][number]>('SELECT seq, kind, payload_json, status FROM steps WHERE run_id=$1 ORDER BY seq', [runId])).rows;
  const actions = (await db.client.query<Snapshot['actions'][number]>('SELECT action_key, tool, args_hash, status, result_json FROM actions WHERE run_id=$1 ORDER BY action_key', [runId])).rows;
  const events = (await db.client.query<Snapshot['events'][number]>('SELECT seq::text, type, payload_json FROM run_events WHERE run_id=$1 ORDER BY seq', [runId])).rows;
  const budgetRow = (await db.client.query<NonNullable<Snapshot['budgetRow']>>('SELECT limit_json, used_json, reserved_json FROM run_budgets WHERE run_id=$1', [runId])).rows[0];
  const artifacts = (await db.client.query<Snapshot['artifacts'][number]>('SELECT sha256, tenant_id FROM run_artifacts WHERE run_id=$1 ORDER BY sha256', [runId])).rows;
  const effects = (await db.client.query<Snapshot['effects'][number]>('SELECT action_key, n FROM effect_counter WHERE action_key LIKE $1 ORDER BY action_key', [`${runId}:%`])).rows;
  return { status: runs.status, budget: runs.budget_json, steps, actions, events, ...(budgetRow ? { budgetRow } : {}), artifacts, effects };
}

async function restore(runId: string, saved: Snapshot): Promise<void> {
  await db.client.query('BEGIN');
  try {
    await db.client.query('UPDATE runs SET status=$2, budget_json=$3::jsonb WHERE id=$1', [runId, saved.status, JSON.stringify(saved.budget)]);
    await db.client.query('DELETE FROM steps WHERE run_id=$1', [runId]);
    for (const step of saved.steps) await db.client.query('INSERT INTO steps (run_id, seq, kind, payload_json, status) VALUES ($1,$2,$3,$4::jsonb,$5)', [runId, step.seq, step.kind, JSON.stringify(step.payload_json), step.status]);
    await db.client.query('DELETE FROM actions WHERE run_id=$1', [runId]);
    for (const action of saved.actions) await db.client.query('INSERT INTO actions (action_key, run_id, tool, args_hash, status, result_json) VALUES ($1,$2,$3,$4,$5,$6::jsonb)', [action.action_key, runId, action.tool, action.args_hash, action.status, JSON.stringify(action.result_json)]);
    await db.client.query('DELETE FROM run_events WHERE run_id=$1', [runId]);
    for (const event of saved.events) await db.client.query('INSERT INTO run_events (run_id, seq, type, payload_json) VALUES ($1,$2,$3,$4::jsonb)', [runId, event.seq, event.type, JSON.stringify(event.payload_json)]);
    await db.client.query('DELETE FROM run_budgets WHERE run_id=$1', [runId]);
    if (saved.budgetRow) await db.client.query('INSERT INTO run_budgets (run_id, limit_json, used_json, reserved_json) VALUES ($1,$2::jsonb,$3::jsonb,$4::jsonb)', [runId, JSON.stringify(saved.budgetRow.limit_json), JSON.stringify(saved.budgetRow.used_json), JSON.stringify(saved.budgetRow.reserved_json)]);
    await db.client.query('DELETE FROM run_artifacts WHERE run_id=$1', [runId]);
    for (const artifact of saved.artifacts) await db.client.query('INSERT INTO run_artifacts (run_id, sha256, tenant_id) VALUES ($1,$2,$3)', [runId, artifact.sha256, artifact.tenant_id]);
    await db.client.query('DELETE FROM effect_counter WHERE action_key LIKE $1', [`${runId}:%`]);
    for (const effect of saved.effects) await db.client.query('INSERT INTO effect_counter (action_key, n) VALUES ($1,$2)', [effect.action_key, effect.n]);
    await db.client.query('COMMIT');
  } catch (error) {
    await db.client.query('ROLLBACK');
    throw error;
  }
}

async function waitUnlocked(runId: string): Promise<void> {
  const started = Date.now();
  for (;;) {
    const locked = (await db.client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [runId])).rows[0]?.locked;
    if (locked) {
      await db.client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [runId]);
      return;
    }
    if (Date.now() - started > 5_000) throw new Error('advisory lock held');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function compactionArtifacts(runId: string): Promise<string[]> {
  const rows = await db.client.query<{ sha256: string }>('SELECT r.sha256 FROM run_artifacts r JOIN artifacts a ON a.sha256 = r.sha256 WHERE r.run_id=$1 AND a.media_type=$2 ORDER BY r.sha256', [runId, COMPACTION_MEDIA_TYPE]);
  return rows.rows.map(row => row.sha256);
}

function pairs(types: string[]): boolean {
  const compact = types.filter(type => type === 'PreCompact' || type === 'PostCompact');
  if (compact.length !== 2) return false;
  const index = types.indexOf('PreCompact');
  return index >= 0 && types[index + 1] === 'PostCompact' && types.indexOf('PreCompact', index + 1) === -1;
}

beforeAll(async () => { db = await harnessDatabase('context-compact-tail-crash'); });
afterAll(async () => {
  const times = cases.map(item => item.recoveryMs).filter((item): item is number => item !== null).sort((left, right) => left - right);
  const rank = (p: number) => times.length === 0 ? null : times[Math.max(0, Math.ceil((p / 100) * times.length) - 1)] ?? null;
  const reviews: Record<string, number> = {};
  for (const item of cases) {
    if (item.resumeStatus !== 'NEEDS_APPROVAL') continue;
    const key = item.resumeErrorCode && item.resumeErrorCode.length > 0 ? item.resumeErrorCode : 'APPROVAL_REQUIRED';
    reviews[key] = (reviews[key] ?? 0) + 1;
  }
  let gitSha = '';
  try { gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fileURLToPath(new URL('../../../', import.meta.url)) }).toString().trim(); }
  catch { gitSha = ''; }
  const body = {
    command: 'pnpm --filter context exec vitest run test/compact-tail.crash.test.ts',
    gitSha, machine: `${platform()}/${arch()}/${cpus()[0]?.model ?? ''}`, node: process.version, cases,
    duplicateSideEffects: cases.reduce((sum, item) => sum + item.duplicateSideEffects, 0),
    automaticRecoveryRatio: cases.length === 0 ? 0 : cases.filter(item => item.autoRecovered).length / cases.length,
    manualReviewsByReason: reviews,
    recoveryMs: { p50: rank(50), p95: rank(95) },
  };
  const text = `${JSON.stringify(body, null, 2)}\n`;
  mkdirSync(fileURLToPath(new URL('../../../build/', import.meta.url)), { recursive: true });
  // Observations only under build/: this pair adds no tracked evidence.
  writeFileSync(fileURLToPath(new URL('../../../build/compaction-tail-crash-faults.json', import.meta.url)), text);
  await db?.client.end();
  await db?.container.stop();
});

for (const kind of KINDS) {
  for (const mode of MODES) {
    describe(`${kind} ${mode}`, () => {
      const runId = randomUUID();
      let saved: Snapshot;
      let control: { budget: unknown; compactionId: string | null; artifact: string | null };
      beforeAll(async () => {
        const seeded = await spawnChild(runId, kind, mode, 'seed');
        expect(seeded.stdout, seeded.stderr).toContain('SEEDED');
        if (kind === 'loop') {
          expect(seeded.signal, seeded.stderr).toBe('SIGKILL');
          expect(seeded.code).toBeNull();
        } else expect(seeded.code, `${seeded.stdout}\n${seeded.stderr}`).toBe(0);
        await waitUnlocked(runId);
        saved = await snapshot(runId);
        const resumed = await spawnChild(runId, kind, mode, 'resume');
        expect(resumed.code, `${resumed.stdout}\n${resumed.stderr}`).toBe(0);
        expect(resumed.stdout.includes('FAILPOINT')).toBe(false);
        const events = await db.events(runId);
        expect(pairs(events.map(event => event.type))).toBe(true);
        const budget = await db.checkpointOf(runId) as { session?: { compactionId?: string } };
        const post = events.find(event => event.type === 'PostCompact');
        const artifact = typeof post?.payload.artifact === 'string' ? post.payload.artifact : null;
        control = { budget, compactionId: budget.session?.compactionId ?? null, artifact };
        // The uncrashed control: one compaction keeping the four newest complete segments verbatim (five cannot fit:
        // their turns alone exceed window - reserve), and the committed transcript leaves 32 tokens under it.
        expect((KEEP + 1) * PAD_CHARS / 3.5).toBeGreaterThan(ROOM);
        const kept = tailOf(resumed.stdout);
        expect(kept, resumed.stdout).not.toBeNull();
        expect(kept!.n).toBe(COMPLETE[kind]);
        expect(kept!.k).toBe(KEEP);
        expect(kept!.verbatim).toBe(true);
        expect(kept!.tokens).toBeLessThanOrEqual(ROOM - TAIL_SLACK);
        expect(kept!.compactionId).toBe(control.compactionId);
      }, 120_000);

      for (const name of NAMES) {
        test(`${kind} ${mode} ${name}`, async () => {
          const observed: Observation = {
            kind, mode, name, signal: null, exitCode: null, failpointLine: null, budgetMatchesP: false, compactionRows: -1,
            artifactShas: [], recoveryMs: null, pair: false, compactionId: null, budgetMatchesC: false, duplicateSideEffects: -1,
            resumeStatus: null, resumeErrorCode: null, resumeCode: null, autoRecovered: false, keep: null, keptTokens: null,
          };
          try {
            await restore(runId, saved);
            const crashed = await spawnChild(runId, kind, mode, 'crash', name);
            observed.signal = crashed.signal;
            observed.exitCode = crashed.code;
            observed.failpointLine = line(crashed.stdout, 'FAILPOINT ');
            await waitUnlocked(runId);
            const mid = await snapshot(runId);
            const midEvents = await db.events(runId);
            observed.compactionRows = midEvents.filter(event => event.type === 'PreCompact' || event.type === 'PostCompact').length;
            observed.budgetMatchesP = JSON.stringify(mid.budget) === JSON.stringify(saved.budget) ? true : expectEqual(mid.budget, saved.budget);
            observed.artifactShas = await compactionArtifacts(runId);
            const started = Date.now();
            const resumed = await spawnChild(runId, kind, mode, 'resume');
            observed.recoveryMs = Date.now() - started;
            observed.resumeCode = resumed.code;
            const result = line(resumed.stdout, 'RESULT ');
            const parsed = result ? JSON.parse(result.slice('RESULT '.length)) as { status?: string; errorCode?: string | null } : undefined;
            observed.resumeStatus = parsed?.status ?? null;
            observed.resumeErrorCode = parsed?.errorCode ?? null;
            const kept = tailOf(resumed.stdout);
            observed.keep = kept?.k ?? null;
            observed.keptTokens = kept?.tokens ?? null;
            const after = await db.checkpointOf(runId) as { session?: { compactionId?: string } };
            const types = (await db.events(runId)).map(event => event.type);
            observed.pair = pairs(types);
            observed.compactionId = after.session?.compactionId ?? null;
            observed.budgetMatchesC = expectEqual(after, control.budget);
            const effects = await db.effectSum(runId);
            const before = saved.effects.reduce((sum, effect) => sum + Number(effect.n), 0);
            observed.duplicateSideEffects = effects - before;
            const expectedShas = name === 'after_summary' ? [] : control.artifact ? [control.artifact] : [];
            const artifactsOk = observed.artifactShas.join(',') === expectedShas.join(',');
            const killed = observed.signal === 'SIGKILL' && observed.exitCode === null && observed.failpointLine === `FAILPOINT ${mode}/${name}`;
            observed.autoRecovered = killed && observed.budgetMatchesP && observed.compactionRows === 0 && artifactsOk && resumed.code === 0 && observed.pair && observed.compactionId === control.compactionId && observed.budgetMatchesC && observed.duplicateSideEffects === 0 && observed.keep === KEEP && observed.keptTokens !== null && observed.keptTokens <= ROOM - TAIL_SLACK;
            if (!observed.autoRecovered) observed.resumeStatus = `${observed.resumeStatus ?? ''} ${crashed.stderr} ${resumed.stderr}`.slice(0, 500);
          } finally {
            cases.push(observed);
          }
          expect(observed.autoRecovered, JSON.stringify(observed)).toBe(true);
        });
      }
    });
  }
}

function expectEqual(left: unknown, right: unknown): boolean {
  try {
    expect(left).toEqual(right);
    return true;
  } catch {
    return false;
  }
}
