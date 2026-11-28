import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { arch, cpus, platform } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { canonical } from 'runtime/actions';
import { startFixtures, type World } from 'fixtures';
import { harnessDatabase } from '../../runtime/test/harnessDb.js';
import { agent, budgetOf, execute, fixtureCount, installInvariant, postIssue, profile, runStatus, spawnWorker, TENANT, type CaseConfig } from './support.js';

const golden = JSON.parse(await readFile(new URL('./golden/spawn-reattach.json', import.meta.url), 'utf8'));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const agentsDir = fileURLToPath(new URL('..', import.meta.url));
type Recorded = {
  name: string; signal: string | null; failpointLine: string | null; resumeStatus: string | null; resumeErrorCode: string | null;
  fixtureCalls: number; ownPosts: number; recoveryMs: number | null; autoRecovered: boolean; manualReview: string | null;
};
const cases: Recorded[] = [];
let db: Awaited<ReturnType<typeof harnessDatabase>>;
let fx: Awaited<ReturnType<typeof startFixtures>>;

const MATRIX: { name: string; failpoint: string; script: 'fixture' | 'note-budget'; foreign?: boolean; expect: string }[] = [
  { name: 'after_intent', failpoint: 'after_intent', script: 'fixture', expect: 'DONE' },
  { name: 'after_reserve', failpoint: 'after_reserve', script: 'fixture', expect: 'DONE' },
  { name: 'child_before_baseline', failpoint: 'child_before_baseline', script: 'fixture', expect: 'DONE' },
  { name: 'child_before_post', failpoint: 'child_before_post', script: 'fixture', expect: 'DONE' },
  { name: 'after_child_effect', failpoint: 'after_child_effect', script: 'fixture', expect: 'DONE' },
  { name: 'before_settle', failpoint: 'before_settle', script: 'fixture', expect: 'DONE' },
  { name: 'after_settle', failpoint: 'after_settle', script: 'fixture', expect: 'DONE' },
  { name: 'after_parent_mark', failpoint: 'after_parent_mark', script: 'note-budget', expect: 'BUDGET_EXCEEDED' },
  { name: 'ambiguous_effect', failpoint: 'after_child_effect', script: 'fixture', foreign: true, expect: 'NEEDS_APPROVAL' },
];

function world(repos: string[]): World {
  return {
    seed: 1, injections: [],
    github: { appId: '42', webhookSecret: 'fixture-signing', installations: [{ id: 1, repositories: repos }], repos: repos.map(full_name => ({ full_name, default_branch: 'main', updated_at: '2026-11-25T12:00:00.000Z' })), checks: [], issues: [] },
    google: { sub: 's', emailAddress: 'a@example.test', historyId: '1', messages: [], drafts: [], events: [] },
    slack: { userId: 'U', teamId: 'T', signingSecret: 'x', messages: [] },
    salesforce: { userId: 'u', organizationId: 'o', apiVersion: 'v66.0', objects: {} },
  };
}

beforeAll(async () => {
  db = await harnessDatabase('agents-crash');
  await installInvariant(db.client);
  await db.client.query('CREATE TABLE IF NOT EXISTS effect_baseline (action_key text PRIMARY KEY, n int)');
  fx = await startFixtures({ world: world(MATRIX.map(item => `acme/${item.name}`)) });
});

function publishSection(body: { duplicateSideEffects: number; automaticRecoveryRatio: number; manualReviewsByReason: Record<string, number>; recoveryMs: { p50: number | null; p95: number | null } }, recovered: number, total: number): void {
  const path = join(repoRoot, 'docs/evidence/subagent-recovery/README.md');
  const readme = readFileSync(path, 'utf8');
  const start = readme.indexOf('## Section 0.10\n');
  const end = readme.indexOf('## Mutation');
  if (start < 0 || end < 0) throw new Error('README section 0.10 missing');
  const section = [
    '## Section 0.10',
    '',
    'From `faults.json` for that run:',
    '',
    `- \`duplicateSideEffects\`: ${body.duplicateSideEffects}. Sum of \`max(0, ownPosts - 1)\` over the cases with a fixture intent. \`after_parent_mark\` is excluded. \`ambiguous_effect\` counts one own POST.`,
    `- \`automaticRecoveryRatio\`: ${recovered}/${total} (${body.automaticRecoveryRatio}). ${recovered} cases reached the expected terminal status with one fixture POST where a POST was required. \`ambiguous_effect\` is not auto-recovered.`,
    `- \`manualReviewsByReason\`: \`${JSON.stringify(body.manualReviewsByReason)}\`.`,
    `- \`recoveryMs.p50\`: ${body.recoveryMs.p50}. \`recoveryMs.p95\`: ${body.recoveryMs.p95}. Nearest-rank over the nine resume durations.`,
    '',
    '',
  ].join('\n');
  writeFileSync(path, `${readme.slice(0, start)}${section}${readme.slice(end)}`);
}

