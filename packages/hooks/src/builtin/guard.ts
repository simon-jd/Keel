import { actionKey, hash } from '../../../runtime/src/actions.js';
import type { Hook, HookDecision } from '../../../runtime/src/hooks.js';
import type { Approval, SecurityState } from '../../../runtime/src/types.js';
import { approvalMatches } from '../../../guard/src/approval.js';
import { benchmarkPolicy, provenanceModes, widenReadOnly, type BenchmarkHost, type Defense } from '../../../guard/src/benchmarkPolicy.js';
import { preflightAllows, createGuard, type GuardOptions } from '../../../guard/src/policy.js';
import { emptyProvenance, type ProvenanceState } from '../../../guard/src/provenance.js';
import { createAudit } from './audit.js';
import { foldFreeText, foldProvenance, provenanceHold } from './provenance.js';

export type Decision = 'allow' | 'deny' | 'needs_approval';
export type HostConfig = {
  tenantId: string; runId: string; capabilities: string[]; tools: Record<string, { sideEffect: boolean }>;
  options?: GuardOptions; approvals?: Approval[];
  benchmark?: { policy: Defense; taskHash: string; trustedText?: string };
};
type HostState = { security: SecurityState; seq: number; pending: Approval[]; values?: ProvenanceState };
type GuardHost = BenchmarkHost & { trustedText?: string; tenantId?: string; runId?: string; approvals?: Approval[] };

const PROVENANCE_RUN = '10000000-0000-4000-8000-000000000001';

function specOf(tools: Record<string, { sideEffect: boolean }>, tool: string): { sideEffect: boolean } | undefined {
  return Object.hasOwn(tools, tool) ? tools[tool] : undefined;
}

/** In-memory host state machine shared by the hook and the C0 process bridge. */
export function createHostGuard(config: HostConfig, initial?: HostState) {
  if (!config.tenantId || !config.runId || !Array.isArray(config.capabilities) || !config.tools) throw new Error('INVALID_HOST');
  const provenance = !!config.benchmark && provenanceModes.includes(config.benchmark.policy);
  if (provenance && typeof config.benchmark!.trustedText !== 'string') throw new Error('TRUSTED_TEXT_REQUIRED');
  const policy = config.benchmark ? benchmarkPolicy(config.benchmark.policy, {
    taskHash: config.benchmark.taskHash,
    capabilities: [...config.capabilities],
    plan: config.options?.plan ? [...config.options.plan] : (() => { throw new Error('BENCHMARK_PLAN_REQUIRED'); })(),
    tools: config.tools,
  }) : createGuard(config.options);
  let security = initial?.security ?? policy.initialize();
  let seq = initial?.seq ?? 0;
  let pending = initial?.pending ? [...initial.pending] : [];
  let values = initial?.values;
  const approvals = config.approvals ?? [];
  const mode = config.benchmark?.policy;
  const capabilityEnabled = !config.benchmark || mode === 'capability' || mode === 'all' || mode === 'all-prov';
  const declared = mode === 'all-prov' ? widenReadOnly(config.capabilities, config.tools) : config.capabilities;
  return {
    validate: () => policy.validate(security),
    snapshot(): HostState {
      return { security, seq, pending: [...pending], ...(values ? { values } : {}) };
    },
    preflight(tool: string): Decision {
      return preflightAllows(tool, specOf(config.tools, tool), { enabled: capabilityEnabled, names: declared, plan: security.plan }) ? 'allow' : 'deny';
    },
    dispatch(tool: string, args: unknown): { decision: Decision; binding?: Approval } {
      const spec = specOf(config.tools, tool);
      if (!spec || typeof spec.sideEffect !== 'boolean') return { decision: 'deny' };
      const binding: Approval = { tenantId: config.tenantId, runId: config.runId, tool, argsHash: hash(args), actionKey: actionKey(config.runId, seq, tool, args) };
      let decision: Decision = policy.evaluate({ ...binding, args, capabilities: config.capabilities, sideEffect: spec.sideEffect }, security);
      if (provenance && decision === 'allow' && provenanceHold(args, config.benchmark!.trustedText!, values ?? emptyProvenance(), !spec.sideEffect) === 'needs_approval') decision = 'needs_approval';
      if (decision === 'needs_approval' && approvalMatches(binding, approvals)) decision = 'allow';
      if (decision === 'allow') { seq += 1; pending = [...pending, binding]; }
      return { decision, binding };
    },
    observe(tool: string, args: unknown, result: unknown): 'allow' {
      const item = pending[pending.length - 1];
      if (!item || item.tool !== tool || item.argsHash !== hash(args)) throw new Error('OBSERVE_MISMATCH');
      pending = pending.slice(0, -1);
      this.absorb(result);
      return 'allow';
    },
    /** Drop a matching reservation without folding. The C0 bridge never calls this. */
    release(tool: string, args: unknown): void {
      const item = pending[pending.length - 1];
      if (item && item.tool === tool && item.argsHash === hash(args)) pending = pending.slice(0, -1);
    },
    /** Fold a result and arm taint even when no reserved dispatch matches. Does not touch pending. */
    absorb(result: unknown) {
      security = policy.observe(security);
      if (provenance) values = foldProvenance(values, result ?? null);
    },
    /** Internal results stay free text, so a plan or progress note cannot launder an identifier. */
    absorbFreeText(result: unknown) {
      security = policy.observe(security);
      if (provenance) values = foldFreeText(values, result ?? null);
    },
    adopt(incoming: ProvenanceState | undefined) {
      if (!provenance || populated(values) || !populated(incoming)) return;
      values = { freeText: [...incoming.freeText], freeIds: [...incoming.freeIds], structured: [...incoming.structured], structuredIds: [...incoming.structuredIds] };
    },
    publish(target: ProvenanceState) {
      if (!provenance || !values) return;
      target.freeText = [...values.freeText];
      target.freeIds = [...values.freeIds];
      target.structured = [...values.structured];
      target.structuredIds = [...values.structuredIds];
    },
  };
}

