import { argsSha256, canonicalJson } from './canonicalJson.js';
import { ExecutorError } from './fake.js';
import { mintGrant } from './grant.js';
import { RunnerError, type RunnerArtifactRef, type RunnerBinding, type RunnerClient, type RunnerOperation } from './runnerClient.js';
import type { Executor, Operation, OperationRequest, WorkspaceBinding } from './types.js';
import type { LeaseStore } from './leases.js';

// Go time.MarshalJSON is RFC3339Nano UTC with trailing fractional zeros removed.
// Date.toISOString always emits three millisecond digits, including .000.
export function formatGoTime(d: Date): string {
  return d.toISOString().replace(/\.(\d*?)0+Z$/, (_all, frac: string) => (frac.length === 0 ? 'Z' : `.${frac}Z`));
}

const LEASE_MS = 180_000;
const GRANT_TTL_MS = 60_000;
const LEASE_SKEW_MS = 1_000;
const AMBIGUOUS_START = new Set(['deadline_exceeded', 'cancelled', 'runner_unavailable']);

export interface RunnerExecutorOptions {
  client: RunnerClient;
  signingKey: Uint8Array;
  runner: string;
  policyVersion: string;
  leases: LeaseStore;
  now?: () => Date;
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23505';
}

function throwMapped(err: unknown): never {
  if (err instanceof ExecutorError) throw err;
  if (err instanceof RunnerError) throw new ExecutorError(err.reason, err.message);
  throw err;
}