afterAll(async () => {
  const times = cases.map(item => item.recoveryMs).filter((item): item is number => item !== null).sort((left, right) => left - right);
  const rank = (p: number) => times.length === 0 ? null : times[Math.max(0, Math.ceil((p / 100) * times.length) - 1)] ?? null;
  const reviews: Record<string, number> = {};
  for (const item of cases) if (item.manualReview) reviews[item.manualReview] = (reviews[item.manualReview] ?? 0) + 1;
  const fixtureCases = cases.filter(item => item.name !== 'after_parent_mark');
  const recovered = cases.filter(item => item.autoRecovered).length;
  let gitSha = '';
  try { gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).toString().trim(); } catch { gitSha = ''; }
  const body = {
    command: 'HOLDFAST_WRITE_SUBAGENT_EVIDENCE=1 pnpm --filter agents exec vitest run test/spawn.crash.test.ts',
    gitSha, machine: `${platform()}/${arch()}/${cpus()[0]?.model ?? ''}`, node: process.version, cases,
    duplicateSideEffects: fixtureCases.reduce((sum, item) => sum + Math.max(0, item.ownPosts - 1), 0),
    automaticRecoveryRatio: cases.length === 0 ? 0 : recovered / cases.length,
    manualReviewsByReason: reviews,
    recoveryMs: { p50: rank(50), p95: rank(95) },
  };
  // Every run writes the report under build/. The committed evidence changes only on request, so make test in a
  // later package's worktree leaves docs/evidence/subagent-recovery/ untouched (A3.1 amendment 1).
  const text = `${JSON.stringify(body, null, 2)}\n`;
  const scratch = join(repoRoot, 'build/subagent-recovery');
  try {
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, 'faults.json'), text);
    if (process.env.HOLDFAST_WRITE_SUBAGENT_EVIDENCE === '1') {
      writeFileSync(join(repoRoot, 'docs/evidence/subagent-recovery/faults.json'), text);
      publishSection(body, recovered, cases.length);
    }
  } finally {
    await fx?.close();
    await db?.client.end();
    await db?.container.stop();
  }
});

async function measuredOwnPosts(childId: string | undefined, calls: number, foreign: boolean): Promise<number> {
  const foreignPosts = foreign ? 1 : 0;
  if (!childId) return calls - foreignPosts;
  const row = (await db.client.query<{ n: number | null }>(
    'SELECT MIN(b.n)::int AS n FROM effect_baseline b JOIN actions a ON a.action_key = b.action_key WHERE a.run_id = $1',
    [childId],
  )).rows[0];
  if (row?.n === null || row?.n === undefined) {
    if (calls > 0) throw new Error(`effect_baseline missing for ${childId} calls=${calls}`);
    return calls - foreignPosts;
  }
  return calls - Number(row.n) - foreignPosts;
}

