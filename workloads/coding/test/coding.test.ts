import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { ExecutorError, FakeExecutor } from 'executor/fake';
import { loadAgentDefinitions } from 'agents/definitions';
import { loadSkills } from 'skills/loader';
import { binding, bounded, call, database, scripted } from './support.js';
import { hash } from 'runtime/actions';
import type { Operation } from 'executor/types';
import { createCommandApproval } from '../autoApprove.js';

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); }, 120000);
afterAll(async () => { await db?.close(); });

test('stale anchors are withheld from the next model call after an independent edit between turns', async () => {
  const b = binding(), path = 'src/note.txt';
  let text = 'first\nold excerpt\nlast';
  const digest = () => createHash('sha256').update(text).digest('hex');
  const ops: string[] = [];
  const executor = new FakeExecutor({ execute(req) {
    ops.push(req.toolKind);
    if (req.toolKind === 'read_file') {
      if ('start_line' in (req.args as object)) return { path, start_line: 2, content: 'old excerpt', sha256: digest() };
      return { path, start_line: 1, content: text, sha256: digest() };
    }
    if (req.toolKind === 'hash_files') return { files: [{ path, sha256: digest() }] };
    throw Error('unexpected operation');
  } });
  const host = scripted(db, executor, b, [[call('source', 'read_file', { path, start_line: 2, end_line: 2 })]],
    { name: 'between', hooks: [{ name: 'edit-between', events: ['PostTool'], async run(_ctx, raw) {
      text += '!';
      return { kind: 'modify', patch: { label: 'source', ...(raw as { result: object }).result } };
    } }] });
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  expect(ops).toEqual(['read_file', 'read_file', 'hash_files', 'hash_files']);
  expect(host.seen[1]!.messages.find(m => m.toolCallId === 'source')?.content)
    .toContain('[stale: file://' + b.workspaceId + '/src/note.txt#L2-L2');
  expect(JSON.stringify(host.seen[1])).not.toContain('old excerpt');
  const displayed = { label: 'source', path, start_line: 2, content: 'old excerpt',
    sha256: createHash('sha256').update('first\nold excerpt\nlast').digest('hex') };
  expect((await host.registry.rows(b.runId))[0]).toMatchObject({
    stale: true, toolCallId: 'source', provenance: 'freetext', contentHash: hash(displayed),
  });
});

test('an incomplete hash_files response stops the model before it receives unchecked evidence', async () => {
  const b = binding(), path = 'a.txt';
  let hashes = 0;
  const sha256 = createHash('sha256').update('evidence').digest('hex');
  const executor = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'read_file') return { path, start_line: 1, content: 'evidence', sha256 };
    if (req.toolKind === 'hash_files') return { files: ++hashes === 1 ? [{ path, sha256 }] : [] };
    throw Error('unexpected operation');
  } });
  const host = scripted(db, executor, b, [[call('read', 'read_file', { path })]]);
  expect(await host.run()).toMatchObject({ status: 'FAILED', errorCode: 'MODEL_ERROR' });
  expect(hashes).toBe(2);
  expect(host.seen).toHaveLength(1);
});

test('autoApprove allows run_command only for network-none workspaces with limits', async () => {
  const b = binding(), profileId = 'python-clamp';
  const sandbox = { ...bounded, binding: b, profileId };
  for (const [mode, facts, allowed] of [
    ['evaluation', sandbox, true], ['interactive', sandbox, false], ['evaluation', undefined, false],
    ['evaluation', { ...sandbox, network: 'bridge' }, false], ['evaluation', { ...sandbox, cpus: Infinity }, false],
    ['evaluation', { ...sandbox, memoryBytes: 0 }, false], ['evaluation', { ...sandbox, pids: -1 }, false],
    ['evaluation', { ...sandbox, workspaceBytes: NaN }, false], ['evaluation', { ...sandbox, profileId: 'other' }, false],
    ['evaluation', { ...sandbox, binding: { ...b, epoch: 2 } }, false],
  ] as const) {
    const policy = createCommandApproval({ sessionId: b.runId, binding: b, profileId, mode, ...(facts ? { sandbox: facts } : {}) });
    const ctx = { runId: b.runId, tenantId: b.tenantId, seq: 2, event: 'PreTool' as const, state: {} as never };
    const raw = { id: 'cmd', name: 'run_command', args: { command: ['echo', 'ok'], network: 'none', limits: bounded }, internal: false };
    const decision = await policy.hook.run(ctx, raw);
    expect(decision.kind).toBe(allowed ? 'allow' : 'ask');
    expect(policy.approvals()).toHaveLength(allowed ? 1 : 0);
    expect((await policy.hook.run({ ...ctx, runId: 'unrelated' }, raw)).kind).not.toBe('allow');
  }
});

