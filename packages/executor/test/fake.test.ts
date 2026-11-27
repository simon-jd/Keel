import { expect, test } from 'vitest';
import { ExecutorError, FakeExecutor } from '../src/fake.js';
import type { OperationRequest, WorkspaceBinding } from '../src/types.js';

const binding: WorkspaceBinding = { tenantId: 'tenant', runId: 'run', workspaceId: 'ws', epoch: 1 };
const deadlineMs = Date.now() + 60_000;

function request(over: Partial<OperationRequest> = {}): OperationRequest {
  return { binding, operationId: 'op-1', expectedRevision: 1, toolKind: 'list_files', args: {}, deadlineMs, ...over };
}

test('same operationId and same request runs once', async () => {
  let runs = 0;
  const exec = new FakeExecutor({
    execute: () => {
      runs += 1;
      return { files: ['README'] };
    },
  });
  await exec.prepareWorkspace(binding, 'src', 'profile');
  const req = request({ args: { path: 'README', n: 1 } });
  const first = await exec.startOperation(req);
  const second = await exec.startOperation(request({ args: { n: 1, path: 'README' } }));
  expect(runs).toBe(1);
  expect(second).toEqual(first);
  expect(first).toMatchObject({ operationId: 'op-1', status: 'SUCCEEDED', result: { files: ['README'] } });
  expect(await exec.inspectOperation(binding, 'op-1')).toEqual(first);
});

test('same operationId with different args is a conflict', async () => {
  let runs = 0;
  const exec = new FakeExecutor({
    execute: (req) => {
      runs += 1;
      return { args: req.args };
    },
  });
  await exec.prepareWorkspace(binding, 'src', 'profile');
  const first = await exec.startOperation(request({ args: { path: 'a' } }));
  await expect(exec.startOperation(request({ args: { path: 'b' } }))).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(runs).toBe(1);
  expect(await exec.inspectOperation(binding, 'op-1')).toEqual(first);
});

test('expectedRevision mismatch is rejected', async () => {
  const exec = new FakeExecutor();
  const prepared = await exec.prepareWorkspace(binding, 'src', 'profile');
  expect(prepared.revision).toBe(1);
  expect(prepared.baselineSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(await exec.prepareWorkspace(binding, 'src', 'profile')).toEqual(prepared);
  await expect(exec.startOperation(request({ expectedRevision: prepared.revision + 1 }))).rejects.toMatchObject({ code: 'REVISION_MISMATCH' });
  expect(await exec.inspectOperation(binding, 'op-1')).toBeNull();
  const ok = await exec.startOperation(request({ toolKind: 'list_files', args: {} }));
  expect(ok).toMatchObject({ status: 'SUCCEEDED', afterRevision: 1, result: { files: [] } });
  await exec.releaseWorkspace(binding);
  await expect(exec.startOperation(request({ operationId: 'op-2' }))).rejects.toMatchObject({ code: 'FENCED' });
  await expect(exec.startOperation(request())).rejects.toMatchObject({ code: 'FENCED' });
  expect(await exec.inspectOperation(binding, 'op-1')).toMatchObject({ status: 'SUCCEEDED' });
});

test('one active operation per workspace', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let runs = 0;
  let inFlight = 0;
  const exec = new FakeExecutor({
    execute: async () => {
      runs += 1;
      inFlight += 1;
      try {
        await gate;
        return { ok: true };
      } finally {
        inFlight -= 1;
      }
    },
  });
  await exec.prepareWorkspace(binding, 'src', 'profile');
  const first = exec.startOperation(request({ operationId: 'op-1' }));
  const replay = await exec.startOperation(request({ operationId: 'op-1' }));
  expect(replay).toMatchObject({ operationId: 'op-1', status: 'RUNNING' });
  expect(runs).toBe(1);
  await expect(exec.startOperation(request({ operationId: 'op-2' }))).rejects.toMatchObject({ code: 'ACTIVE_OPERATION' });
  expect(runs).toBe(1);
  const cancelled = await exec.cancelOperation(binding, 'op-1');
  expect(cancelled.status).toBe('CANCELLED');
  expect(inFlight).toBe(1);
  await expect(exec.startOperation(request({ operationId: 'op-2' }))).rejects.toMatchObject({ code: 'ACTIVE_OPERATION' });
  expect(runs).toBe(1);
  expect(inFlight).toBe(1);
  release();
  await expect(first).resolves.toMatchObject({ operationId: 'op-1', status: 'CANCELLED' });
  expect(inFlight).toBe(0);
  const second = await exec.startOperation(request({ operationId: 'op-2' }));
  expect(second).toMatchObject({ operationId: 'op-2', status: 'SUCCEEDED', result: { ok: true } });
  expect(runs).toBe(2);
});

