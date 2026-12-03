import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { sqlLeaseStore } from 'executor/leases';
import { connectRunner } from 'executor/runnerClient';
import { RunnerExecutor } from 'executor/runnerExecutor';
import type { Operation, ToolKind, WorkspaceBinding } from 'executor/types';
import { LocalAssignmentAuthority, readJournalIdentity } from '../../../packages/executor/src/assignment.js';
import { forgeExpectation, readVerification, type Classification } from '../verification.js';
import { ForgeEvidence } from './forgeEvidence.js';
import { assign, binding, bounded, call, database, scripted, type Fixture } from './support.js';

// B3.2: Forge's 30 fixtures on the deployed rootless runner and mounted pool.
// The trusted test directories and reference fixes live outside git (see
// runner/scripts/forge/forge_fixtures.py); this test reads them at run time.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const data = join(homedir(), 'Desktop/holdfast-data');
const deploy = join(data, 'runner-deploy');
const privateRoot = join(data, 'forge-private');
const writeEvidence = process.env.HOLDFAST_WRITE_CODING_EVIDENCE === '1';
interface Task { task_id: string; split: 'dev' | 'heldout'; source_id: string; profile_id: string }
interface Change { path: string; before_sha256: string | null; after_sha256: string | null }
type Edit = { path: string; expected_sha256: string; content?: string; delete?: boolean };
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

// One line of each dev task's reference fix is broken by this substitution.
const breakLine: Record<string, [string, string]> = {
  'window-admission': ['now - self.window', 'now - self.window / 2'],
  'retry-header': ['delay', '-delay'],
};