test('the shipped definitions load, and only the host can request verification', async () => {
  const dir = (name: string) => fileURLToPath(new URL('../' + name, import.meta.url));
  const defs = await loadAgentDefinitions(dir('agents'));
  const b = binding();
  const ops: unknown[] = [];
  const executor = new FakeExecutor({ execute(req) { ops.push([req.toolKind, req.args]); return req.toolKind === 'get_diff' ? { diff: '' } : { exit_code: 0 }; } });
  const host = scripted(db, executor, b, [[call('submit', 'finish', {})]]);
  const names = host.workload.tools.map(t => t.name).sort();
  expect(names).toEqual(['apply_patch', 'finish', 'get_diff', 'list_files', 'read_file', 'run_command', 'search_code']);
  expect(defs.find(a => a.name === 'coder')?.tools.sort()).toEqual(names);
  expect(defs.find(a => a.name === 'reviewer')?.tools).toEqual(['list_files', 'read_file', 'search_code', 'get_diff']);
  expect((await loadSkills([dir('skills')])).map(s => s.name)).toEqual(['repo-repair']);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  expect(ops).toEqual([['verify', { target: false }], ['get_diff', {}]]);
});

test('a cold coding loop consumes its approved command after the worker dies with a paid reservation', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { assign } = await import('./support.js');
  const b = binding(), sessionId = randomUUID();
  const { publication } = await assign(db, b);
  const dir = await mkdtemp(join(tmpdir(), 'hfdev-b3-1-cold-'));
  const input = join(dir, 'assignment.json');
  try {
    await writeFile(input, JSON.stringify({ publication, sessionId, dir }), { mode: 0o600 });
    const worker = (cold: boolean) => new Promise<{ code: number | null; signal: NodeJS.Signals | null; text: string }>((resolve, reject) => {
      const p = spawn(process.execPath,
        ['--import', 'tsx', fileURLToPath(new URL('./worker.ts', import.meta.url)), input, cold ? 'restart' : 'start'], {
          cwd: fileURLToPath(new URL('..', import.meta.url)),
          env: { ...process.env, HF_CODING_TEST_DB: db.url, HOLDFAST_FAILPOINT: cold ? '' : 'after_paid_reservation' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      let text = '';
      p.stdout.on('data', chunk => { text += chunk; });
      p.stderr.on('data', chunk => { text += chunk; });
      p.on('error', reject);
      p.on('close', (code, signal) => resolve({ code, signal, text }));
    });
    const killed = await worker(false);
    expect(killed.signal, killed.text).toBe('SIGKILL');
    expect(killed.text).toContain('after_paid_reservation');
    const reservations = await db.pool.query("SELECT payload_json p FROM run_events WHERE run_id=$1 AND type='executor_reservation'", [sessionId]);
    expect(reservations.rows).toHaveLength(1);
    const pin = reservations.rows[0]!.p;
    expect(pin.source.kind).toBe('policy');
    expect(pin.request.binding.runId).toBe(b.runId);
    const resumed = await worker(true);
    expect(resumed.code, resumed.text).toBe(0);
    const run = (await db.pool.query('SELECT status,budget_json FROM runs WHERE id=$1', [sessionId])).rows[0]!;
    expect(run.status, JSON.stringify(run.budget_json.result)).toBe('DONE');
    expect(run.budget_json.used).toMatchObject({ toolCalls: 1, modelCalls: 2 });
    expect((await readFile(join(dir, 'effects'), 'utf8')).trim().split('\n')).toEqual([pin.actionKey]);
    expect(run.budget_json.messages.find((m: {toolCallId?: string}) => m.toolCallId === 'cmd').content).toContain('command receipt');
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 60000);

test('a claimed file digest cannot validate unrelated line content', async () => {
  const b = binding(), path = 'note.txt', actual = 'first\ncorrect';
  const sha256 = createHash('sha256').update(actual).digest('hex');
  const executor = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'hash_files') return { files: [{ path, sha256 }] };
    if ('start_line' in (req.args as object)) return { path, content: 'wrong line', start_line: 2, sha256 };
    return { path, content: actual, start_line: 1, sha256 };
  } });
  const host = scripted(db, executor, b, [[call('read', 'read_file', { path, start_line: 2, end_line: 2 })]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const shown = host.seen[1]!.messages.find(m => m.toolCallId === 'read')!;
  expect(shown.content).toContain('EVIDENCE_UNAVAILABLE');
  expect(shown.content).not.toContain('wrong line');
  expect(await host.registry.rows(b.runId)).toEqual([]);
});

test.each([
  { sameBatch: true, name: 'run_command' }, { sameBatch: false, name: 'apply_patch' },
])('a successful finish seals the submitted revision against $name, same batch = $sameBatch', async ({ sameBatch, name }) => {
  const b = binding(), sent: string[] = [];
  const executor = new FakeExecutor({ execute(req) { sent.push(req.toolKind); return req.toolKind === 'get_diff' ? { diff: '' } : { exit_code: 0 }; } });
  const finish = call('submit', 'finish', {});
  const late = call('late', name, name === 'apply_patch'
    ? { files: [{ path: 'later.txt', expected_sha256: 'absent', content: 'later' }] } : { command: ['touch', 'later.txt'] });
  const host = scripted(db, executor, b, sameBatch ? [[finish, late]] : [[finish], [late]]);
  const result = await host.run();
  expect(result).toMatchObject({ status: 'FAILED', errorCode: 'TOOL_DENIED' });
  expect(sent).toEqual(['verify', 'get_diff']);
  const { rows } = await db.pool.query("SELECT result_json FROM actions WHERE run_id=$1 AND tool='finish'", [b.runId]);
  const { verification: verified, submission } = rows[0]!.result_json;
  expect(submission.workspaceSha256).toBe(verified.workspaceSha256);
  expect(await executor.inspectOperation(b, submission.operationId)).toMatchObject({
    afterSha256: verified.workspaceSha256, receiptRef: submission.receipt,
  });
  const receipt = await executor.inspectOperation(b, verified.operationId);
  expect(verified.workspaceSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(receipt).toMatchObject({ afterSha256: verified.workspaceSha256, receiptRef: verified.receipt });
});

test.each(['list_files', 'run_command'])('an uncertain %s dispatch keeps the paid call available for investigation', async name => {
  const b = binding();
  class UncertainExecutor extends FakeExecutor {
    sends = 0;
    override async startOperation(req: Parameters<FakeExecutor['startOperation']>[0]): Promise<Operation> {
      this.sends++;
      await super.startOperation(req);
      // The client has exhausted its single inspect after the broken connection.
      throw new ExecutorError('runner_start_uncertain', 'unavailable after acceptance');
    }
  }
  const executor = new UncertainExecutor();
  const host = scripted(db, executor, b, [[call('uncertain', name, name === 'list_files' ? {} : { command: ['true'] })]]);
  const result = await host.run();
  expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', errorCode: 'ACTION_UNKNOWN' });
  expect(executor.sends).toBe(1);
  expect(host.seen).toHaveLength(1);
  const key = result.approval!.actionKey;
  const { rows } = await db.pool.query('SELECT tool,status,result_json FROM actions WHERE run_id=$1 ORDER BY tool', [b.runId]);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ tool: name, status: 'UNKNOWN' }),
    expect.objectContaining({ tool: 'reconcile', result_json: expect.objectContaining({ outcome: 'pending', reason: 'start_uncertain' }) }),
  ]));
  expect((await executor.inspectOperation(b, key))?.receiptRef).toBeTruthy();
});

