import { randomUUID } from 'node:crypto';
import { openSync, fsyncSync, closeSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonicalJson } from '../src/canonicalJson.js';
import { ExecutorError } from '../src/fake.js';
import { readdir, readFile } from 'node:fs/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Client } from 'pg';
import { AssignmentCoordinator, AssignmentReceiver, type AssignmentRequest } from '../src/assignment.js';
import type { Executor, Operation, OperationRequest, WorkspaceBinding } from '../src/types.js';
import { installSessionSchema } from '../src/sessionSchema.js';

export async function database() {
  const container = await new PostgreSqlContainer('pgvector/pgvector:0.8.1-pg17')
    .withName('hfdev-b1-2-reconcile-' + randomUUID())
    .withLabels({ project: 'holdfast', purpose: 'b12-reconcile' })
    .withResourcesQuota({ memory: 512 * 1024 * 1024, cpu: 1 })
    .start();
  const url = container.getConnectionUri(), db = new Client({ connectionString: url });
  try {
    await db.connect();
    const dir = new URL('../../db/migrations/', import.meta.url);
    for (const migration of (await readdir(dir)).filter(name => name.endsWith('.up.sql')).sort()) {
      await db.query(await readFile(new URL(migration, dir), 'utf8'));
    }
    await installSessionSchema(url);
    return {
      db,
      url,
      async close() {
        try {
          await db.end();
        } finally {
          await container.stop();
        }
      }
    };
  } catch (error) {
    await db.end().catch(() => { });
    await container.stop();
    throw error;
  }
}

export async function assigned(db: Client, tenantId: string, runId: string) {
  const binding = { tenantId, runId, workspaceId: randomUUID(), epoch: 1 };
  const request: AssignmentRequest = {
    binding,
    assignmentId: randomUUID(),
    receiverId: randomUUID(),
    runner: 'fixture',
    journalId: 'a'.repeat(64),
    sourceId: 'source',
    profileId: 'profile',
    sourceDigest: 'b'.repeat(64),
    expectedPriorEpoch: null
  };
  const wire = {
    async prepareWorkspace() {
      return {
        tenantId,
        runId,
        id: binding.workspaceId,
        epoch: 1,
        adopting: false,
        stopped: false,
        released: false,
        activeOperationId: '',
        baselineSha256: request.sourceDigest,
        profileId: request.profileId,
        sourceId: request.sourceId,
        revision: 1
      };
    },
    async adoptWorkspace(): Promise<never> {
      throw Error('unexpected adopt');
    }
  };
  const authority = {
    async issue() {
      return { ...binding, capabilityGrant: 'test-only' };
    },
    async completedOrdinary() {
      return null;
    }
  };
  const coordinator = new AssignmentCoordinator(db, wire, authority, randomUUID());
  await coordinator.schedule(request, 'prepare');
  const publication = await coordinator.publish(request);
  const receiver = new AssignmentReceiver(request, 'prepare');
  const owner = receiver.install(publication);
  await coordinator.deliver(request, async p => {
    if (receiver.install(p) !== owner) throw Error('duplicate receiver installation');
    return { assignmentId: owner.assignmentId, receiverId: owner.receiverId };
  });
  return { request, publication, owner, owners: new Map([[binding.workspaceId, owner]]) };
}

export interface RunnerState {
  starts: OperationRequest[];
  inspections: string[];
  cancels: string[];
  admissions: [string, OperationRequest][];
  operations: [string, Operation][];
  effects: string[];
}

export class RunnerDouble implements Executor {
  readonly starts: OperationRequest[] = [];
  readonly inspections: string[] = [];
  readonly cancels: string[] = [];
  readonly admissions = new Map<string, OperationRequest>();
  readonly operations = new Map<string, Operation>();
  readonly effects: string[] = [];
  fence?: WorkspaceBinding;
  beforeStart?: (r: OperationRequest) => void;
  afterStart?: (op: Operation) => void;
  admit?: (r: OperationRequest) => Operation;
  inspect?: (id: string) => Operation | null;
  cancel?: (id: string) => Operation;

  constructor(private readonly stateFile?: string) {
    if (!stateFile || !existsSync(stateFile)) return;
    const state: RunnerState = JSON.parse(readFileSync(stateFile, 'utf8'));
    this.starts.push(...state.starts);
    this.inspections.push(...state.inspections);
    this.cancels.push(...state.cancels);
    this.effects.push(...state.effects);
    for (const [k, v] of state.operations) this.operations.set(k, v);
    for (const [k, v] of state.admissions) this.admissions.set(k, v);
  }
  checkpoint() {
    if (!this.stateFile) return;
    const temp = this.stateFile + '.' + randomUUID();
    writeFileSync(
      temp, JSON.stringify({
        starts: this.starts,
        inspections: this.inspections,
        cancels: this.cancels,
        admissions: [...this.admissions],
        operations: [...this.operations],
        effects: this.effects
      } satisfies RunnerState),
      { flush: true, mode: 0o600 });
    renameSync(temp, this.stateFile);
    const directory = openSync(dirname(temp), 'r');
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  }
  private current(b: WorkspaceBinding) {
    if (this.fence && canonicalJson(b) !== canonicalJson(this.fence))
      throw new ExecutorError('lease_fenced', 'fixture epoch changed');
  }
  async startOperation(r: OperationRequest) {
    this.starts.push(structuredClone(r));
    this.checkpoint();
    this.current(r.binding);
    this.beforeStart?.(r);
    const admitted = this.admissions.get(r.operationId);
    if (admitted) {
      if (canonicalJson({
        ...admitted,
        binding: { ...admitted.binding, epoch: r.binding.epoch }
      }) !== canonicalJson(r))
        throw new ExecutorError('conflict', 'request identity changed');
      return this.operations.get(r.operationId)!;
    }
    if (r.deadlineMs <= Date.now()) throw new ExecutorError('invalid_argument', 'expired fixture deadline');
    if ([...this.operations.values()].some(op => op.status === 'RUNNING' || op.status === 'PREPARED'))
      throw new ExecutorError('capacity_exhausted', 'active job');
    const op = this.admit?.(r) ?? {
      operationId: r.operationId,
      status: 'SUCCEEDED' as const,
      afterRevision: r.expectedRevision + 1,
      result: { exitCode: 0, stdout: 'observed ' + r.operationId },
      receiptRef: 'fixture-receipt/' + r.operationId
    };
    this.admissions.set(r.operationId, structuredClone(r));
    this.operations.set(r.operationId, op);
    if (op.status === 'SUCCEEDED') this.effects.push(r.operationId);
    this.checkpoint();
    this.afterStart?.(op);
    return op;
  }
  async inspectOperation(b: WorkspaceBinding, id: string) {
    this.inspections.push(id);
    this.checkpoint();
    this.current(b);
    return this.inspect ? this.inspect(id) : this.operations.get(id) ?? null;
  }
  async cancelOperation(b: WorkspaceBinding, id: string) {
    this.cancels.push(id);
    this.checkpoint();
    this.current(b);
    if (!this.cancel) throw Error('unexpected cancel');
    const op = this.cancel(id);
    this.operations.set(id, op);
    this.checkpoint();
    return op;
  }
  async prepareWorkspace(): Promise<never> {
    throw Error('unexpected prepare');
  }
  async readArtifact(): Promise<never> {
    throw Error('unexpected read');
  }
  async releaseWorkspace(): Promise<never> {
    throw Error('unexpected release');
  }
}
