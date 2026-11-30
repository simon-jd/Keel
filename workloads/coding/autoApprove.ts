import type { WorkspaceBinding } from 'executor/types';
import { actionKey, hash } from 'runtime/actions';
import type { Hook, PreToolPayload } from 'runtime/hooks';
import type { Approval } from 'runtime/types';

/** Facts supplied by the host for the prepared runner profile. */
export interface SandboxLimits {
  binding: WorkspaceBinding;
  profileId: string;
  network: string;
  cpus: number;
  memoryBytes: number;
  workspaceBytes: number;
  pids: number;
}
export interface CommandPolicy {
  sessionId: string;
  binding: WorkspaceBinding;
  profileId: string;
  mode: 'evaluation' | 'interactive';
  sandbox?: SandboxLimits;
  humanApprovals?: () => readonly Approval[];
}
function bounded(facts: SandboxLimits | undefined, binding: WorkspaceBinding, profileId: string): boolean {
  return !!facts && facts.binding.tenantId === binding.tenantId && facts.binding.runId === binding.runId &&
    facts.binding.workspaceId === binding.workspaceId && facts.binding.epoch === binding.epoch &&
    facts.profileId === profileId && facts.network === 'none' && Number.isFinite(facts.cpus) && facts.cpus >= 0.001 &&
    [facts.pids, facts.memoryBytes, facts.workspaceBytes].every(value => Number.isSafeInteger(value) && value > 0);
}

export function createCommandApproval(config: CommandPolicy) {
  const scope = structuredClone(config.binding);
  const canApprove = config.mode === 'evaluation' && bounded(config.sandbox, scope, config.profileId);
  const human = config.humanApprovals ?? (() => []);
  const sessionId = config.sessionId;
  let permit: Approval | undefined;
  const hook: Hook = {
    name: 'coding-command-approval', events: ['PreTool'],
    async run(ctx, payload) {
      permit = undefined;
      const call = payload as PreToolPayload;
      if (call.name !== 'run_command' || call.internal) return { kind: 'allow' };
      if (ctx.tenantId !== scope.tenantId || ctx.runId !== sessionId)
        return { kind: 'deny', reason: 'workspace binding mismatch' };
      const request = { tenantId: ctx.tenantId, runId: ctx.runId, tool: call.name,
        argsHash: hash(call.args), actionKey: actionKey(ctx.runId, ctx.seq, call.name, call.args) };
      if (canApprove) permit = request;
      if (permit || human().some(a => a.tenantId === request.tenantId && a.runId === request.runId &&
        a.tool === request.tool && a.actionKey === request.actionKey && a.argsHash === request.argsHash)) return { kind: 'allow' };
      return { kind: 'ask', reason: 'Approve this workspace command' };
    },
  };
  // A registered recipe also uses this decision when revalidating a paid
  // command after restart. The host has already validated the stored action key.
  function allowsCommand(a: Approval, args: unknown): boolean {
    return canApprove && a.tenantId === scope.tenantId && a.runId === sessionId &&
      a.tool === 'run_command' && a.argsHash === hash(args);
  }
  return { hook, allowsCommand, approvals: (): readonly Approval[] => permit ? [...human(), permit] : human() };
}
