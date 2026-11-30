import { createEvidenceRegistry } from 'context/evidence';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { mintGrant } from 'executor/grant';
import { createRace } from '../../common/race.js';
import { sqlLeaseStore } from 'executor/leases';
import { connectRunner } from 'executor/runnerClient';
import { RunnerExecutor } from 'executor/runnerExecutor';
import { LocalAssignmentAuthority, readJournalIdentity } from '../../../packages/executor/src/assignment.js';
import { assign, binding, bounded, call, database, scripted } from './support.js';

const command = (code: string) => ({ command: ['python', '-I', '-B', '-c', code] });
const old = 'alpha-before';
const file = 'example #1.txt';
const stable = 'keep.txt';
const digest = createHash('sha256').update(old).digest('hex');
const init = call('init', 'run_command', command("open('example #1.txt','w').write('alpha-before');open('keep.txt','w').write('untouched')"));
const read = call('anchor', 'read_file', { path: file, start_line: 1, end_line: 1 });

describe.skipIf(process.env.HOLDFAST_REAL_RUNNER !== '1')('deployed rootless coding workspace', () => {
  let db: Awaited<ReturnType<typeof database>>;
  let client: ReturnType<typeof connectRunner>;
  let executor: RunnerExecutor;
  let deployment: NonNullable<Parameters<typeof assign>[2]>;
  let limits: typeof bounded;
  let competitor: (b: ReturnType<typeof binding>, path: string, suffix: string) => Promise<{
    plane: 'runner'; socketPath: string; binding: ReturnType<typeof binding> & { capabilityGrant: string };
    sourceId: string; profileId: string; path: string; suffix: string;
  }>;
  async function assignedWorkspace(b: ReturnType<typeof binding>) {
    return { ...await assign(db, b, deployment), limits };
  }
  beforeAll(async () => {
    db = await database();
    const cfg = JSON.parse(await readFile('/home/postedism/Desktop/holdfast-data/runner-deploy/var/local/runner.json', 'utf8'));
    expect(cfg.docker_host).toBe('unix:///run/user/1000/holdfast-runner-docker.sock');
    expect(cfg.allow_test_backend).toBe(false);
    const profile = cfg.profiles['python-clamp'];
    limits = { network: 'none', memoryBytes: profile.memory_bytes, workspaceBytes: profile.workspace_quota_bytes,
      pids: profile.pids, cpus: profile.cpus };
    client = connectRunner({ socketPath: cfg.server.unix_socket,
      protoPath: fileURLToPath(new URL('../../../runner/proto/runner/v1/runner.proto', import.meta.url)) });
    const signingKey = await readFile(cfg.signing_key_file), journalId = await readJournalIdentity(cfg.journal_path);
    competitor = async (b, path, suffix) => {
      const now = Date.now();
      const capabilityGrant = mintGrant({ ...b, permissions: ['prepare', 'inspect', 'execute'],
        issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60000).toISOString() }, signingKey);
      return { plane: 'runner', socketPath: cfg.server.unix_socket, binding: { ...b, capabilityGrant },
        sourceId: 'clamp', profileId: 'python-clamp', path, suffix };
    };
    deployment = { wire: client, journalId, authority: new LocalAssignmentAuthority(cfg.journal_path, journalId, signingKey) };
    executor = new RunnerExecutor({ client, signingKey,
      leases: sqlLeaseStore(db.pool), runner: 'coding-test', policyVersion: 'coding-real-v1' });
  }, 180_000);
  afterAll(async () => { client?.close(); await db?.close(); });

  test('the competing client wins between a real mounted-pool read and conditional patch', async () => {
    const b = binding(), path = 'app.py', suffix = '\n# concurrent pool edit\n';
    const dir = await mkdtemp(join(tmpdir(), 'hfdev-b51-pool-'));
    async function readCurrent() {
      const ws = await executor.prepareWorkspace(b, 'clamp', 'python-clamp');
      const operationId = randomUUID(), deadlineMs = Date.now() + 15000;
      let op = await executor.startOperation({ binding: b, toolKind: 'read_file', args: { path },
        operationId, expectedRevision: ws.revision, deadlineMs });
      while (['PREPARED', 'RUNNING'].includes(op.status) && Date.now() < deadlineMs) {
        await delay(25);
        op = (await executor.inspectOperation(b, operationId))!;
      }
      expect(op.status).toBe('SUCCEEDED');
      return { file: op.result as { content: string; sha256: string }, revision: op.afterRevision! };
    }
    try {
      await assignedWorkspace(b);
      try {
        const before = await readCurrent();
        const race = await createRace('file://' + b.workspaceId + '/' + path, 'ii', { runId: b.runId, dir },
          () => competitor(b, path, suffix));
        await race.reach('ii');
        const operationId = randomUUID(), expectedRevision = Number(race.receipt!.revision);
        expect(expectedRevision).toBe(before.revision + 1);
        await expect(executor.startOperation({ binding: b, toolKind: 'apply_patch', operationId, expectedRevision,
          args: { files: [{ path, expected_sha256: before.file.sha256, content: 'agent edit' }] }, deadlineMs: Date.now() + 15000 }))
          .rejects.toMatchObject({ code: 'conflict' });
        expect(await executor.inspectOperation(b, operationId)).toBeNull();
        const after = await readCurrent();
        expect(after.revision).toBe(expectedRevision);
        expect(after.file.content).toBe(before.file.content + suffix);
        expect(after.file.sha256).toBe(race.receipt!.after);
      } finally { await executor.releaseWorkspace(b); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 30000);

  test('a NUL in file content leaves the paid receipts and other search hits usable', async () => {
    const b = binding(), path = 'codes.dat', text = 'binary\0needle';
    const seed = command("open('valid.txt','w').write('plain needle');open('codes.dat','wb').write(b'binary'+bytes([0])+b'needle')");
    const host = scripted(db, executor, b, [[call('make', 'run_command', seed)],
      [call('s', 'search_code', { query: 'needle' }), call('r', 'read_file', { path }), call('d', 'get_diff', {})]],
    undefined, await assignedWorkspace(b));
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const messages = host.seen.at(-1)!.messages;
      const shown = (id: string) => JSON.parse(messages.find(m => m.toolCallId === id)!.content);
      expect(shown('s').matches).toContainEqual({ path: 'valid.txt', line: 1, text: 'plain needle' });
      expect(shown('s').unavailable).toContainEqual({ path, line: 1, error: 'EVIDENCE_UNAVAILABLE' });
      expect(Buffer.from(shown('r').content_base64, 'base64').toString()).toBe(text);
      expect(shown('d').preview).toContain('codes.dat');
      const claims = await db.pool.query("SELECT result_json r FROM actions WHERE run_id=$1 AND tool='reconcile'", [b.runId]);
      for (const tool of ['search_code', 'read_file', 'get_diff']) {
        const claim = claims.rows.find(row => row.r.original.toolKind === tool)!.r;
        expect(claim).toMatchObject({ outcome: 'receipt', operation: { status: 'SUCCEEDED' } });
        const recorded = await executor.readArtifact(b, claim.operation.receiptRef);
        expect(JSON.stringify(JSON.parse(Buffer.from(recorded).toString()).result)).toContain('\\u0000');
      }
      expect(await host.registry.rows(b.runId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ toolCallId: 's', stale: false }), expect.objectContaining({ toolCallId: 'r', stale: false }),
      ]));
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test.each(['a', '<'])('short ranges and diff previews survive receipt encoding with %s', async fill => {
    const b = binding(), path = 'format.txt', first = 'focus-marker';
    const seed = command(`open('format.txt','w').write('focus-marker'+chr(10)+'${fill}'*185000)`);
    const host = scripted(db, executor, b, [[call('make', 'run_command', seed)],
      [call('r', 'read_file', { path, start_line: 1, end_line: 1 }), call('s', 'search_code', { query: first }), call('d', 'get_diff', {})]],
    undefined, await assignedWorkspace(b));
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const messages = host.seen.at(-1)!.messages;
      const shown = (id: string) => JSON.parse(messages.find(m => m.toolCallId === id)!.content);
      expect(shown('r')).toMatchObject({ path, content: first });
      expect(shown('s').matches).toEqual([{ path, line: 1, text: first }]);
      expect(await host.registry.rows(b.runId)).toHaveLength(2);
      const diff = shown('d');
      expect(diff.truncated).toBe(true);
      expect(diff.preview).toContain(first);
      expect(Buffer.byteLength(diff.preview)).toBeLessThanOrEqual(16384);
      const { rows } = await db.pool.query("SELECT action_key FROM actions WHERE run_id=$1 AND tool='get_diff'", [b.runId]);
      const op = await executor.inspectOperation(b, rows[0]!.action_key);
      expect(op?.result === undefined).toBe(fill === '<');
      expect(diff.receipt).toBe(op!.receiptRef);
      const receipt = JSON.parse(Buffer.from(await executor.readArtifact(b, diff.receipt)).toString());
      expect(receipt.result.files[0].after).toBe(first + '\n' + fill.repeat(185000));
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test('apply_patch with a stale expected_sha256 is rejected and the anchor becomes stale', async () => {
    const b = binding();
    const patch = { files: [{ path: file, expected_sha256: digest, content: 'incorrect replacement' }] };
    // The external writer acts after the pre-model refresh, before patch admission.
    let raced = false;
    const host = scripted(db, executor, b, [[init], [read], [call('patch', 'apply_patch', patch)], [call('reread', 'read_file', { path: file })]],
      { name: 'race', hooks: [{ name: 'race', events: ['PreTool'], timeoutMs: 30000, async run(ctx, raw) {
        if (ctx.event === 'PreTool' && (raw as {name: string}).name === 'apply_patch' && !raced) {
          raced = true;
          const ws = await executor.prepareWorkspace(b, 'clamp', 'python-clamp');
          let op = await executor.startOperation({ binding: b, operationId: b.workspaceId + '-race', expectedRevision: ws.revision,
            toolKind: 'run_command', args: command("open('example #1.txt','w').write('external winner')"), deadlineMs: Date.now() + 20000 });
          while (['RUNNING', 'PREPARED'].includes(op.status)) {
            await new Promise(done => setTimeout(done, 100));
            op = (await executor.inspectOperation(b, op.operationId))!;
          }
          if (op.status !== 'SUCCEEDED') throw Error('external writer failed');
        }
        return { kind: 'allow' };
      } }] }, await assignedWorkspace(b));
    try {
      expect((await host.run()).status).toBe('DONE');
      const final = host.seen.at(-1)!.messages;
      expect(raced).toBe(true);
      expect(final.find(m => m.toolCallId === 'patch')?.content).toContain('PRECONDITION_FAILED');
      expect(final.find(m => m.toolCallId === 'reread')?.content).toContain('external winner');
      expect(final.find(m => m.toolCallId === 'anchor')?.content).toContain('[stale:');
      const rows = await host.registry.rows(b.runId);
      expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ toolCallId: 'anchor', stale: true }),
        expect.objectContaining({ toolCallId: 'reread', stale: false })]));
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test('run_command that changes a file marks its anchors stale after hash_files and withholds them from the next model call', async () => {
    const b = binding();
    let atPost: string[] = [];
    const host = scripted(db, executor, b, [[init], [read, call('keep', 'read_file', { path: stable })],
      [call('change', 'run_command', command("open('example #1.txt','w').write('omega')"))]],
      { name: 'observer', hooks: [{ name: 'observe-after-command', events: ['PostTool'], async run(_ctx, raw) {
        if ((raw as {id: string}).id === 'change')
          atPost = (await host.registry.rows(b.runId)).filter(r => r.stale).map(r => r.toolCallId!);
        return { kind: 'allow' };
      } }] }, await assignedWorkspace(b));
    try {
      expect((await host.run()).status).toBe('DONE');
      expect(atPost).toEqual(['anchor']);
      const before = host.seen[2]!.messages.find(m => m.toolCallId === 'anchor');
      expect(before?.content).toContain(old);
      const after = host.seen[3]!.messages;
      const stub = after.find(m => m.toolCallId === 'anchor')?.content;
      expect(stub).toContain('file://' + b.workspaceId + '/example%20%231.txt#L1-L1');
      expect(stub).not.toContain(old);
      expect(after.find(m => m.toolCallId === 'keep')?.content).toContain('untouched');
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);
  test('search anchors survive an unchanged file and retire after a checked edit or deletion', async () => {
    const b = binding();
    const host = scripted(db, executor, b, [[init], [call('search', 'search_code', { query: old })],
      [call('edit', 'apply_patch', { files: [{ path: file, expected_sha256: digest, content: 'updated value' }] })],
      [call('new', 'read_file', { path: file })],
      [call('delete', 'run_command', command("import os; os.remove('example #1.txt')"))]],
      undefined, await assignedWorkspace(b));
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      expect(host.seen[2]!.messages.find(m => m.toolCallId === 'search')?.content).toContain(old);
      expect(host.seen[3]!.messages.find(m => m.toolCallId === 'search')?.content).toContain('[stale:');
      expect(host.seen[4]!.messages.find(m => m.toolCallId === 'new')?.content).toContain('updated value');
      expect(host.seen[5]!.messages.find(m => m.toolCallId === 'new')?.content).toContain('[stale:');
      const claims = await db.pool.query("SELECT result_json->'original'->>'toolKind' AS kind,result_json->>'outcome' AS outcome FROM actions WHERE run_id=$1 AND tool='reconcile'", [b.runId]);
      expect(claims.rows).toEqual(expect.arrayContaining([{ kind: 'apply_patch', outcome: 'receipt' }]));
      expect((await host.registry.rows(b.runId)).map(r => [r.toolCallId, r.stale])).toEqual([['search', true], ['new', true]]);
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test('a rejected admission and a nonzero shell exit both return actionable diagnostics', async () => {
    const b = binding(), edit = { path: 'new.txt', expected_sha256: 'absent', content: 'new' };
    const host = scripted(db, executor, b, [[call('bad', 'apply_patch', { files: [edit, edit] })],
      [call('test', 'run_command', command("import sys; print('fixture comparison failed', file=sys.stderr); sys.exit(1)"))]],
    undefined, await assignedWorkspace(b));
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const messages = host.seen.at(-1)!.messages;
      expect(JSON.parse(messages.find(m => m.toolCallId === 'bad')!.content)).toMatchObject({ status: 'FAILED', error: 'invalid_argument' });
      expect(JSON.parse(messages.find(m => m.toolCallId === 'test')!.content)).toMatchObject({
        status: 'FAILED', result: { exit_code: 1, output: 'fixture comparison failed\n' },
      });
      const { rows } = await db.pool.query("SELECT action_key FROM actions WHERE run_id=$1 AND tool='apply_patch'", [b.runId]);
      expect(await executor.inspectOperation(b, rows[0]!.action_key)).toBeNull();
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test('binary console diagnostics retain their exit code, bytes and truncation flag', async () => {
    const b = binding(), raw = Buffer.from([97, 0, 98, 255, 10]);
    const host = scripted(db, executor, b, [[call('cmd', 'run_command',
      command("import sys; sys.stderr.buffer.write(bytes([97, 0, 98, 255, 10])); sys.exit(7)"))]], undefined, await assignedWorkspace(b));
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const result = JSON.parse(host.seen[1]!.messages.find(m => m.toolCallId === 'cmd')!.content);
      expect(result).toMatchObject({ status: 'FAILED', result: { exit_code: 7, truncated: false, output_base64: raw.toString('base64') } });
      expect(result.result.output).toContain('a\\0b');
      const paid = (await db.pool.query("SELECT result_json FROM actions WHERE run_id=$1 AND tool='run_command'", [b.runId])).rows[0]!;
      expect(paid.result_json).toEqual(result);
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test('a mixed search returns only independently verified matches and marks the missing evidence', async () => {
    const b = binding(), query = 'SEEK-FIXTURE', good = 'exact text SEEK-FIXTURE';
    const seed = command("open('alpha.txt','w').write('exact text SEEK-FIXTURE'); open('icon.dat','wb').write(bytes([255])+b'SEEK-FIXTURE')");
    const host = scripted(db, executor, b, [[call('seed', 'run_command', seed)], [call('hits', 'search_code', { query })],
      [call('edit', 'run_command', command("open('alpha.txt','w').write('new')"))]], undefined, await assignedWorkspace(b));
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const shown = host.seen[2]!.messages.find(m => m.toolCallId === 'hits')!;
      expect(JSON.parse(shown.content)).toEqual({ matches: [{ path: 'alpha.txt', line: 1, text: good }], truncated: false,
        unavailable: [{ path: 'icon.dat', line: 1, error: 'EVIDENCE_UNAVAILABLE' }] });
      expect(shown.content).not.toContain('\ufffd');
      const later = host.seen[3]!.messages.find(m => m.toolCallId === 'hits')!.content;
      expect(later).toContain('[stale:');
      expect(later).not.toContain(good);
      expect(await host.registry.rows(b.runId)).toMatchObject([{ toolCallId: 'hits', stale: true,
        resourceUri: 'file://' + b.workspaceId + '/alpha.txt#L1-L1' }]);
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test('a clipped search preview and a full line read have identical evidence versions', async () => {
    const b = binding(), path = 'long.txt', marker = 'needle-at-end';
    const host = scripted(db, executor, b, [[call('seed', 'run_command', command("open('long.txt','w').write('a'*4096+'needle-at-end')"))],
      [call('hit', 'search_code', { query: marker })], [call('line', 'read_file', { path, start_line: 1, end_line: 1 })]],
    undefined, await assignedWorkspace(b));
    try {
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const [hit, line] = await host.registry.rows(b.runId);
      expect(hit).toMatchObject({ toolCallId: 'hit', stale: false, resourceUri: line!.resourceUri, version: line!.version });
      const fullHash = createHash('sha256').update('a'.repeat(4096) + marker).digest('hex');
      expect(line!.version).toBe(fullHash + ':' + fullHash);
      const shown = JSON.parse(host.seen.at(-1)!.messages.find(m => m.toolCallId === 'hit')!.content);
      expect(shown.matches[0].text).toBe('a'.repeat(4096));
    } finally { await executor.releaseWorkspace(b); }
  }, 90000);

  test.each([
    call('list', 'list_files', {}), call('read', 'read_file', { path: 'app.py', start_line: 1, end_line: 1 }),
    call('search', 'search_code', { query: 'def clamp' }), call('diff', 'get_diff', {}),
  ])('cold startup returns the original $name receipt after SIGKILL', async toolCall => {
    const b = binding(), sessionId = randomUUID(), dir = await mkdtemp(join(tmpdir(), 'hfdev-b3-1-read-'));
    const input = join(dir, 'input.json');
    const { publication } = await assign(db, b, deployment);
    const worker = (mode: string) => new Promise<{ code: number | null; signal: NodeJS.Signals | null; log: string }>((resolve, reject) => {
      const p = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./readWorker.ts', import.meta.url)), input, mode], {
        cwd: fileURLToPath(new URL('..', import.meta.url)), env: { ...process.env, HF_CODING_TEST_DB: db.url }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let log = '';
      p.stdout.on('data', buf => { log += buf; });
      p.stderr.on('data', buf => { log += buf; });
      p.on('error', reject);
      p.on('close', (code, signal) => resolve({ code, signal, log }));
    });
    try {
      await writeFile(input, JSON.stringify({ publication, sessionId, call: toolCall }), { mode: 0o600 });
      const first = await worker('start');
      expect(first.signal, first.log).toBe('SIGKILL');
      const { rows: [action] } = await db.pool.query('SELECT action_key,status FROM actions WHERE run_id=$1 AND tool=$2', [sessionId, toolCall.name]);
      expect(action!.status).toBe('PENDING');
      const receipt = await executor.inspectOperation(b, action!.action_key);
      expect(receipt?.status).toBe('SUCCEEDED');
      expect(receipt?.receiptRef).toBeTruthy();
      const resumed = await worker('restart');
      expect(resumed.code, resumed.log).toBe(0);
      const { rows: [run] } = await db.pool.query('SELECT status,budget_json cp FROM runs WHERE id=$1', [sessionId]);
      expect(run!.status).toBe('DONE');
      expect(run!.cp.used).toMatchObject({ modelCalls: 2, toolCalls: 1 });
      const shown = run!.cp.messages.find((m: { toolCallId?: string }) => m.toolCallId === toolCall.id);
      expect(JSON.parse(shown.content)).toEqual(receipt!.result);
      const { rows: claims } = await db.pool.query("SELECT result_json r FROM actions WHERE run_id=$1 AND tool='reconcile'", [sessionId]);
      expect(claims).toHaveLength(1);
      expect(claims[0]!.r.operation.receiptRef).toBe(receipt!.receiptRef);
      expect(claims[0]!.r.attempts).toHaveLength(1);
      expect(claims[0]!.r.attempts[0].sends).toBe(1);
      const anchors = await createEvidenceRegistry(db.pool).rows(sessionId);
      if (toolCall.name === 'read_file' || toolCall.name === 'search_code') {
        expect(anchors).toHaveLength(1);
        expect(anchors[0]).toMatchObject({ toolCallId: toolCall.id, stale: false, resourceUri: 'file://' + b.workspaceId + '/app.py#L1-L1' });
      } else expect(anchors).toEqual([]);
    } finally {
      try { await executor.releaseWorkspace(b); } finally { await rm(dir, { recursive: true, force: true }); }
    }
  }, 90000);
});
