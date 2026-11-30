import { AsyncLocalStorage } from 'node:async_hooks';
import type { RunSession } from 'runtime/store';
import type { Approval, Task } from 'runtime/types';
import type { Client } from 'pg';
import type { SubmitRequest, ToolRecovery } from './reconcileTypes.js';

export interface Enrollment {
  run_id: string;
  tenant_id: string;
  recipe: string;
  digest: string;
  task: Task;
  assignment_id: string;
}
export type AuthorizationSource = {
  kind: 'human'; decisionId: string
} | {
  kind: 'policy';
  version: string
};
export function validAuthorizationSource(source: unknown): source is AuthorizationSource {
  if (typeof source !== 'object' || source === null || !('kind' in source)) return false;
  if (source.kind === 'human') {
    return 'decisionId' in source && typeof source.decisionId === 'string' && source.decisionId.length > 0;
  }
  return source.kind === 'policy' && 'version' in source && typeof source.version === 'string' &&
    source.version.length > 0;
}

export interface PaidBinding extends Approval {
  seq: number;
  callId: string;
  recipe: string;
  recipeDigest: string;
  assignmentId: string;
  adapterVersion: string;
  protocol: 'claim-before-send/v1';
  request: SubmitRequest;
  source: AuthorizationSource;
}
export interface KernelScope {
  runId: string;
  session: RunSession;
  signal: AbortSignal;
  db: Client;
  enrollment: Enrollment;
  adapters: ReadonlyMap<string, ToolRecovery>;
  pinned: Map<string, SubmitRequest>;
  revalidate(pin: PaidBinding): Promise<boolean>;
  // Dispatch has returned, but the kernel has not committed its rendered result.
  deliveryKey?: string;
  delivered?: { key: string; generation: string };
}
export const kernelScope = new AsyncLocalStorage<KernelScope>();
