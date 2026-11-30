import type { EventInput } from 'runtime/store';
import type { Client } from 'pg';
import type { WorkspaceOwner } from './assignment.js';
import type { Executor, Operation, OpStatus, ToolKind, WorkspaceBinding } from './types.js';

export const MAX_ATTEMPTS = 3, MARGIN_MS = 30_000, POLL_MS = 200;
export interface AttemptRecord {
  n: number;
  operationId: string;
  at: string;
  epoch: number;
  expectedRevision: number;
  deadlineMs: number;
  phase: 'reserved' | 'calling' | 'settled';
  sends: number;
  runnerStatus?: OpStatus;
  windows: { deadlineMs: number; openedAt: string; sends: number; senderEpochs?: number[] }[];
  proof?: 'never_started';
  terminal?: Operation;
}
export interface ReconcileBody {
  v: 1;
  rev: number;
  binding: {
    tenantId: string; runId: string; workspaceId: string; runner: string; journalId: string;
    initialAssignmentId: string
  };
  toolBinding?: { tool: string; argsHash: string; adapterVersion: string };
  original: {
    policyVersion: string; toolKind: ToolKind; args: unknown;
    operationIdToken?: string; expectedRevision: number; timeoutMs: number
  };
  attempts: AttemptRecord[];
  resent: boolean;
  outcome?: 'receipt' | 'resent' | 'pending' | 'manual';
  operation?: Operation;
  reason?: string;
  runnerError?: string;
}
export type InvestigationFact = | {
  kind: 'terminal' | 'incident';
  operation: Operation;
  tenure: string;
  requestId: string;
  epoch: number
}
  | {
    kind: 'retired-absent';
    tenure: string;
    requestId: string;
    epoch: number
  }
  | { kind: 'unavailable' };
export interface EvidenceReader {
  inspect(claim: Readonly<ReconcileBody>, attempt: Readonly<AttemptRecord>): Promise<InvestigationFact>;
}
export interface ReconcileDeps {
  db: Client;
  executor: Executor;
  policyVersion: string;
  owners: ReadonlyMap<string, WorkspaceOwner>;
  facts?: EvidenceReader;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
}
export interface SubmitRequest {
  actionKey: string;
  runId: string;
  binding: WorkspaceBinding;
  toolKind: ToolKind;
  args: unknown;
  expectedRevision: number;
  timeoutMs: number;
  toolBinding?: ReconcileBody['toolBinding'];
  operationIdToken?: string;
}
export interface ReconcileOutcome {
  actionKey: string;
  operationId: string;
  attempts: string[];
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
  outcome: 'receipt' | 'resent' | 'pending' | 'manual';
  reason?: string;
  runnerError?: string;
  operation: Operation | null;
}
export interface ToolRecovery {
  tool: string;
  adapterVersion: string;
  deps: ReconcileDeps;
  pinIntent(runId: string, key: string, args: unknown, signal: AbortSignal): Promise<SubmitRequest>;
  fromPending(runId: string, key: string, args: unknown): Promise<SubmitRequest>;
  render(outcome: ReconcileOutcome): Promise<unknown>;
  /** Metadata for a PostTool rewrite, committed atomically with its displayed message. */
  presentationEvents?(runId: string, seq: number, callId: string, content: string): Promise<EventInput[]>;
}
export type Decision = {
  kind: 'receipt' | 'renew-window-same' | 'resend-same' | 'resend-new-attempt' | 'poll' | 'cancel-for-proof'
} | {
  kind: 'wait' | 'manual';
  reason: string
};

export function reconcileKey(actionKey: string): string {
  if (!/^[0-9a-f]{64}$/.test(actionKey)) throw new Error('invalid action key');
  return 'rc:' + actionKey;
}
export function operationIdFor(actionKey: string, n: number): string {
  reconcileKey(actionKey);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ATTEMPTS) throw new Error('invalid attempt number');
  return n === 1 ? actionKey : actionKey + '-a' + n;
}

export function decide(op: Operation | null, nowMs: number, a: AttemptRecord): Decision {
  if (!op) {
    if (a.runnerStatus !== undefined) return { kind: 'manual', reason: 'runner_record_lost' };
    if (nowMs < a.deadlineMs) return { kind: 'resend-same' };
    return nowMs <= a.deadlineMs + MARGIN_MS ? { kind: 'wait', reason: 'deadline_margin' } :
      { kind: 'renew-window-same' };
  }
  switch (op.status) {
    case 'SUCCEEDED':
    case 'FAILED':
      return { kind: 'receipt' };
    case 'CANCELLED':
      return (op.result as { never_started?: unknown } | null)?.never_started === true ?
        { kind: 'resend-new-attempt' } :
        { kind: 'receipt' };
    case 'PREPARED':
    case 'RUNNING':
      return nowMs <= a.deadlineMs + MARGIN_MS ? { kind: 'poll' } :
        { kind: 'manual', reason: 'deadline_exceeded' };
    case 'UNKNOWN': {
      const reason = (op.error?.message || op.error?.code || 'runner_unknown').slice(0, 200);
      return reason === 'sandbox_job_not_found' ? { kind: 'cancel-for-proof' } : { kind: 'manual', reason };
    }
  }
}

export function materializeArgs(original: ReconcileBody['original'], id: string): unknown {
  const token = original.operationIdToken;
  if (!token) return original.args;
  function replace(value: unknown): unknown {
    if (typeof value === 'string') return value.split(token!).join(id);
    if (Array.isArray(value)) return value.map(replace);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replace(v)]));
    }
    return value;
  }
  return replace(original.args);
}