test('a CRASH rejection after cancel frees the workspace', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const exec = new FakeExecutor({
    execute: async (req) => {
      if (req.operationId !== 'op-1') return { ok: true };
      await gate;
      throw new ExecutorError('CRASH', 'from execute');
    },
  });
  await exec.prepareWorkspace(binding, 'src', 'profile');
  const first = exec.startOperation(request({ operationId: 'op-1' }));
  const rejected = expect(first).rejects.toMatchObject({ code: 'CRASH' });
  const cancelled = await exec.cancelOperation(binding, 'op-1');
  expect(cancelled.status).toBe('CANCELLED');
  release();
  await rejected;
  expect(await exec.inspectOperation(binding, 'op-1')).toMatchObject({ status: 'CANCELLED' });
  const next = await exec.startOperation(request({ operationId: 'op-2' }));
  expect(next.status).toBe('SUCCEEDED');
});

test('a CRASH inside execute leaves the operation RUNNING until cancel frees the workspace', async () => {
  const exec = new FakeExecutor({
    execute: (req) => {
      if (req.operationId === 'op-1') throw new ExecutorError('CRASH', 'died mid-operation');
      return { ok: true };
    },
  });
  await exec.prepareWorkspace(binding, 'src', 'profile');
  await expect(exec.startOperation(request({ operationId: 'op-1' }))).rejects.toMatchObject({ code: 'CRASH' });
  expect(await exec.inspectOperation(binding, 'op-1')).toMatchObject({ status: 'RUNNING' });
  await expect(exec.startOperation(request({ operationId: 'op-2' }))).rejects.toMatchObject({ code: 'ACTIVE_OPERATION' });
  expect((await exec.cancelOperation(binding, 'op-1')).status).toBe('CANCELLED');
  const next = await exec.startOperation(request({ operationId: 'op-2' }));
  expect(next.status).toBe('SUCCEEDED');
  await exec.releaseWorkspace(binding);
});

test('inspect after a simulated crash returns the stored result', async () => {
  let runs = 0;
  const exec = new FakeExecutor({
    execute: () => {
      runs += 1;
      return { marker: 'kept' };
    },
  });
  await exec.prepareWorkspace(binding, 'src', 'profile');
  exec.crashNextResponse();
  const req = request({ args: { marker: true } });
  await expect(exec.startOperation(req)).rejects.toMatchObject({ code: 'CRASH' });
  const inspected = await exec.inspectOperation(binding, req.operationId);
  expect(inspected).toMatchObject({ operationId: 'op-1', status: 'SUCCEEDED', result: { marker: 'kept' } });
  expect(inspected?.receiptRef).toMatch(/^[0-9a-f]{64}$/);
  const bytes = await exec.readArtifact(binding, inspected!.receiptRef!);
  expect(new TextDecoder().decode(bytes)).toContain('kept');
  const replay = await exec.startOperation(req);
  expect(replay).toEqual(inspected);
  expect(runs).toBe(1);
  expect(await exec.inspectOperation(binding, 'missing')).toBeNull();
});

test('a result that cannot be receipted fails the operation and frees the workspace', async () => {
  const exec = new FakeExecutor({
    execute: (req) => (req.operationId === 'op-1' ? { n: 1n } : { ok: true }),
  });
  await exec.prepareWorkspace(binding, 'src', 'profile');
  const failed = await exec.startOperation(request());
  expect(failed.status).toBe('FAILED');
  const next = await exec.startOperation(request({ operationId: 'op-2' }));
  expect(next.status).toBe('SUCCEEDED');
});