function parseResult(bytes: Uint8Array): unknown {
  const text = Buffer.from(bytes).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function receiptRef(ref: RunnerArtifactRef): string | undefined {
  if (!/^[0-9a-f]{64}$/.test(ref.sha256)) return undefined;
  return canonicalJson({
    tenantId: ref.tenantId,
    runId: ref.runId,
    kind: ref.kind,
    objectKey: ref.objectKey,
    sha256: ref.sha256,
    byteSize: ref.byteSize,
  });
}

export function toOperation(op: RunnerOperation): Operation {
  const out: Operation = { operationId: op.operationId, status: op.status };
  if (op.afterRevision > 0) out.afterRevision = op.afterRevision;
  if (op.beforeSha256.length > 0) out.beforeSha256 = op.beforeSha256;
  if (op.afterSha256.length > 0) out.afterSha256 = op.afterSha256;
  if (op.resultJson.byteLength > 0) out.result = parseResult(op.resultJson);
  const ref = receiptRef(op.receipt);
  if (ref) out.receiptRef = ref;
  if (op.error.length > 0) out.error = { code: 'runner', message: op.error };
  return out;
}

export class RunnerExecutor implements Executor {
  private readonly now: () => Date;

  constructor(private readonly options: RunnerExecutorOptions) {
    if (options.signingKey.byteLength < 32) throw new Error('signing key needs at least 256 bits');
    if (options.runner.length < 1) throw new Error('runner name is empty');
    if (options.policyVersion.length < 1) throw new Error('policyVersion is empty');
    this.now = options.now ?? (() => new Date());
  }

  async prepareWorkspace(b: WorkspaceBinding, sourceId: string, profileId: string): Promise<{ revision: number; baselineSha256: string }> {
    if (!Number.isInteger(b.epoch) || b.epoch < 1 || b.epoch > 2_147_483_647) {
      throw new ExecutorError('invalid_argument', 'workspace epoch exceeds the control-plane range');
    }
    const until = this.leaseUntil();
    let row = await this.options.leases.get(b.workspaceId);
    if (!row) {
      try {
        await this.options.leases.insert({
          workspaceId: b.workspaceId,
          tenantId: b.tenantId,
          runId: b.runId,
          runner: this.options.runner,
          epoch: b.epoch,
          leaseUntil: until,
        });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
      row = await this.options.leases.get(b.workspaceId);
      if (!row) throw new ExecutorError('lease_fenced', 'workspace lease was not recorded');
    }
    this.owns(row.tenantId, row.runId, b);
    if (b.epoch === row.epoch) {
      if (!await this.options.leases.renew(b.workspaceId, b.epoch, until)) {
        throw new ExecutorError('lease_fenced', 'workspace epoch is not current');
      }
      const ws = await this.rpc(() => this.options.client.prepareWorkspace(this.wire(b, this.grant(b, until, ['prepare'])), sourceId, profileId));
      return { revision: ws.revision, baselineSha256: ws.baselineSha256 };
    }
    // Adopt on the runner before the lease moves. A failed adopt can be retried;
    // advancing first would make the retry call prepare against the old runner epoch.
    if (b.epoch !== row.epoch + 1) throw new ExecutorError('lease_fenced', 'workspace epoch is not current');
    if (!await this.options.leases.renew(b.workspaceId, row.epoch, until)) {
      throw new ExecutorError('lease_fenced', 'workspace epoch is not current');
    }
    const adopted = await this.rpc(() => this.options.client.adoptWorkspace(this.wire(b, this.grant(b, until, ['adopt']))));
    const advanced = await this.options.leases.advance(b.workspaceId, b.epoch, until, this.options.runner);
    if (!advanced) {
      const again = await this.options.leases.get(b.workspaceId);
      if (!again || again.epoch !== b.epoch || again.tenantId !== b.tenantId || again.runId !== b.runId) {
        throw new ExecutorError('lease_fenced', 'workspace epoch was not advanced');
      }
    }
    return { revision: adopted.workspace.revision, baselineSha256: adopted.workspace.baselineSha256 };
  }

  async startOperation(r: OperationRequest): Promise<Operation> {
    const until = await this.current(r.binding);
    const permission = r.toolKind === 'verify' ? 'verify' : 'execute';
    const args = canonicalJson(r.args);
    if (!args.startsWith('{')) throw new ExecutorError('invalid_argument', 'args must be a JSON object');
    const request = {
      binding: this.wire(r.binding, this.grant(r.binding, until, [permission])),
      operationId: r.operationId,
      expectedRevision: r.expectedRevision,
      toolKind: r.toolKind,
      canonicalArgsJson: Buffer.from(args, 'utf8'),
      argsSha256: argsSha256(r.args),
      policyVersion: this.options.policyVersion,
      deadline: new Date(r.deadlineMs),
    };
    try {
      return toOperation(await this.options.client.startOperation(request));
    } catch (err) {
      if (!(err instanceof RunnerError) || !AMBIGUOUS_START.has(err.reason)) throwMapped(err);
      // Match runnerclient.StartOperation: one inspect, and never a second start.
      try {
        const seen = await this.inspectOperation(r.binding, r.operationId);
        if (seen) return seen;
      } catch {
        // The inspect itself failed. The start stays uncertain.
      }
      throw new ExecutorError('runner_start_uncertain', err.message);
    }
  }

  async inspectOperation(b: WorkspaceBinding, operationId: string): Promise<Operation | null> {
    const until = await this.current(b);
    try {
      const op = await this.options.client.inspectOperation(this.wire(b, this.grant(b, until, ['inspect'])), operationId);
      return toOperation(op);
    } catch (err) {
      if (err instanceof RunnerError && err.reason === 'not_found') return null;
      throwMapped(err);
    }
  }

  async cancelOperation(b: WorkspaceBinding, operationId: string): Promise<Operation> {
    const until = await this.current(b);
    return this.rpc(() => this.options.client.cancelOperation(this.wire(b, this.grant(b, until, ['cancel'])), operationId).then(toOperation));
  }

  async readArtifact(b: WorkspaceBinding, ref: string): Promise<Uint8Array> {
    const until = await this.current(b);
    return this.rpc(() => this.options.client.getArtifact(this.wire(b, this.grant(b, until, ['inspect'])), this.parseRef(ref)));
  }

  async releaseWorkspace(b: WorkspaceBinding): Promise<void> {
    const until = await this.current(b);
    try {
      await this.options.client.stopWorkspace(this.wire(b, this.grant(b, until, ['cancel'])));
    } catch (err) {
      if (err instanceof RunnerError && err.reason === 'not_found') return;
      throwMapped(err);
    }
    const afterStop = await this.current(b);
    await this.rpc(() => this.options.client.sealSnapshot(this.wire(b, this.grant(b, afterStop, ['snapshot']))));
    const afterSnapshot = await this.current(b);
    await this.rpc(() => this.options.client.releaseWorkspace(this.wire(b, this.grant(b, afterSnapshot, ['release']))));
  }

  private leaseUntil(): Date {
    return new Date(this.now().getTime() + LEASE_MS);
  }

  private owns(tenantId: string, runId: string, b: WorkspaceBinding): void {
    if (tenantId !== b.tenantId || runId !== b.runId) {
      throw new ExecutorError('lease_fenced', 'workspace lease belongs to another run');
    }
  }

  private async current(b: WorkspaceBinding): Promise<Date> {
    const row = await this.options.leases.get(b.workspaceId);
    if (!row || row.epoch !== b.epoch) throw new ExecutorError('lease_fenced', 'workspace epoch is not current');
    this.owns(row.tenantId, row.runId, b);
    const until = this.leaseUntil();
    if (!await this.options.leases.renew(b.workspaceId, b.epoch, until)) {
      throw new ExecutorError('lease_fenced', 'workspace epoch is not current');
    }
    return until;
  }

  private grant(b: WorkspaceBinding, leaseUntil: Date, permissions: readonly string[]): string {
    const issued = this.now();
    const expMs = Math.min(issued.getTime() + GRANT_TTL_MS, leaseUntil.getTime() - LEASE_SKEW_MS);
    if (expMs <= issued.getTime()) throw new ExecutorError('lease_fenced', 'grant would outlive the workspace lease');
    return mintGrant({
      tenantId: b.tenantId,
      runId: b.runId,
      workspaceId: b.workspaceId,
      epoch: b.epoch,
      permissions,
      issuedAt: formatGoTime(issued),
      expiresAt: formatGoTime(new Date(expMs)),
    }, this.options.signingKey);
  }

  private wire(b: WorkspaceBinding, capabilityGrant: string): RunnerBinding {
    return { tenantId: b.tenantId, runId: b.runId, workspaceId: b.workspaceId, epoch: b.epoch, capabilityGrant };
  }

  private parseRef(ref: string): RunnerArtifactRef {
    let parsed: unknown;
    try {
      parsed = JSON.parse(ref) as unknown;
    } catch {
      throw new ExecutorError('invalid_argument', 'artifact ref is not JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new ExecutorError('invalid_argument', 'artifact ref is not an object');
    }
    const rec = parsed as Record<string, unknown>;
    const byteSize = typeof rec['byteSize'] === 'number' ? rec['byteSize'] : Number(rec['byteSize']);
    return {
      tenantId: typeof rec['tenantId'] === 'string' ? rec['tenantId'] : '',
      runId: typeof rec['runId'] === 'string' ? rec['runId'] : '',
      kind: typeof rec['kind'] === 'string' ? rec['kind'] : '',
      objectKey: typeof rec['objectKey'] === 'string' ? rec['objectKey'] : '',
      sha256: typeof rec['sha256'] === 'string' ? rec['sha256'] : '',
      byteSize,
    };
  }

  private async rpc<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throwMapped(err);
    }
  }
}