for (const spec of MATRIX) {
  test(spec.name, async () => {
    const parentId = randomUUID();
    const log = join(tmpdir(), `crash-${spec.name}-${parentId}`);
    await writeFile(log, '');
    const base: CaseConfig = {
      databaseUrl: db.url, script: spec.script, parentId, tenantId: TENANT, mode: 'kernel-run', capabilities: [],
      externalTools: [], definition: agent({ maxSteps: spec.script === 'note-budget' ? 2 : 2 }),
      profile: profile({ budget: spec.script === 'note-budget' ? { modelCalls: 3, toolCalls: 16 } : { modelCalls: 8, toolCalls: 16 } }),
      rootTrustedText: '', logPath: log, fixturesUrl: fx.url, fixtureOwner: 'acme', fixtureRepo: spec.name, maxSteps: 2,
    };
    const dir = await mkdtemp(join(tmpdir(), 'crash-'));
    const configPath = join(dir, 'case.json');
    await writeFile(configPath, JSON.stringify(base));
    const killed = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, FIXTURES_URL: fx.url, FIXTURE_OWNER: 'acme', FIXTURE_REPO: spec.name, HOLDFAST_FAILPOINT: spec.failpoint, HOLDFAST_STUB_LOG: log }, agentsDir);
    const lines = killed.stdout.trim().split('\n').filter(line => line.length > 0);
    const failpointLine = lines.at(-1) ?? null;
    if (spec.foreign) await postIssue(fx.url, 'acme', spec.name);
    const started = Date.now();
    const resumed = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, FIXTURES_URL: fx.url, FIXTURE_OWNER: 'acme', FIXTURE_REPO: spec.name, HOLDFAST_FAILPOINT: '', HOLDFAST_STUB_LOG: log, CASE_MODE: 'kernel-resume' }, agentsDir);
    const recoveryMs = Date.now() - started;
    const resume = resumed.stdout.trim().split('\n').find(line => line.startsWith('RESULT '))?.slice('RESULT '.length);
    const parsed = resume ? JSON.parse(resume) as { status: string; errorCode?: string } : { status: 'MISSING', errorCode: resumed.stderr.slice(0, 200) };
    const calls = spec.script === 'fixture' ? await fixtureCount(fx.url, 'acme', spec.name) : 0;
    const child = (await db.client.query<{ id: string; budget_json: { result?: { errorCode?: string } } }>('SELECT id, budget_json FROM runs WHERE parent_run_id=$1', [parentId])).rows[0];
    const ownPosts = await measuredOwnPosts(child?.id, calls, spec.foreign === true);
    const auto = parsed.status === spec.expect && (spec.script === 'fixture' && !spec.foreign ? calls === 1 : true) && spec.name !== 'ambiguous_effect';
    cases.push({
      name: spec.name, signal: killed.signal, failpointLine, resumeStatus: parsed.status, resumeErrorCode: parsed.errorCode ?? null,
      fixtureCalls: calls, ownPosts, recoveryMs, autoRecovered: auto,
      manualReview: parsed.status === 'NEEDS_APPROVAL' ? `child:${child?.budget_json.result?.errorCode ?? parsed.errorCode ?? 'ACTION_UNKNOWN'}` : null,
    });
    expect(killed.signal).toBe('SIGKILL');
    expect(killed.code).toBeNull();
    expect(failpointLine).toBe(`FAILPOINT ${spec.failpoint}`);
    expect(parsed.status).toBe(spec.expect);
    if (spec.expect === 'DONE') {
      expect((await db.client.query('SELECT count(*)::int AS n FROM runs WHERE parent_run_id=$1', [parentId])).rows[0]!.n).toBe(1);
      expect((await db.client.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id=$1 AND type='subagent_start'`, [parentId])).rows[0]!.n).toBe(1);
      expect((await db.client.query(`SELECT count(*)::int AS n FROM run_events WHERE run_id=$1 AND type='subagent_settled'`, [parentId])).rows[0]!.n).toBe(1);
      expect(calls).toBe(1);
      const budget = await budgetOf(db.client, parentId);
      expect(budget!.reserved_json).toEqual({ modelCalls: 0, toolCalls: 0 });
      const again = await spawnWorker({ ...process.env, CASE_CONFIG: configPath, TEST_DATABASE_URL: db.url, FIXTURES_URL: fx.url, HOLDFAST_FAILPOINT: '', HOLDFAST_STUB_LOG: log, CASE_MODE: 'kernel-resume' }, agentsDir);
      expect((await fixtureCount(fx.url, 'acme', spec.name))).toBe(1);
      expect(again.stdout.includes('RESULT')).toBe(true);
      if (spec.name === 'after_settle') {
        const row = (await db.client.query<{ payload_json: { result: unknown } }>(`SELECT payload_json FROM run_events WHERE run_id=$1 AND type='subagent_settled'`, [parentId])).rows[0]!.payload_json.result;
        expect(row).toEqual(golden);
        const checkpoint = (await runStatus(db.client, parentId))!.budget_json as { messages: { role: string; content: string }[] };
        expect(checkpoint.messages.find(message => message.role === 'tool')?.content).toBe(canonical(golden));
        expect(JSON.parse(again.stdout.trim().split('\n').find(line => line.startsWith('RESULT '))!.slice(7)).output).toBe('done');
      }
    }
    if (spec.name === 'after_parent_mark') {
      const modelLines = (await readFile(log, 'utf8')).split('\n').filter(line => /^[0-9a-f-]{36} /.test(line));
      expect(modelLines).toHaveLength(3);
      expect(parsed).toMatchObject({ status: 'BUDGET_EXCEEDED' });
      expect(calls).toBe(0);
      const before = await runStatus(db.client, parentId);
      expect((before!.budget_json as { used?: { modelCalls: number } }).used?.modelCalls).toBeGreaterThanOrEqual(1);
    }
    if (spec.name === 'ambiguous_effect') {
      expect(parsed).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
      expect(child?.budget_json.result?.errorCode).toBe('ACTION_UNKNOWN');
      const budget = await budgetOf(db.client, parentId);
      expect(budget!.reserved_json).toEqual({ modelCalls: 2, toolCalls: 2 });
      expect(calls).toBe(2);
    }
    await rm(dir, { recursive: true });
  });
}

test('duplicate side effects stay zero', () => {
  const fixtureCases = cases.filter(item => item.name !== 'after_parent_mark');
  for (const item of fixtureCases) expect(item.ownPosts).toBe(item.name === 'ambiguous_effect' ? item.fixtureCalls - 1 : item.fixtureCalls);
  expect(fixtureCases.reduce((sum, item) => sum + Math.max(0, item.ownPosts - 1), 0)).toBe(0);
  expect(cases.filter(item => item.autoRecovered).length / cases.length).toBeCloseTo(8 / 9);
});