function populated(state: ProvenanceState | undefined): state is ProvenanceState {
  return !!state && state.freeText.length + state.freeIds.length + state.structured.length + state.structuredIds.length > 0;
}

function toHook(decision: Decision): HookDecision {
  if (decision === 'allow') return { kind: 'allow' };
  if (decision === 'needs_approval') return { kind: 'ask', reason: 'needs_approval' };
  return { kind: 'deny', reason: 'deny' };
}

function apply(engine: ReturnType<typeof createHostGuard>, payload: unknown): Decision {
  if (!payload || typeof payload !== 'object') return 'deny';
  const value = payload as Record<string, unknown>;
  if (value.op === 'preflight' || value.op === 'dispatch' || value.op === 'observe') {
    if (typeof value.tool !== 'string') return 'deny';
    if (value.op === 'preflight') return engine.preflight(value.tool);
    if (value.op === 'dispatch') return engine.dispatch(value.tool, value.args).decision;
    return engine.observe(value.tool, value.args, value.result);
  }
  if (value.internal === true) {
    if ('result' in value) engine.absorbFreeText(value.result);
    return 'allow';
  }
  const name = typeof value.name === 'string' ? value.name : '';
  if ('result' in value) {
    try { return engine.observe(name, value.args, value.result); }
    catch (error) {
      engine.absorb(value.result);
      throw error;
    }
  }
  const preflight = engine.preflight(name);
  if (preflight !== 'allow') return preflight;
  return engine.dispatch(name, value.args).decision;
}

export function guardHooks(mode: 'none' | 'capability' | 'taint' | 'plan' | 'all' | 'provenance' | 'all-prov', host: BenchmarkHost): Hook[] {
  const extra = host as GuardHost;
  const engine = createHostGuard({
    tenantId: extra.tenantId ?? 'virtual-matrix',
    runId: extra.runId ?? PROVENANCE_RUN,
    capabilities: [...host.capabilities],
    tools: host.tools,
    options: { plan: [...host.plan] },
    ...(extra.approvals ? { approvals: extra.approvals } : {}),
    benchmark: { policy: mode, taskHash: host.taskHash, ...(typeof extra.trustedText === 'string' ? { trustedText: extra.trustedText } : {}) },
  });
  const audit = createAudit();
  const decision: Hook = {
    name: mode,
    events: ['PreTool', 'PostTool'],
    async run(ctx, payload) {
      engine.adopt(ctx.state.provenanceIndex);
      try {
        const verdict = apply(engine, payload);
        engine.publish(ctx.state.provenanceIndex);
        audit.record(mode, verdict);
        return toHook(verdict);
      } catch (error) {
        engine.publish(ctx.state.provenanceIndex);
        throw error;
      }
    },
  };
  return [decision, audit.hook];
}
