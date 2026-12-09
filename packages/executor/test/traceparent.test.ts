import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { expect, test } from 'vitest';
import { configureTracing } from 'tracing/exporter';
import { activeTraceparent, withSessionTrace, withSpan } from 'tracing/span';
import { connectRunner, type RunnerBinding, type RunnerClient, type RunnerStartRequest } from '../src/runnerClient.js';

const protoPath = fileURLToPath(new URL('../../../runner/proto/runner/v1/runner.proto', import.meta.url));

function loadService(): grpc.ServiceDefinition {
  const def = protoLoader.loadSync(protoPath, { keepCase: false, longs: String, enums: String, defaults: true, oneofs: true });
  const loaded = grpc.loadPackageDefinition(def) as {
    holdfast: { runner: { v1: { RunnerService: grpc.ServiceClientConstructor } } };
  };
  return loaded.holdfast.runner.v1.RunnerService.service;
}

const binding = (): RunnerBinding => ({ tenantId: 'tenant', runId: 'run', workspaceId: 'ws', epoch: 1, capabilityGrant: 'grant' });

test('operation RPCs carry traceparent and lifecycle RPCs do not', async () => {
  const seen: { method: string; traceparent: string[]; tracestate: string[]; baggage: string[] }[] = [];
  const record = (method: string, call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
    seen.push({
      method,
      traceparent: call.metadata.get('traceparent').map(String),
      tracestate: call.metadata.get('tracestate').map(String),
      baggage: call.metadata.get('baggage').map(String),
    });
    if (method === 'prepare' || method === 'adopt' || method === 'stop' || method === 'seal' || method === 'release') {
      cb(null, { tenantId: { value: 'tenant' }, runId: { value: 'run' }, id: { value: 'ws' }, epoch: '1', revision: '1', workspace: { tenantId: { value: 'tenant' }, runId: { value: 'run' }, id: { value: 'ws' }, epoch: '1' }, sha256: 'ab'.repeat(32), artifact: {}, released: true, noActiveOperations: true });
      return;
    }
    cb(null, { request: call.request, status: 'OPERATION_STATUS_SUCCEEDED' });
  };
  const server = new grpc.Server();
  server.addService(loadService(), {
    prepareWorkspace: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('prepare', call, cb),
    adoptWorkspace: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('adopt', call, cb),
    startOperation: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('start', call, cb),
    inspectOperation: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('inspect', call, cb),
    cancelOperation: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('cancel', call, cb),
    stopWorkspace: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('stop', call, cb),
    sealSnapshot: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('seal', call, cb),
    releaseWorkspace: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => record('release', call, cb),
    getArtifact: (call: { end: () => void }) => { call.end(); },
  });
  const sock = `/tmp/hf-b61-trace-${process.pid}.sock`;
  rmSync(sock, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.bindAsync(`unix://${sock}`, grpc.ServerCredentials.createInsecure(), err => (err ? reject(err) : resolve()));
  });
  const tracing = configureTracing({ exporter: { export(_spans, callback) { callback({ code: 0 }); }, async shutdown() {} } });
  let client: RunnerClient | undefined;
  const sessionId = randomUUID();
  const parent = createHash('sha256').update(`holdfast.trace.v1:${sessionId}`).digest('hex').slice(32, 48);
  const args = Buffer.from('{}');
  const start: RunnerStartRequest = {
    binding: binding(), operationId: 'op-1', expectedRevision: 1, toolKind: 'list_files',
    canonicalArgsJson: args, argsSha256: createHash('sha256').update(args).digest('hex'),
    policyVersion: 'v1', deadline: new Date(Date.now() + 60_000),
  };
  try {
    client = connectRunner({ socketPath: sock, protoPath, deadlineMs: 5_000 });
    await client.inspectOperation(binding(), 'outside');
    let header = '';
    await withSessionTrace(sessionId, () => withSpan('tool', { 'holdfast.operation_id': 'op-1' }, async () => {
      header = activeTraceparent() ?? '';
      await client!.startOperation(start);
      await client!.inspectOperation(binding(), 'op-1');
      await client!.cancelOperation(binding(), 'op-1');
      await client!.prepareWorkspace(binding(), 'src', 'profile');
      await client!.adoptWorkspace(binding());
      await client!.stopWorkspace(binding());
      await client!.sealSnapshot(binding());
      await client!.releaseWorkspace(binding());
    }));
    expect(header).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(header.slice(36, 52)).not.toBe(parent);
    expect(seen.map(row => row.method)).toEqual(['inspect', 'start', 'inspect', 'cancel', 'prepare', 'adopt', 'stop', 'seal', 'release']);
    expect(seen[0]?.traceparent).toEqual([]);
    for (const row of seen.slice(1, 4)) {
      expect(row.traceparent).toEqual([header]);
      expect(row.tracestate).toEqual([]);
      expect(row.baggage).toEqual([]);
    }
    for (const row of seen.slice(4)) {
      expect(row.traceparent).toEqual([]);
      expect(row.tracestate).toEqual([]);
      expect(row.baggage).toEqual([]);
    }
  } finally {
    client?.close();
    server.forceShutdown();
    rmSync(sock, { force: true });
    await tracing.shutdown();
  }
});