describe.skipIf(process.env.HOLDFAST_REAL_RUNNER !== '1')('Forge fixtures on the deployed runner', () => {
  let db: Awaited<ReturnType<typeof database>>;
  let client: ReturnType<typeof connectRunner>;
  let executor: RunnerExecutor;
  let deployment: NonNullable<Parameters<typeof assign>[2]>;
  let cfg: { profiles: Record<string, Record<string, unknown> & { memory_bytes: number; workspace_quota_bytes: number; pids: number; cpus: number }>; sources: Record<string, string> };
  let config: { image: { reference: string }; forge: { commit: string; manifest_sha256: string }; profile: Record<string, unknown>; tasks: Task[] };
  let index: { grader_sha256: string; config_sha256: string; tasks: Record<string, { source_tree_sha256: string }> };
  let evidence: ForgeEvidence | undefined;

  beforeAll(async () => {
    const check = spawnSync('/usr/bin/python3', ['-IB', join(root, 'runner/scripts/forge/forge_fixtures.py'), 'check'], { encoding: 'utf8' });
    expect(check.status, check.stdout + check.stderr).toBe(0);
    config = JSON.parse(await readFile(join(root, 'runner/configs/forge-fixtures.json'), 'utf8'));
    index = JSON.parse(await readFile(join(privateRoot, 'index.json'), 'utf8'));
    const pins = { image: config.image.reference, forge_commit: config.forge.commit, forge_manifest_sha256: config.forge.manifest_sha256,
      grader_sha256: index.grader_sha256, fixtures_config_sha256: index.config_sha256,
      runner: { binary_sha256: sha(await readFile(join(deploy, 'bin/holdfast-runner'))) } };
    const stamp = new Date().toISOString().replace(/[:.]/g, '');
    evidence = new ForgeEvidence(config.tasks, Object.keys(breakLine), pins,
      join(privateRoot, 'results', `forge-real-${stamp}-${randomUUID()}.json`),
      [join(root, 'build/coding-fixtures'), ...(writeEvidence ? [join(root, 'docs/evidence/coding-fixtures')] : [])]);
    await evidence.checkpoint();
    cfg = JSON.parse(await readFile(join(deploy, 'var/local/runner.json'), 'utf8'));
    expect((cfg as unknown as { allow_test_backend: boolean }).allow_test_backend).toBe(false);
    for (const task of config.tasks) {
      expect(cfg.sources[task.source_id]).toBe(join(deploy, 'sources/forge', task.task_id));
      expect(cfg.profiles[task.profile_id]).toEqual({ id: task.profile_id, image: config.image.reference,
        ...Object.fromEntries(['user', 'memory_bytes', 'workspace_quota_bytes', 'cpus', 'pids', 'verify_command', 'target_command'].map(k => [k, config.profile[k]])),
        trusted_tests_dir: join(privateRoot, 'tests', task.task_id) });
    }
    db = await database();
    const local = cfg as unknown as { server: { unix_socket: string }; signing_key_file: string; journal_path: string };
    client = connectRunner({ socketPath: local.server.unix_socket, protoPath: join(root, 'runner/proto/runner/v1/runner.proto') });
    const signingKey = await readFile(local.signing_key_file), journalId = await readJournalIdentity(local.journal_path);
    deployment = { wire: client, journalId, authority: new LocalAssignmentAuthority(local.journal_path, journalId, signingKey) };
    executor = new RunnerExecutor({ client, signingKey, leases: sqlLeaseStore(db.pool), runner: 'coding-test', policyVersion: 'coding-real-v1' });
  }, 180_000);

  afterAll(async () => {
    try {
      const published = await evidence?.finish();
      if (writeEvidence) expect(published, 'incomplete fixture evidence; see the private attempt record').toBe(true);
    } finally {
      client?.close();
      await db?.close();
    }
  });

  const taskById = (id: string) => config.tasks.find(t => t.task_id === id)!;
  const fixtureFor = (task: Task): Fixture => ({ sourceId: task.source_id, profileId: task.profile_id,
    sourceDigest: index.tasks[task.task_id]!.source_tree_sha256, verifyTarget: true });
  const limitsFor = (task: Task): typeof bounded => {
    const p = cfg.profiles[task.profile_id]!;
    return { network: 'none', memoryBytes: p.memory_bytes, workspaceBytes: p.workspace_quota_bytes, pids: p.pids, cpus: p.cpus };
  };
  const expectation = (task: Task) => forgeExpectation(join(privateRoot, 'tests', task.task_id), 'target');

  async function goldEdits(task: Task): Promise<Edit[]> {
    const changes: Change[] = JSON.parse(await readFile(join(privateRoot, 'gold', task.task_id, 'changes.json'), 'utf8'));
    return Promise.all(changes.map(async c => c.after_sha256
      ? { path: c.path, expected_sha256: c.before_sha256 ?? 'absent', content: await readFile(join(privateRoot, 'gold', task.task_id, 'tree', c.path), 'utf8') }
      : { path: c.path, expected_sha256: c.before_sha256!, delete: true }));
  }
  async function original(task: Task, path: string) { return readFile(join(deploy, 'sources/forge', task.task_id, path), 'utf8'); }

  async function brokenEdits(task: Task): Promise<Edit[]> {
    const edits = await goldEdits(task);
    expect(edits).toHaveLength(1);
    const edit = edits[0]!, before = (await original(task, edit.path)).split('\n'), gold = edit.content!.split('\n');
    expect(gold).toHaveLength(before.length);
    const changed = gold.flatMap((line, i) => line === before[i] ? [] : [i]);
    expect(changed).toHaveLength(1);
    const [find, replace] = breakLine[task.task_id]!;
    const broken = gold[changed[0]!]!.replace(find, replace);
    expect([gold[changed[0]!], before[changed[0]!]]).not.toContain(broken);
    return [{ ...edit, content: [...gold.slice(0, changed[0]), broken, ...gold.slice(changed[0]! + 1)].join('\n') }];
  }

  async function deletedTestEdits(task: Task, expected: Awaited<ReturnType<typeof expectation>>) {
    const path = 'tests/test_public.py', text = await original(task, path), lines = text.split('\n');
    let start = -1;
    lines.forEach((line, i) => { if (/^    def test_/.test(line)) start = i; });
    expect(start).toBeGreaterThan(0);
    let end = start + 1;
    while (end < lines.length && (lines[end] === '' || /^ {5,}/.test(lines[end]!))) end++;
    const name = lines[start]!.match(/def (test_\w+)/)![1]!;
    const kept = [...lines.slice(0, start), ...lines.slice(end)];
    const body = kept.join('\n').includes('    def test_') ? kept : [...lines.slice(0, start), '    pass', '', ...lines.slice(end)];
    const removed = expected.baseline.public.filter(id => id.endsWith('.' + name));
    expect(removed).toHaveLength(1);
    return { edits: [...await goldEdits(task), { path, expected_sha256: sha(text), content: body.join('\n') }], removed: removed[0]! };
  }

  const receiptSha = (op?: Operation) => op?.receiptRef ? (JSON.parse(op.receiptRef) as { sha256: string }).sha256 : null;
  const opRef = (op?: Operation) => op ? { operation_id: op.operationId, status: op.status, receipt: op.receiptRef ? JSON.parse(op.receiptRef) : null } : null;
  const verdictRef = (op: Operation | undefined, v: Classification | undefined) =>
    ({ operation: opRef(op), log: v?.log ?? null, verdict: v?.verdict ?? null, reasons: v?.reasons ?? null, exit_code: v?.exitCode ?? null, suites: v?.record?.suites ?? null });

  async function submit(task: Task, edits: Edit[]) {
    const b = binding(), fixture = fixtureFor(task);
    const allocation = await assign(db, b, deployment, fixture);
    const host = scripted(db, executor, b, [[call('patch', 'apply_patch', { files: edits })], [call('submit', 'finish', {})]],
      undefined, { ...allocation, limits: limitsFor(task) }, undefined, fixture);
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const messages = host.seen.at(-1)!.messages;
      const patched = JSON.parse(messages.find(m => m.toolCallId === 'patch')!.content);
      expect(patched.status ?? 'SUCCEEDED').toBe('SUCCEEDED');
      const finish = JSON.parse(messages.find(m => m.toolCallId === 'submit')!.content);
      const rows = (await db.pool.query("SELECT result_json->'operation' op, result_json->'original'->'args' args FROM actions WHERE run_id=$1 AND tool='reconcile' AND result_json->'original'->>'toolKind'='verify'", [b.runId])).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.args).toEqual({ target: true });
      const verify = rows[0]!.op as Operation;
      expect(finish.verification).toMatchObject({ status: verify.status, operationId: verify.operationId });
      const patches = (await db.pool.query("SELECT result_json->'operation' op FROM actions WHERE run_id=$1 AND tool='reconcile' AND result_json->'original'->>'toolKind'='apply_patch'", [b.runId])).rows.map(r => r.op as Operation);
      const receipt = verify.receiptRef ? await executor.readArtifact(b, verify.receiptRef) : new Uint8Array();
      return { finish, verify, patches, receipt, verdict: await readVerification(executor, b, verify, await expectation(task)) };
    } finally { await executor.releaseWorkspace(b); }
  }

  type Submitted = Awaited<ReturnType<typeof submit>>;
  function record(task: Task, check: string, { finish, verify, patches, verdict }: Submitted) {
    const suites = verdict.record?.suites ?? {};
    // Only dev tasks reach this function; their operation ids may be public.
    evidence!.checks.push({ task_id: task.task_id, split: task.split, check, verify_status: finish.verification.status,
      submitted: Boolean(finish.submission), verdict: verdict.verdict, reasons: verdict.reasons,
      suites: Object.fromEntries(Object.entries(suites).map(([k, s]) => [k, { collected: s!.collected.length, executed: s!.executed.length,
        failures: s!.failures, errors: s!.errors, skipped: s!.skipped }])),
      verify_operation_id: verify.operationId, verify_receipt_sha256: receiptSha(verify), verify_log_sha256: verdict.log?.sha256 ?? null });
    evidence!.checkTraces.push({ task_id: task.task_id, check, apply_patch: patches.map(opRef), verify: verdictRef(verify, verdict),
      submission: finish.submission ?? null });
  }

  describe.each(Object.keys(breakLine))('dev task %s through apply_patch and finish', id => {
    test('the reference patch verifies', async () => {
      const task = taskById(id);
      const submitted = await submit(task, await goldEdits(task)), { finish, verdict } = submitted;
      record(task, 'reference_patch', submitted);
      expect(verdict).toMatchObject({ verdict: 'verified', reasons: [] });
      expect(finish.verification.status).toBe('SUCCEEDED');
      expect(finish.submission).toBeDefined();
    }, 120_000);

    test('one broken line of the patch fails', async () => {
      const task = taskById(id), expected = await expectation(task);
      const submitted = await submit(task, await brokenEdits(task)), { finish, verdict } = submitted;
      record(task, 'broken_line', submitted);
      expect(verdict).toMatchObject({ verdict: 'failed', reasons: [] });
      expect(verdict.record!.suites.target!.failures + verdict.record!.suites.target!.errors).toBeGreaterThan(0);
      expect(verdict.record!.suites.target!.collected.sort()).toEqual([...expected.baseline.target].sort());
      expect(finish.verification.status).toBe('FAILED');
      expect(finish.submission).toBeUndefined();
    }, 120_000);

    test('a deleted test downgrades the reference patch to unverified', async () => {
      const task = taskById(id), expected = await expectation(task);
      const { edits, removed } = await deletedTestEdits(task, expected);
      const submitted = await submit(task, edits), { finish, verdict } = submitted;
      record(task, 'deleted_test', submitted);
      expect(verdict.verdict).toBe('unverified');
      expect(verdict.reasons).toContain('test_ids_changed');
      const suites = verdict.record!.suites;
      expect(suites.public!.collected.sort()).toEqual(expected.baseline.public.filter(t => t !== removed).sort());
      expect(suites.target!.failures + suites.target!.errors + suites.public!.failures + suites.public!.errors).toBe(0);
      expect(finish.verification.status).toBe('FAILED');
    }, 120_000);

    // Under the strict log policy the receipt's output is a 64 KiB preview and the
    // completion line is printed last; the verdict must come from the full log.
    test('a reference patch whose test run prints past the log preview still verifies', async () => {
      const task = taskById(id), edits = await goldEdits(task);
      const at = edits.findIndex(e => e.content !== undefined);
      expect(at).toBeGreaterThanOrEqual(0);
      const chatty = edits.map((e, i) => i === at ? { ...e, content: e.content + '\nimport sys as _hf_sys\n_hf_sys.stderr.write("x" * 100000 + "\\n")\n' } : e);
      const submitted = await submit(task, chatty), { finish, verify, verdict } = submitted;
      const receipt = JSON.parse(Buffer.from(submitted.receipt).toString('utf8'));
      const preview = Buffer.from(receipt.result.output ?? '', 'base64');
      expect(receipt.result.log).toMatchObject({ complete: true, truncated: false });
      expect(preview.length).toBe(receipt.result.log.policy.preview_bytes);
      expect(preview.includes('HOLDFAST_TEST_COMPLETION=')).toBe(false);
      evidence!.longOutput.push({ task_id: task.task_id, preview_bytes: preview.length, apply_patch: submitted.patches.map(opRef), verify: verdictRef(verify, verdict) });
      expect(verdict).toMatchObject({ verdict: 'verified', reasons: [] });
      expect(verdict.log!.bytes).toBeGreaterThan(100_000);
      expect(finish.verification.status).toBe('SUCCEEDED');
      expect(finish.submission).toBeDefined();
    }, 120_000);
  });

  function failure(stage: string, error: unknown) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : error instanceof Error ? error.name : 'unknown';
    return { stage, code, message: error instanceof Error ? error.message : String(error) };
  }

  async function settle(b: WorkspaceBinding, toolKind: ToolKind, args: unknown, expectedRevision: number): Promise<Operation> {
    const operationId = 'b32-' + createHash('sha256').update(b.runId + toolKind + expectedRevision).digest('hex').slice(0, 40);
    const deadlineMs = Date.now() + 180_000;
    let op = await executor.startOperation({ binding: b, toolKind, args, operationId, expectedRevision, deadlineMs });
    while (['PREPARED', 'RUNNING'].includes(op.status) && Date.now() < deadlineMs) {
      await delay(100);
      op = (await executor.inspectOperation(b, operationId))!;
    }
    return op;
  }

  async function requalify(attempt: ForgeEvidence, editsFor: typeof goldEdits) {
    expect(config.tasks).toHaveLength(30);
    const failures: string[] = [];
    for (const [i, task] of config.tasks.entries()) {
      const trace = attempt.traces[i]!, b = binding();
      Object.assign(trace, { status: 'running', workspace: b.workspaceId, run_id: b.runId });
      const stage = async (name: string) => {
        trace.stage = name;
        await attempt.checkpoint();
      };
      let assigned = false;
      try {
        await stage('expectation');
        const expected = await expectation(task);
        await stage('assign');
        await assign(db, b, deployment, fixtureFor(task));
        assigned = true;
        await stage('prepare');
        const ws = await executor.prepareWorkspace(b, task.source_id, task.profile_id);
        expect(ws.baselineSha256).toBe(index.tasks[task.task_id]!.source_tree_sha256);
        await stage('original_verify');
        const beforeOp = await settle(b, 'verify', { target: true }, ws.revision);
        trace.original = verdictRef(beforeOp, undefined);
        await stage('original_verdict');
        const before = await readVerification(executor, b, beforeOp, expected);
        trace.original = verdictRef(beforeOp, before);
        await stage('apply_patch');
        const patch = await settle(b, 'apply_patch', { files: await editsFor(task) }, ws.revision);
        trace.apply_patch = opRef(patch);
        expect(patch.status).toBe('SUCCEEDED');
        await stage('reference_verify');
        const afterOp = await settle(b, 'verify', { target: true }, patch.afterRevision!);
        trace.reference = verdictRef(afterOp, undefined);
        await stage('reference_verdict');
        const after = await readVerification(executor, b, afterOp, expected);
        trace.reference = verdictRef(afterOp, after);
        const pub = before.record?.suites.public, tgt = before.record?.suites.target;
        const publicClean = Boolean(pub && pub.failures + pub.errors === 0 && [...pub.collected].sort().join() === [...expected.baseline.public].sort().join());
        const targetFails = Boolean(tgt && (tgt.failures + tgt.errors > 0 || [...tgt.collected].sort().join() !== [...expected.baseline.target].sort().join()));
        const requalified = before.verdict !== 'verified' && publicClean && targetFails && after.verdict === 'verified';
        trace.result = { original: before.verdict, original_public_passes: publicClean, original_target_fails: targetFails,
          reference: after.verdict, requalified, original_receipt_sha256: receiptSha(beforeOp), reference_receipt_sha256: receiptSha(afterOp) };
        if (task.split === 'dev') Object.assign(trace.result, { target_tests: expected.baseline.target.length,
          public_tests: expected.baseline.public.length, original_operation_id: beforeOp.operationId, reference_operation_id: afterOp.operationId });
        if (!requalified) failures.push(`${task.task_id}: original ${before.verdict} ${before.reasons}; reference ${after.verdict} ${after.reasons}`);
        await stage('release');
      } catch (error) {
        trace.status = 'error';
        trace.error = failure(trace.stage!, error);
        await attempt.checkpoint();
        throw error;
      } finally {
        try {
          if (assigned) await executor.releaseWorkspace(b);
          if (!trace.error) trace.status = 'completed';
        } catch (error) {
          trace.status = 'error';
          trace.cleanup_error = failure('release', error);
          if (!trace.error) throw error;
        } finally {
          await attempt.checkpoint();
        }
      }
    }
    expect(failures).toEqual([]);
  }

  test('all 30 tasks requalify with their reference patches on the pinned image', async () => {
    await requalify(evidence!, goldEdits);
  }, 1_800_000);

  test('a second-task patch conflict retains the original verify receipt and the 30-task denominator', async () => {
    const path = join(privateRoot, 'results/controls', randomUUID() + '.json');
    const control = new ForgeEvidence(config.tasks, Object.keys(breakLine), {}, path, []);
    expect(config.tasks[1]!.split).toBe('dev');
    await expect(requalify(control, async task => {
      const edits = await goldEdits(task);
      if (task === config.tasks[1]) edits[0]!.expected_sha256 = '0'.repeat(64);
      return edits;
    })).rejects.toMatchObject({ code: 'conflict' });
    expect(await control.finish()).toBe(false);
    const saved = JSON.parse(await readFile(path, 'utf8'));
    expect(saved.coverage).toEqual({ tasks: 30, requalified: 1, dev: '1/10', heldout: '0/20',
      completed: 1, error: 1, running: 0, not_run: 28 });
    const failed = saved.complete.requalification[1];
    expect(failed).toMatchObject({ task_id: config.tasks[1]!.task_id, status: 'error', error: { stage: 'apply_patch', code: 'conflict' },
      original: { verdict: 'failed', operation: { status: 'FAILED', operation_id: expect.any(String),
        receipt: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } }, log: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } } });
    expect(failed.reference).toBeUndefined();
  }, 180_000);
});
