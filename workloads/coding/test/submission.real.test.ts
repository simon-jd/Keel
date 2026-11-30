import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, cp, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { sqlLeaseStore } from 'executor/leases';
import { connectRunner } from 'executor/runnerClient';
import { RunnerExecutor } from 'executor/runnerExecutor';
import { LocalAssignmentAuthority, readJournalIdentity } from '../../../packages/executor/src/assignment.js';
import { assign, binding, call, database, scripted } from './support.js';

describe.skipIf(process.env.HOLDFAST_REAL_RUNNER !== '1')('verified candidate receipts', () => {
  const runner = fileURLToPath(new URL('../../../runner/', import.meta.url));
  const source = join(runner, 'testdata/repairs/clamp/source');
  let db: Awaited<ReturnType<typeof database>>;
  beforeAll(async () => { db = await database(); }, 90000);
  afterAll(async () => { await db?.close(); });

  test.each(['text', 'invalid UTF-8', 'released'])('replay the published files on a clean checkout (%s)', async scenario => {
    const binary = scenario === 'invalid UTF-8';
    const dir = await mkdtemp(join(tmpdir(), 'hfdev-b3-1-candidate-'));
    const socketPath = join(dir, 'rpc'), journal = join(dir, 'journal'), key = randomBytes(32);
    let server: ReturnType<typeof spawn> | undefined, stopped: Promise<void> | undefined;
    let wire: ReturnType<typeof connectRunner> | undefined;
    try {
      await writeFile(join(dir, 'key'), key, { mode: 0o600 });
      await writeFile(join(dir, 'cfg.json'), JSON.stringify({ root_dir: join(dir, 'work'), journal_path: journal,
        artifact_root: join(dir, 'blobs'), signing_key_file: join(dir, 'key'), server: { unix_socket: socketPath },
        sources: { clamp: source }, profiles: { 'python-clamp': { id: 'python-clamp', verify_command: ['true'] } }, allow_test_backend: true }));
      // The no-process backend isolates command execution. Candidate construction,
      // revision checks, diff encoding and artifact downloads use the Go runner.
      server = spawn('/home/postedism/Desktop/holdfast-data/runner-deploy/bin/holdfast-runner', ['-config', join(dir, 'cfg.json')],
        { stdio: 'ignore', env: { ...process.env, FORGE_METRICS_LISTEN: '127.0.0.1:0', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '' } });
      stopped = new Promise<void>(resolve => { server!.once('close', () => resolve()); });
      for (let i = 0; i < 150 && !(await stat(socketPath).catch(() => null))?.isSocket(); i++) {
        if (server.exitCode !== null) throw Error('fixture runner exited during startup');
        await delay(30);
      }
      wire = connectRunner({ socketPath, protoPath: join(runner, 'proto/runner/v1/runner.proto') });
      const b = binding(), journalId = await readJournalIdentity(journal);
      const allocation = await assign(db, b, { wire, journalId, authority: new LocalAssignmentAuthority(journal, journalId, key) });
      const executor = new RunnerExecutor({ client: wire, signingKey: key, leases: sqlLeaseStore(db.pool), runner: 'coding-test', policyVersion: 'fixture' });
      let released = false;
      const download = executor.readArtifact.bind(executor);
      if (scenario === 'released') {
        executor.readArtifact = async (binding, ref) => {
          const bytes = await download(binding, ref);
          if (!released) {
            await executor.releaseWorkspace(binding);
            released = true;
          }
          return bytes;
        };
      }
      try {
        const checkout = join(dir, 'work/workspaces', b.workspaceId), file = 'example.txt';
        const bytes = binary ? Buffer.from([0xff, 0x31]) : Buffer.from('source \ufffd\n');
        await unlink(join(checkout, 'app.py'));
        await writeFile(join(checkout, file), bytes, { mode: 0o755 });
        const turns = [[call('submit', 'finish', {})]];
        if (scenario === 'released') turns.unshift([call('source', 'read_file', { path: file })]);
        const host = scripted(db, executor, b, turns, undefined, allocation);
        expect(await host.run()).toMatchObject({ status: 'DONE' });
        const result = JSON.parse(host.seen.at(-1)!.messages.find(m => m.toolCallId === 'submit')!.content);
        const claim = (await db.pool.query("SELECT result_json->'operation' op FROM actions WHERE run_id=$1 AND tool='reconcile' AND result_json->'original'->>'toolKind'='verify'", [b.runId])).rows[0]!.op;
        expect(claim.status).toBe('SUCCEEDED');
        if (binary) {
          expect(result.error).toBe('SUBMISSION_UNREPRESENTABLE');
          expect(result.submission).toBeUndefined();
          expect(result.verification).toBeUndefined();
          return;
        }
        const receipt = JSON.parse(Buffer.from(await executor.readArtifact(b, result.submission.receipt)).toString('utf8'));
        if (scenario === 'released') {
          expect(released).toBe(true);
          const sourceMessage = host.seen.at(-1)!.messages.find(m => m.toolCallId === 'source');
          expect(sourceMessage?.content).toContain('[stale:');
          expect(receipt.result.base_hash).toBe(allocation.request.sourceDigest);
          const verified = JSON.parse(Buffer.from(await download(b, claim.receiptRef)).toString());
          expect(verified.after_hash).toBe(receipt.result.workspace_hash);
        }
        const clean = join(dir, 'replay');
        await cp(source, clean, { recursive: true });
        for (const change of receipt.result.files) {
          const path = join(clean, change.path);
          if (change.deleted) await unlink(path);
          else { await writeFile(path, change.after ?? ''); await chmod(path, change.after_executable ? 0o755 : 0o644); }
        }
        expect(await readFile(join(clean, file))).toEqual(bytes);
        expect(await stat(join(clean, 'app.py')).catch(() => null)).toBeNull();
        const executable = Boolean((await stat(join(clean, file))).mode & 0o111);
        const fileHash = createHash('sha256').update(await readFile(join(clean, file))).digest('hex');
        const tree = createHash('sha256').update(Buffer.byteLength(file) + ':' + file + ':' + fileHash + ':' + executable + '\n').digest('hex');
        expect(tree).toBe(claim.afterSha256);
        expect(tree).toBe(result.submission.workspaceSha256);
      } finally { if (!released) await executor.releaseWorkspace(b); }
    } finally {
      wire?.close();
      if (server && server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
      await stopped;
      await rm(dir, { recursive: true, force: true });
    }
  }, 90000);
});
