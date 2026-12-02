import { actionKey, hash } from 'runtime/actions';
import { failpoint } from 'runtime/failpoints';
import type { Hook, PostToolPayload, PreToolPayload } from 'runtime/hooks';
import type { Approval, Checkpoint } from 'runtime/types';
import { isIso, isLogicalId, isPlanHash, loadIntents, type IntentView } from './idempotency.js';
import { LB } from './tools.js';

export type Decision = { kind: 'allow'; binding: Approval } | { kind: 'ask'; reason: string } | { kind: 'deny'; reason: string };
type Allow = Extract<Decision, { kind: 'allow' }>;
export const HOOK_NAME = 'lakebridge-approval';
export const EXECUTE = `${LB.server}.execute_refresh`;
export const CREATE = `${LB.server}.create_refresh_plan`;
const PRESENTED = new Set<string>(LB.names.map(name => `${LB.server}.${name}`));

function planIdOf(args: unknown): string | undefined {
  const request = (args as { request?: { plan_id?: unknown } } | null)?.request;
  return typeof request?.plan_id === 'string' ? request.plan_id : undefined;
}

/** Pure. The binding equals the kernel's own (kernel.ts:356-357): this hook never returns modify. */
export function decide(call: { name: string; args: unknown; seq: number }, ids: { tenantId: string; runId: string }, intents: readonly IntentView[]): Decision {
  if (!PRESENTED.has(call.name)) return { kind: 'deny', reason: 'unknown_tool' };
  if (call.name === EXECUTE) {
    const planId = planIdOf(call.args);
    const view = intents.filter(item => item.planId === planId).at(-1);
    if (view && !view.terminal && !view.job && !view.approval) return { kind: 'ask', reason: 'APPROVAL_REQUIRED' };
  }
  return { kind: 'allow', binding: { tenantId: ids.tenantId, runId: ids.runId, tool: call.name, actionKey: actionKey(ids.runId, call.seq, call.name, call.args), argsHash: hash(call.args) } };
}

export type DataGate = { approvals(): readonly Approval[]; mint(d: Allow): void; reset(ds: readonly Allow[]): void };
/** Holds only bindings that decide() allowed; route-style approvals are never read or written. */
export function dataGate(): DataGate {
  let held: Approval[] = [];
  return {
    approvals: () => held.map(binding => ({ ...binding })),
    mint(d) { if (d.kind === 'allow') held.push({ ...d.binding }); },
    reset(ds) { held = ds.filter(d => d.kind === 'allow').map(d => ({ ...d.binding })); },
  };
}

/** A reserved call skips PreTool on re-entry (kernel.ts:341); re-derive its binding from durable state. */
export function rederive(cp: Pick<Checkpoint, 'pending'>, ids: { tenantId: string; runId: string }, intents: readonly IntentView[]): Allow[] {
  const out: Allow[] = [];
  for (const call of cp.pending ?? []) {
    if (call.hooked !== 'reserved') continue;
    const decision = decide({ name: call.name, args: call.args, seq: call.seq }, ids, intents);
    if (decision.kind === 'allow') out.push(decision);
  }
  return out;
}

/** PostTool reason for a stored plan; ≤ 200 characters so the hook event keeps it whole. */
export function approvalReason(plan: { plan_id: string; plan_hash: string; expires_at: string }): string {
  return `lakebridge_approval plan_id=${plan.plan_id} plan_hash=${plan.plan_hash} expires_at=${plan.expires_at}`;
}

export function lakebridgeHook(deps: { gate: DataGate; connectionString: string }): Hook {
  return {
    name: HOOK_NAME, events: ['PreTool', 'PostTool'], timeoutMs: 10_000,
    async run(ctx, raw) {
      if (ctx.event === 'PreTool') {
        const payload = raw as PreToolPayload;
        if (payload.internal) return { kind: 'allow' };
        // A failed or slow intent read denies (runHooks maps a rejection or timeout to deny).
        const intents = payload.name === EXECUTE ? await loadIntents(deps.connectionString, ctx.runId) : [];
        const decision = decide({ name: payload.name, args: payload.args, seq: ctx.seq }, { tenantId: ctx.tenantId, runId: ctx.runId }, intents);
        if (decision.kind === 'allow') { deps.gate.mint(decision); return { kind: 'allow' }; }
        return decision;
      }
      const payload = raw as PostToolPayload;
      // PostTool runs after markAction SUCCEEDED and before the PostTool outcome is saved (K2b, K11).
      if (payload.name === CREATE) failpoint('lb_post_tool_create');
      if (payload.name === EXECUTE) failpoint('lb_post_tool_execute');
      if (payload.name !== CREATE) return { kind: 'allow' };
      const result = payload.result as { ok?: unknown; data?: { plan_id?: unknown; plan_hash?: unknown; expires_at?: unknown } } | null;
      const plan = result?.data;
      if (result?.ok !== true || !plan || !isLogicalId(plan.plan_id) || !isPlanHash(plan.plan_hash) || !isIso(plan.expires_at)) return { kind: 'allow' };
      const reason = approvalReason({ plan_id: plan.plan_id, plan_hash: plan.plan_hash, expires_at: plan.expires_at });
      return reason.length <= 200 ? { kind: 'ask', reason } : { kind: 'ask', reason: reason.slice(0, 200) };
    },
  };
}
