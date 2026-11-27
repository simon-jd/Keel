import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { expect, test } from 'vitest';
import { connectRunner, RunnerError, type RunnerArtifactRef, type RunnerBinding, type RunnerClient, type RunnerStartRequest } from '../src/runnerClient.js';

const protoPath = fileURLToPath(new URL('../../../runner/proto/runner/v1/runner.proto', import.meta.url));

interface StatusFile {
  cases: { name: string; code: number; message: string; reason: string; domain: string; detailsHex: string }[];
}

function loadService(): grpc.ServiceDefinition {
  const def = protoLoader.loadSync(protoPath, { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true });
  const loaded = grpc.loadPackageDefinition(def) as {
    holdfast: { runner: { v1: { RunnerService: grpc.ServiceClientConstructor } } };
  };
  return loaded.holdfast.runner.v1.RunnerService.service;
}

function listen(server: grpc.Server, sock: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.bindAsync(`unix://${sock}`, grpc.ServerCredentials.createInsecure(), (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

const binding = (over: Partial<RunnerBinding> = {}): RunnerBinding => ({
  tenantId: 'tenant', runId: 'run', workspaceId: 'ws', epoch: 1, capabilityGrant: 'grant', ...over,
});

test('ids outside [A-Za-z0-9_-]{1,128} are rejected before any RPC', async () => {
  const calls = { n: 0 };
  const hit = (): void => { calls.n += 1; };
  const unary = (_call: unknown, cb: (err: { code: number; details: string }) => void): void => {
    hit();
    cb({ code: grpc.status.INTERNAL, details: 'unexpected rpc' });
  };
  const server = new grpc.Server();
  server.addService(loadService(), {
    prepareWorkspace: unary, adoptWorkspace: unary, startOperation: unary, inspectOperation: unary,
    cancelOperation: unary, stopWorkspace: unary, sealSnapshot: unary, releaseWorkspace: unary,
    getArtifact: (call: { end: () => void }) => { hit(); call.end(); },
  });
  const sock = `/tmp/hf-b03-id-${process.pid}.sock`;
  rmSync(sock, { force: true });
  await listen(server, sock);
  let client: RunnerClient | undefined;
  try {
    client = connectRunner({ socketPath: sock, protoPath, deadlineMs: 5_000 });
    const bad = ['', 'a'.repeat(129), 'has space', 'a/b', 'a.b', '你好', 'a:b', 'a\n'];
    for (const id of bad) {
      await expect(client.inspectOperation(binding(), id)).rejects.toBeInstanceOf(RunnerError);
      await expect(client.inspectOperation(binding({ tenantId: id }), 'ok')).rejects.toBeInstanceOf(RunnerError);
      await expect(client.prepareWorkspace(binding({ workspaceId: id }), 'src', 'profile')).rejects.toBeInstanceOf(RunnerError);
      await expect(client.releaseWorkspace(binding({ runId: id }))).rejects.toBeInstanceOf(RunnerError);
    }
    const args = Buffer.from('{}');
    const start: RunnerStartRequest = {
      binding: binding({ runId: 'bad id' }),
      operationId: 'op',
      expectedRevision: 1,
      toolKind: 'list_files',
      canonicalArgsJson: args,
      argsSha256: createHash('sha256').update(args).digest('hex'),
      policyVersion: 'v1',
      deadline: new Date(Date.now() + 60_000),
    };
    await expect(client.startOperation(start)).rejects.toBeInstanceOf(RunnerError);
    await expect(client.cancelOperation(binding(), 'a'.repeat(129))).rejects.toBeInstanceOf(RunnerError);
    await expect(client.getArtifact(binding({ tenantId: 'has space' }), {
      tenantId: 'tenant', runId: 'run', kind: 'receipt', objectKey: 'k', sha256: 'ab'.repeat(32), byteSize: 1,
    })).rejects.toBeInstanceOf(RunnerError);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.n).toBe(0);

    await expect(client.inspectOperation(binding(), 'ok')).rejects.toBeTruthy();
    await expect(client.inspectOperation(binding(), 'a'.repeat(128))).rejects.toBeTruthy();
    await expect(client.inspectOperation(binding({ workspaceId: 'A-z_0' }), 'op_1')).rejects.toBeTruthy();
    expect(calls.n).toBe(3);
  } finally {
    client?.close();
    server.forceShutdown();
    rmSync(sock, { force: true });
  }
});

test('getArtifact rejects an oversized ref before RPC and a stream that misses the ref', async () => {
  const seen: string[] = [];
  const server = new grpc.Server();
  server.addService(loadService(), {
    getArtifact: (call: { request: { ref?: { objectKey?: string } }; write: (chunk: { data: Buffer }) => void; end: () => void }) => {
      const key = call.request.ref?.objectKey ?? '';
      seen.push(key);
      if (key === 'short') call.write({ data: Buffer.from('wxyz') });
      else if (key === 'over') call.write({ data: Buffer.from('abcd') });
      else if (key === 'badsha') call.write({ data: Buffer.from('ok') });
      else if (key === 'ok') {
        call.write({ data: Buffer.from('ab') });
        call.write({ data: Buffer.alloc(0) });
        call.write({ data: Buffer.from('cd') });
      }
      call.end();
    },
  });
  const sock = `/tmp/hf-b03-art-${process.pid}.sock`;
  rmSync(sock, { force: true });
  await listen(server, sock);
  let client: RunnerClient | undefined;
  const ref = (over: Partial<RunnerArtifactRef>): RunnerArtifactRef => ({
    tenantId: 'tenant', runId: 'run', kind: 'receipt', objectKey: 'k', sha256: 'ab'.repeat(32), byteSize: 1, ...over,
  });
  const sha = (body: string): string => createHash('sha256').update(body).digest('hex');
  try {
    client = connectRunner({ socketPath: sock, protoPath, deadlineMs: 5_000 });
    await expect(client.getArtifact(binding(), ref({ byteSize: 64 * 1024 * 1024 + 1 }))).rejects.toMatchObject({
      name: 'RunnerError', reason: 'invalid_argument',
    });
    expect(seen).toEqual([]);

    await expect(client.getArtifact(binding(), ref({ objectKey: 'boundary', byteSize: 64 * 1024 * 1024 }))).rejects.toMatchObject({
      reason: 'conflict',
    });
    await expect(client.getArtifact(binding(), ref({ objectKey: 'short', byteSize: 99 }))).rejects.toMatchObject({
      reason: 'conflict',
    });
    await expect(client.getArtifact(binding(), ref({ objectKey: 'over', byteSize: 3 }))).rejects.toMatchObject({
      reason: 'conflict',
    });
    await expect(client.getArtifact(binding(), ref({ objectKey: 'badsha', byteSize: 2, sha256: sha('no') }))).rejects.toMatchObject({
      reason: 'conflict',
    });
    const body = await client.getArtifact(binding(), ref({ objectKey: 'ok', byteSize: 4, sha256: sha('abcd') }));
    expect(Buffer.from(body)).toEqual(Buffer.from('abcd'));
    const empty = await client.getArtifact(binding(), ref({ objectKey: 'zero', byteSize: 0, sha256: sha('') }));
    expect(empty.byteLength).toBe(0);
    expect(seen).toEqual(['boundary', 'short', 'over', 'badsha', 'ok', 'zero']);
  } finally {
    client?.close();
    server.forceShutdown();
    rmSync(sock, { force: true });
  }
});

test('ErrorInfo with domain holdfast.runner is decoded into a typed error', async () => {
  const file = fileURLToPath(new URL('../testdata/status.json', import.meta.url));
  const doc = JSON.parse(readFileSync(file, 'utf8')) as StatusFile;
  const byName = new Map(doc.cases.map((c) => [c.name, c]));
  const server = new grpc.Server();
  server.addService(loadService(), {
    inspectOperation: (call: { request: { operationId?: { value?: string } } }, cb: (err: object) => void) => {
      const op = call.request.operationId?.value ?? '';
      const row = byName.get(op);
      if (!row) {
        cb({ code: grpc.status.INTERNAL, details: 'missing fixture' });
        return;
      }
      const metadata = new grpc.Metadata();
      metadata.set('grpc-status-details-bin', Buffer.from(row.detailsHex, 'hex'));
      cb({ code: row.code, details: row.message, metadata });
    },
  });
  const sock = `/tmp/hf-b03-err-${process.pid}.sock`;
  rmSync(sock, { force: true });
  await listen(server, sock);
  let client: RunnerClient | undefined;
  try {
    client = connectRunner({ socketPath: sock, protoPath, deadlineMs: 5_000 });
    const fence = await client.inspectOperation(binding(), 'fence').then(() => { throw new Error('expected rejection'); }, (err: unknown) => err);
    expect(fence).toBeInstanceOf(RunnerError);
    expect(fence).toMatchObject({ reason: 'lease_fenced', domain: 'holdfast.runner', grpcCode: 9, message: 'lease_fenced' });
    const other = await client.inspectOperation(binding(), 'other').then(() => { throw new Error('expected rejection'); }, (err: unknown) => err);
    expect(other).not.toBeInstanceOf(RunnerError);
    const meta = await client.inspectOperation(binding(), 'metadata').then(() => { throw new Error('expected rejection'); }, (err: unknown) => err);
    expect(meta).toBeInstanceOf(RunnerError);
    expect(meta).toMatchObject({ reason: 'conflict', domain: 'holdfast.runner', grpcCode: 10 });
  } finally {
    client?.close();
    server.forceShutdown();
    rmSync(sock, { force: true });
  }
});
