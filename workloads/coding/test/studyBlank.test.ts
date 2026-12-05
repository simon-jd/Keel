import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const tsx = join(root, 'node_modules/.bin/tsx');
const saasHost = join(root, 'workloads/coding/study/saasTrial.ts');
const codingHost = join(root, 'workloads/coding/study/codingTrial.ts');
const profilePath = join(root, 'harness/profiles/W0.json');
const runId = '11111111-1111-4111-8111-111111111111';
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

function runHost(script: string, specPath: string): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(tsx, [script, '--spec', specPath], { cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    const chunks: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('host timed out'));
    }, 20_000);
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', code => {
      clearTimeout(timer);
      resolve({ code, stderr: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

async function corruptReceipt(trialDir: string): Promise<void> {
  const raceDir = join(trialDir, runId);
  await mkdir(raceDir, { recursive: true });
  await writeFile(join(raceDir, 'race-receipt.json'), '{not-json');
}

function model(): Record<string, unknown> {
  return {
    kind: 'scripted',
    route: 'scripted',
    base_url: 'http://127.0.0.1:9/v1',
    model: 'keel-local',
    token_file: null,
    temperature: 0,
    seed: 0,
    script: '/tmp/hf-b52d-missing-script.json',
  };
}

test('saas error path still publishes when race-receipt.json is corrupt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hf-b52d-blank-saas-'));
  dirs.push(dir);
  const trialDir = join(dir, 'trial');
  await corruptReceipt(trialDir);
  const world = join(dir, 'world.jsonl');
  await writeFile(world, JSON.stringify({
    salesforce: { apiVersion: 'v59.0', objects: { Case: [] } },
  }) + '\n');
  const profileSha = createHash('sha256').update(await readFile(profilePath)).digest('hex');
  const specPath = join(dir, 'trial-spec.json');
  await writeFile(specPath, JSON.stringify({
    trial_id: 'write-02/W0/i',
    scenario: 'saas',
    task: 'write-02',
    arm: 'W0',
    timing: 'i',
    run_id: runId,
    trial_dir: trialDir,
    profile_path: profilePath,
    profile_sha256: profileSha,
    model: model(),
    budget: { model_calls: 60, tool_calls: 120 },
    saas: {
      tasks_dir: dir,
      task: {
        prompt: 'update the case',
        resource: 'sfdc://Case/500',
        mutation: { Status: 'Working' },
        expect: { clean: { Status: 'Working' }, raced: { Status: 'Closed' } },
      },
      world_file: world,
      database_url: 'postgresql://postgres:postgres@127.0.0.1:9/none',
    },
    coding: null,
    gate: null,
  }));
  const result = await runHost(saasHost, specPath);
  const score = JSON.parse(await readFile(join(trialDir, 'score-input.json'), 'utf8')) as { receipt: unknown; cause: string };
  const host = JSON.parse(await readFile(join(trialDir, 'host-result.json'), 'utf8')) as { cause: string; status: string };
  expect(score.receipt).toBeNull();
  expect(score.cause).toMatch(/ENOENT|no such file/i);
  expect(host.cause).toBe(score.cause);
  expect(host.status).toBe('error');
  expect(result.stderr).toMatch(/race receipt unreadable/);
  expect(result.code).not.toBe(0);
});

test('coding error path still publishes when race-receipt.json is corrupt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hf-b52d-blank-coding-'));
  dirs.push(dir);
  const trialDir = join(dir, 'trial');
  await corruptReceipt(trialDir);
  const specPath = join(dir, 'trial-spec.json');
  await writeFile(specPath, JSON.stringify({
    trial_id: 'window-admission/W0/i',
    scenario: 'coding',
    task: 'window-admission',
    arm: 'W0',
    timing: 'i',
    run_id: runId,
    trial_dir: trialDir,
    profile_path: profilePath,
    profile_sha256: 'ab'.repeat(32),
    model: model(),
    budget: { model_calls: 60, tool_calls: 120 },
    saas: null,
    coding: {
      task_id: 'window-admission',
      path: 'limiter.py',
      suffix: '\n',
      original_sha256: 'cd'.repeat(32),
      workspace_id: 'aa'.repeat(16),
      tenant: 'write-staleness',
      run_id: runId,
      mode: 'plain',
      socket: join(dir, 'missing.sock'),
      runner_json: join(dir, 'missing-runner.json'),
      fixtures: join(dir, 'missing-fixtures.json'),
      private_tests: join(dir, 'missing-tests'),
      database_name: 'hfdev-b5-2d-code-blanktest001',
    },
    gate: null,
  }));
  const result = await runHost(codingHost, specPath);
  const score = JSON.parse(await readFile(join(trialDir, 'score-input.json'), 'utf8')) as { receipt: unknown; cause: string };
  const host = JSON.parse(await readFile(join(trialDir, 'host-result.json'), 'utf8')) as { cause: string; status: string };
  expect(score.receipt).toBeNull();
  expect(score.cause).toBe('profile sha256 mismatch');
  expect(host.cause).toBe('profile sha256 mismatch');
  expect(host.status).toBe('error');
  expect(result.stderr).toMatch(/race receipt unreadable/);
  expect(result.stderr).not.toMatch(/docker/);
  expect(result.code).not.toBe(0);
});