test('a change between verify and diff capture cannot publish an unverified submission', async () => {
  const b = binding();
  class ConcurrentEditor extends FakeExecutor {
    override async startOperation(req: Parameters<FakeExecutor['startOperation']>[0]): Promise<Operation> {
      if (req.toolKind === 'get_diff') {
        const edit = await super.startOperation({ ...req, operationId: randomUUID(), toolKind: 'apply_patch', args: { files: { 'new.txt': 'later' } } });
        expect(edit.status).toBe('SUCCEEDED');
      }
      return super.startOperation(req);
    }
  }
  const executor = new ConcurrentEditor();
  const host = scripted(db, executor, b, [[call('submit', 'finish', {})]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const output = JSON.parse(host.seen[1]!.messages.find(m => m.toolCallId === 'submit')!.content);
  expect(output.error).toBe('SUBMISSION_CHANGED');
  expect(output.submission).toBeUndefined();
  expect(output.verification).toBeUndefined();
});

test('the submitted diff receipt survives subsequent workspace changes', async () => {
  const b = binding(), executor = new FakeExecutor();
  const host = scripted(db, executor, b, [[call('submit', 'finish', {})]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const shown = JSON.parse(host.seen[1]!.messages.find(m => m.toolCallId === 'submit')!.content);
  const candidate = await executor.inspectOperation(b, shown.submission.operationId);
  const bytes = await executor.readArtifact(b, shown.submission.receipt);
  expect(candidate?.afterSha256).toBe(shown.verification.workspaceSha256);
  expect(candidate?.result).toEqual({ diff: '' });
  const { revision } = await executor.prepareWorkspace(b, 'clamp', 'python-clamp');
  const changed = await executor.startOperation({ binding: b, operationId: randomUUID(), expectedRevision: revision,
    toolKind: 'apply_patch', args: { files: { 'later.txt': 'later' } }, deadlineMs: Date.now() + 20000 });
  expect(changed.status).toBe('SUCCEEDED');
  expect(changed.afterSha256).not.toBe(shown.verification.workspaceSha256);
  expect(await executor.readArtifact(b, shown.submission.receipt)).toEqual(bytes);
  expect(await executor.inspectOperation(b, shown.submission.operationId)).toEqual(candidate);
});
