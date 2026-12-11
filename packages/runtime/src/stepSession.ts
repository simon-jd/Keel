import { createHash } from 'node:crypto';
import type { ChatRequest, Message, ToolCall, ToolDef } from 'models/types';
import { createHostGuard, type HostConfig } from '../../hooks/src/builtin/guard.js';
import { collectTurn, JSON_REPAIR_HOOK, repairRequest, type ModelTurn, type RepairTool } from '../../hooks/src/builtin/jsonRepair.js';
import { hash } from './actions.js';
import { canonical } from './actions.js';
import { limits } from './budget.js';
import { applyContextPreparation, applyOverlay, compactionEvents, installCheckpoint, type ContextSink, type PreparedSessionState } from './contextPrep.js';
import { hookEvents, noteHookSpan } from './hookEvents.js';
import { runHooks, type Hook, type HookContext, type HookDecision, type HookEvent, type HookTrailEntry } from './hooks.js';
import { internalToolsFor, runInternalTool } from './internalTools.js';
import type { HarnessConfig, SessionState, StepDecision, StepHost, StepRequest, StepResponse } from './kernel.js';
import { profileIdentity } from './profiles.js';
import { storableText } from './storableText.js';
import { buildModelRequest, buildStableSystem } from './systemPrompt.js';
import type { BudgetRow, EventInput, RunSession } from './store.js';
import type { Tool } from './tools.js';
import type { Checkpoint } from './types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_TIMEOUT_MS = 150_000;
/** C0 does not cap model rounds. A step session must cover a security job (48) and the client ceiling. */
const STEP_MODEL_CALL_FLOOR = 1000;
const GUARD_MODES = ['none', 'capability', 'taint', 'plan', 'all', 'provenance', 'all-prov'] as const;
type GuardMode = typeof GUARD_MODES[number];
type GuardSnap = NonNullable<Parameters<typeof createHostGuard>[1]>;

type StepCheckpoint = Checkpoint & {
  task: { tenantId: string; input: string; model: string; capabilities: string[] };
  stableSystem: string;
  session: { plan: string[]; progress: string; activeTools: string[]; provenanceIndex: SessionState['provenanceIndex']; compactionId?: string };
  upstreamHash: string;
  upstreamCount: number;
  /** Advances when the user starts a new request, so a repeated model call id is not a new effect. */
  effectEpoch?: number;
  /** External calls from one model response that wait until the previous call's result is observed. */
  queuedExternal?: ToolCall[];
  host?: StepHost;
  guard?: GuardSnap;
};

/** Job ids are not runs.id values. A UUID is kept; anything else becomes a stable version-4 id. */
export function sessionRunId(sessionId: string): string {
  if (UUID.test(sessionId)) return sessionId.toLowerCase();
  const hex = createHash('sha256').update(`holdfast-step:${sessionId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function fail(code: string, extra: Record<string, unknown> = {}): never {
  throw Object.assign(new Error(code), { code, ...extra });
}

function plainMessage(message: Message): Message {
  const plain: Message = { role: message.role, content: message.content };
  if (message.toolCalls !== undefined) plain.toolCalls = message.toolCalls.map(call => ({ id: call.id, name: call.name, args: call.args }));
  if (message.toolCallId !== undefined) plain.toolCallId = message.toolCallId;
  return plain;
}

function sameMessage(left: Message, right: Message): boolean {
  return hash(plainMessage(left)) === hash(plainMessage(right));
}

/** Skip one echoed assistant turn so a client that repeats the kernel's last action does not duplicate it. */
function appendSuffix(stored: readonly Message[], suffix: readonly Message[]): Message[] {
  const next = stored.map(plainMessage);
  const incoming = suffix.map(plainMessage);
  const last = next.at(-1);
  const first = incoming[0];
  const rest = last && first && last.role === 'assistant' && first.role === 'assistant' && sameMessage(last, first) ? incoming.slice(1) : incoming;
  next.push(...rest);
  return next;
}

function applyUpstream(previous: { messages: Message[]; hash: string; count: number } | undefined, incoming: readonly Message[]): { messages: Message[]; rebuilt: boolean } {
  const plain = incoming.map(plainMessage);
  if (!previous) return { messages: plain, rebuilt: false };
  if (plain.length >= previous.count && hash(plain.slice(0, previous.count)) === previous.hash) {
    return { messages: appendSuffix(previous.messages, plain.slice(previous.count)), rebuilt: false };
  }
  return { messages: plain, rebuilt: true };
}

function budgetRow(checkpoint: Checkpoint): BudgetRow {
  return { limit: checkpoint.limits, used: { modelCalls: checkpoint.used.modelCalls, toolCalls: checkpoint.used.toolCalls }, reserved: { modelCalls: 0, toolCalls: 0 } };
}

function wireTool(tool: { name: string; description?: string; parameters: Record<string, unknown> }): ToolDef {
  if (tool.description === undefined) return { name: tool.name, parameters: tool.parameters } as ToolDef;
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

function assistantMessage(turn: ModelTurn, toolCalls: readonly ToolCall[]): Message {
  return { role: 'assistant', content: turn.text, ...(toolCalls.length > 0 ? { toolCalls: [...toolCalls] } : {}) };
}

function isStepCheckpoint(value: unknown): value is StepCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<StepCheckpoint>;
  return Array.isArray(row.messages) && typeof row.upstreamHash === 'string' && typeof row.upstreamCount === 'number' && !!row.session && !!row.limits && !!row.used;
}

function isGuardMode(value: string): value is GuardMode {
  return (GUARD_MODES as readonly string[]).includes(value);
}

/** The profile owns the guard. A request policy that differs is not an override. */
function assertHostPolicy(hooks: readonly string[], host: StepHost | undefined): void {
  const requested = host?.benchmark?.policy;
  if (!requested) return;
  const named = hooks.find(isGuardMode);
  if (requested !== (named ?? 'none')) fail('INVALID_INPUT');
}

/** Observations are a benchmark-host report. Absent means today's text fold; present is checked before any write. */
export function validateHostObservations(req: StepRequest, hooks: readonly string[]): void {
  const obs = req.hostObservations;
  if (obs === undefined) return;
  if (!obs || typeof obs !== 'object' || Array.isArray(obs)) fail('INVALID_INPUT');
  if (!req.host?.benchmark || !hooks.some(isGuardMode)) fail('INVALID_INPUT');
  const keys = Object.keys(obs);
  if (keys.length > 512 || Buffer.byteLength(JSON.stringify(obs)) > 512_000) fail('INVALID_INPUT');
  const toolNames = new Set((req.tools ?? []).map(tool => tool.name));
  const toolMessageIds = new Set<string>();
  const callNames = new Map<string, string>();
  for (const message of req.messages) {
    if (message.role === 'tool' && message.toolCallId) toolMessageIds.add(message.toolCallId);
    if (message.role === 'assistant') for (const call of message.toolCalls ?? []) callNames.set(call.id, call.name);
  }
  for (const key of keys) {
    const list = obs[key];
    if (!toolMessageIds.has(key) || !callNames.has(key) || !Array.isArray(list) || list.length > 1) fail('INVALID_INPUT');
    if (list.length === 0) continue;
    const entry = list[0];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(name => name !== 'result')) fail('INVALID_INPUT');
    if (!toolNames.has(callNames.get(key)!)) fail('INVALID_INPUT');
  }
}

function toolIds(messages: readonly Message[]): Set<string> {
  return new Set(messages.filter(message => message.role === 'tool' && message.toolCallId).map(message => message.toolCallId!));
}

/** One business intent. A later model call id retries this key; it does not start a new effect. */
function effectKey(storageId: string, epoch: number, tool: string, argsHash: string): string {
  return hash(['holdfast-step-effect', storageId, epoch, tool, argsHash]);
}

function emptyProvenance(): StepCheckpoint['session']['provenanceIndex'] {
  return { freeText: [], freeIds: [], structured: [], structuredIds: [] };
}

function userCount(messages: readonly Message[]): number {
  return messages.reduce((count, message) => count + (message.role === 'user' ? 1 : 0), 0);
}

function stepLimits(budget: Checkpoint['limits']): Checkpoint['limits'] {
  const cap = limits(budget);
  return { modelCalls: Math.max(cap.modelCalls, STEP_MODEL_CALL_FLOOR), toolCalls: cap.toolCalls };
}

function hostConfig(profileHooks: readonly string[], host: StepHost, fallbackText: string): HostConfig | undefined {
  const named = profileHooks.find(isGuardMode);
  if (!named) return undefined;
  const policy = named;
  const provenance = policy === 'provenance' || policy === 'all-prov';
  const trustedText = host.benchmark?.trustedText ?? (provenance ? fallbackText : undefined);
  const config: HostConfig = {
    tenantId: host.tenantId,
    runId: host.runId,
    capabilities: [...host.capabilities],
    tools: host.tools,
    options: { plan: [...(host.options?.plan ?? [])] },
    benchmark: {
      policy,
      taskHash: host.benchmark?.taskHash ?? 'step',
      ...(trustedText !== undefined ? { trustedText } : {}),
    },
  };
  return config;
}

function verdictOf(engine: ReturnType<typeof createHostGuard>, call: ToolCall): 'allow' | 'deny' | 'needs_approval' {
  const preflight = engine.preflight(call.name);
  if (preflight !== 'allow') return preflight;
  return engine.dispatch(call.name, call.args).decision;
}

function hookDecision(verdict: 'allow' | 'deny' | 'needs_approval'): HookDecision {
  if (verdict === 'allow') return { kind: 'allow' };
  if (verdict === 'needs_approval') return { kind: 'ask', reason: 'needs_approval' };
  return { kind: 'deny', reason: 'deny' };
}

function parsedResult(content: string): unknown {
  try { return storableText(JSON.parse(content) as unknown); }
  catch { return content; }
}

export async function runStep(cfg: HarnessConfig, sessionId: string, received: StepRequest): Promise<StepResponse> {
  if (!received.messages?.length) fail('INVALID_INPUT');
  // The client owns its tools, so their output arrives here unchecked. The prompt hash stays that of the request.
  const req = storableText(received);
  assertHostPolicy(cfg.profile.hooks, req.host);
  validateHostObservations(req, cfg.profile.hooks);
  const storageId = sessionRunId(sessionId);
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STEP_TIMEOUT_MS);
  const publicRunId = req.run_id ?? storageId;
  const publicCallId = req.call_id ?? `${publicRunId}:1`;
  const promptHash = createHash('sha256').update(JSON.stringify({ messages: received.messages, tools: received.tools ?? [] })).digest('hex');
  try {
    const identity = profileIdentity(cfg.profile);
    const cap = stepLimits(cfg.profile.budget);
    const held = await cfg.store.withRun(storageId, async session => {
      const loaded = await session.load();
      const incoming = req.messages.map(plainMessage);
      const upstreamHash = hash(incoming);
      let checkpoint: StepCheckpoint;
      let previousToolIds = new Set<string>();
      let rebuilt = false;
      if (!loaded) {
        const applied = applyUpstream(undefined, incoming);
        const input = incoming.find(message => message.role === 'user' && message.content.length > 0)?.content ?? 'step';
        checkpoint = {
          version: 1, fingerprint: hash({ step: 1, profile: cfg.profile.name, profileSha256: identity.profileSha256 }),
          limits: cap, used: { modelCalls: 0, toolCalls: 0 }, messages: applied.messages, nextSeq: 0, corrections: 0, pending: [], deliveries: [],
          task: { tenantId: 'step', input, model: req.model ?? 'local', capabilities: [] }, stableSystem: '',
          session: { plan: [], progress: '', activeTools: [], provenanceIndex: emptyProvenance() },
          upstreamHash, upstreamCount: incoming.length, effectEpoch: 0,
          ...(req.host ? { host: req.host } : {}),
        };
        if (cfg.profile.systemPrompt) {
          try {
            checkpoint.stableSystem = buildStableSystem(cfg.extensions ?? [], {
              checkpoint, plan: checkpoint.session.plan, progress: checkpoint.session.progress,
              activeTools: checkpoint.session.activeTools, provenanceIndex: checkpoint.session.provenanceIndex,
            });
          } catch (error) {
            if (error instanceof Error && error.message === 'INVALID_INPUT') fail('INVALID_INPUT');
            throw error;
          }
        }
        await session.createHarnessRun('step', checkpoint, { mode: 'step', profile: cfg.profile.name, profileSha256: identity.profileSha256 }, 'RUNNING', { events: [], budget: budgetRow(checkpoint) });
      } else {
        if (!isStepCheckpoint(loaded.budgetJson)) fail('RUN_INPUT_MISMATCH');
        checkpoint = loaded.budgetJson;
        if (checkpoint.limits.modelCalls < STEP_MODEL_CALL_FLOOR) checkpoint.limits = { ...checkpoint.limits, modelCalls: STEP_MODEL_CALL_FLOOR };
        previousToolIds = toolIds(checkpoint.messages);
        const previousUsers = userCount(checkpoint.messages);
        const applied = applyUpstream({ messages: checkpoint.messages, hash: checkpoint.upstreamHash, count: checkpoint.upstreamCount }, incoming);
        rebuilt = applied.rebuilt;
        checkpoint.messages = applied.messages;
        checkpoint.upstreamHash = upstreamHash;
        checkpoint.upstreamCount = incoming.length;
        if (rebuilt) {
          delete checkpoint.guard;
          checkpoint.session.provenanceIndex = emptyProvenance();
          delete checkpoint.queuedExternal;
          previousToolIds = new Set();
          checkpoint.effectEpoch = (checkpoint.effectEpoch ?? 0) + 1;
          await session.appendEvent('step_rebuild', { sessionId, upstreamCount: incoming.length });
        } else if (userCount(checkpoint.messages) > previousUsers) {
          checkpoint.effectEpoch = (checkpoint.effectEpoch ?? 0) + 1;
          delete checkpoint.queuedExternal;
        }
        if (req.host && !checkpoint.host) checkpoint.host = req.host;
      }
      const decisions: StepDecision[] = [];
      const pendingEvents: EventInput[] = [];
      const commitEvents = async (save: (events: EventInput[]) => Promise<void>) => {
        const events = pendingEvents.slice();
        await save(events);
        pendingEvents.splice(0, events.length);
      };
      try {
        const response = await stepLoop(cfg, session, sessionId, storageId, req, checkpoint, decisions, controller.signal, publicRunId, publicCallId, promptHash, started, previousToolIds, pendingEvents, commitEvents);
        return response;
      } finally {
        const actionRows = await session.listActions();
        const runStatus = actionRows.some(row => row.status === 'UNKNOWN') ? 'NEEDS_APPROVAL' : 'RUNNING';
        await commitEvents(events => session.save(checkpoint, runStatus, undefined, { budget: budgetRow(checkpoint), events }));
      }
    });
    if (held === undefined) fail('RUN_BUSY');
    return held;
  } finally {
    clearTimeout(timer);
  }
}

async function stepLoop(cfg: HarnessConfig, session: RunSession, sessionId: string, storageId: string, req: StepRequest, checkpoint: StepCheckpoint, decisions: StepDecision[], signal: AbortSignal, publicRunId: string, publicCallId: string, promptHash: string, started: number, previousToolIds: Set<string>, pendingEvents: EventInput[], commitEvents: (save: (events: EventInput[]) => Promise<void>) => Promise<void>): Promise<StepResponse> {
  const externalNames = new Set((req.tools ?? []).map(tool => tool.name));
  const state: SessionState = {
    checkpoint, plan: checkpoint.session.plan, progress: checkpoint.session.progress, activeTools: checkpoint.session.activeTools, provenanceIndex: checkpoint.session.provenanceIndex,
    ...(checkpoint.session.compactionId !== undefined ? { compactionId: checkpoint.session.compactionId } : {}),
  };
  let internal: Tool[];
  try { internal = internalToolsFor(cfg.extensions ?? [], state); }
  catch (error) { if (error instanceof Error && error.message === 'INVALID_INPUT') fail('INVALID_INPUT'); throw error; }
  if (internal.some(tool => externalNames.has(tool.name))) fail('INVALID_INPUT');
  const internalByName = new Map(internal.map(tool => [tool.name, tool]));
  const repairTools: RepairTool[] = [
    ...(req.tools ?? []).map(tool => ({ name: tool.name, parameters: tool.parameters })),
    ...internal.map(tool => ({ name: tool.name, schema: tool.schema, parameters: tool.definition.parameters })),
  ];
  const repairEnabled = cfg.profile.hooks.includes(JSON_REPAIR_HOOK);
  const isInternal = (name: string) => internalByName.has(name) && !externalNames.has(name);
  let repaired = false;
  const sampling = { seed: req.seed ?? cfg.sampling?.seed ?? 0, temperature: req.temperature ?? cfg.sampling?.temperature ?? 0, maxTokens: req.maxTokens ?? cfg.sampling?.maxTokens ?? 2048 };
  const streamOpts = { signal, run_id: publicRunId, call_id: publicCallId };
  const fallbackText = checkpoint.task.input;
  const config = checkpoint.host ? hostConfig(cfg.profile.hooks, checkpoint.host, fallbackText) : undefined;
  let engine: ReturnType<typeof createHostGuard> | undefined;
  if (config) {
    try { engine = checkpoint.guard ? createHostGuard(config, checkpoint.guard) : createHostGuard(config); }
    catch (error) { if (error instanceof Error && (error.message === 'INVALID_HOST' || error.message === 'TRUSTED_TEXT_REQUIRED' || error.message === 'BENCHMARK_PLAN_REQUIRED' || error.message === 'INVALID_BENCHMARK_HOST')) fail('INVALID_INPUT'); throw error; }
    engine.adopt(checkpoint.session.provenanceIndex);
  }
  const guardHook = config?.benchmark?.policy ?? cfg.profile.hooks.find(isGuardMode) ?? 'all-prov';

  function rememberGuard(): void {
    if (!engine) return;
    engine.publish(state.provenanceIndex);
    checkpoint.guard = engine.snapshot();
  }
  function foldUpstream(): void {
    if (!engine) return;
    const observations = req.hostObservations ?? {};
    const calls = new Map<string, ToolCall>();
    for (const message of checkpoint.messages) for (const call of message.toolCalls ?? []) calls.set(call.id, call);
    for (const message of checkpoint.messages) {
      if (message.role !== 'tool' || !message.toolCallId || previousToolIds.has(message.toolCallId)) continue;
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      const id = message.toolCallId;
      if (isInternal(call.name)) {
        engine.absorbFreeText(parsedResult(message.content));
      } else if (Object.hasOwn(observations, id) && observations[id]!.length === 0) {
        engine.release(call.name, call.args);
      } else if (Object.hasOwn(observations, id)) {
        const event = observations[id]![0]!;
        try { engine.observe(call.name, call.args, event.result); }
        catch { engine.absorb(event.result); }
      } else {
        const result = parsedResult(message.content);
        try { engine.observe(call.name, call.args, result); }
        catch { engine.absorb(result); }
      }
      previousToolIds.add(id);
    }
    rememberGuard();
  }
  function noteHooks(event: HookEvent, seq: number, outcome: { trail: readonly HookTrailEntry[] }, extra?: Record<string, unknown>): void {
    const events = hookEvents(event, seq, outcome).map(item => extra ? { type: item.type, payload: { ...(item.payload as Record<string, unknown>), ...extra } } : item);
    pendingEvents.push(...events);
    noteHookSpan(event, outcome);
  }
  async function settle(event: HookEvent, seq: number, payload: unknown): Promise<{ decision: HookDecision; trail: HookTrailEntry[] }> {
    const outcome = await runHooks(hooksFor(event), { ...context(event), seq }, payload);
    decisions.push(...outcome.trail);
    noteHooks(event, seq, outcome);
    return outcome;
  }
  function gate(call: ToolCall, internalCall: boolean): void {
    if (!engine) return;
    const decision = internalCall ? { kind: 'allow' as const } : hookDecision(verdictOf(engine, call));
    const entry: StepDecision = { hook: guardHook, decision, ms: 0, tool: call.name, callId: call.id, ...(internalCall ? { internal: true } : {}) };
    decisions.push(entry);
    noteHooks('PreTool', checkpoint.nextSeq, { trail: [entry] }, { tool: call.name, callId: call.id });
    if (!internalCall) rememberGuard();
  }

  async function reservedRow(toolName: string, argsHash: string) {
    const key = effectKey(storageId, checkpoint.effectEpoch ?? 0, toolName, argsHash);
    const current = await session.action(key);
    if (current) return current;
    const rows = await session.listActions();
    return rows.find(row => row.tool === toolName && row.argsHash === argsHash && (row.status === 'PENDING' || row.status === 'UNKNOWN'));
  }
  async function executeReserved(tool: Tool, call: ToolCall, args: unknown, key: string, argsHash: string): Promise<unknown> {
    const seq = checkpoint.nextSeq++;
    await commitEvents(events => session.reserveAction(checkpoint, key, tool.name, argsHash, { seq, kind: 'tool', payload: { id: call.id, name: tool.name, args }, status: 'PENDING' }, { budget: budgetRow(checkpoint), events }));
    let result: unknown;
    try {
      result = await runInternalTool(tool, args, { tenantId: 'step', runId: storageId, tool: tool.name, actionKey: key, argsHash, signal });
    } catch {
      await session.markAction(key, 'FAILED');
      fail('TOOL_ERROR');
    }
    await session.markAction(key, 'SUCCEEDED', result);
    return result;
  }
  /** A non-terminal row is not a completed result. UNKNOWN stays until lookup proves the call. */
  async function reconcile(tool: Tool, call: ToolCall, args: unknown, row: { actionKey: string; status: string; resultJson: unknown }): Promise<unknown> {
    const argsHash = hash(args);
    if (row.status === 'FAILED') fail('TOOL_ERROR');
    if (row.status === 'SUCCEEDED') return row.resultJson ?? null;
    if (row.status === 'PENDING') await session.markAction(row.actionKey, 'UNKNOWN');
    let lookup: 'done' | 'absent' | undefined;
    try { lookup = await tool.lookup?.(row.actionKey); } catch { lookup = undefined; }
    if (lookup === 'done') {
      const result = { reconciled: true };
      await session.markAction(row.actionKey, 'SUCCEEDED', result);
      return result;
    }
    if (lookup === 'absent') return executeReserved(tool, call, args, row.actionKey, argsHash);
    await session.appendEvent('action_unknown', { code: 'ACTION_UNKNOWN', tool: tool.name });
    fail('ACTION_UNKNOWN');
  }
  async function reuseOrRun(tool: Tool, call: ToolCall, args: unknown): Promise<unknown> {
    const argsHash = hash(args);
    if (!tool.sideEffect) return runInternalTool(tool, args, { tenantId: 'step', runId: storageId, tool: tool.name, actionKey: `${storageId}:${call.id}`, argsHash, signal });
    const existing = await reservedRow(tool.name, argsHash);
    if (existing) return reconcile(tool, call, args, existing);
    return executeReserved(tool, call, args, effectKey(storageId, checkpoint.effectEpoch ?? 0, tool.name, argsHash), argsHash);
  }

  async function resumeReserved(): Promise<void> {
    const answered = toolIds(checkpoint.messages);
    for (const message of checkpoint.messages) {
      if (message.role !== 'assistant' || !message.toolCalls) continue;
      for (const call of message.toolCalls) {
        if (answered.has(call.id) || !isInternal(call.name)) continue;
        const tool = internalByName.get(call.name);
        if (!tool?.sideEffect) continue;
        const parsed = tool.schema.safeParse(call.args);
        if (!parsed.success) continue;
        const existing = await reservedRow(tool.name, hash(parsed.data));
        if (!existing) continue;
        const result = await reconcile(tool, call, parsed.data, existing);
        checkpoint.messages.push({ role: 'tool', content: canonical(result), toolCallId: call.id });
        answered.add(call.id);
      }
    }
  }

  function hooksFor(event: HookEvent): Hook[] {
    const byName = new Map<string, Hook>();
    for (const extension of cfg.extensions ?? []) for (const hook of extension.hooks ?? []) byName.set(hook.name, hook);
    return cfg.profile.hooks.flatMap(name => {
      const hook = byName.get(name);
      return hook && hook.events.includes(event) ? [hook] : [];
    });
  }
  function context(event: HookEvent): HookContext {
    return { runId: storageId, tenantId: 'step', seq: checkpoint.nextSeq, event, state };
  }
  function respond(turn: ModelTurn, toolCalls: ToolCall[]): StepResponse {
    rememberGuard();
    return {
      action: { role: 'assistant', content: turn.text, toolCalls },
      invalidToolCalls: turn.invalidToolCalls, accounting: turn.accounting, usage: turn.usage,
      run_id: publicRunId, call_id: publicCallId, latency_ms: performance.now() - started, prompt_hash: promptHash,
      sessionId, decisions,
    };
  }
  function offeredExternal(): ToolDef[] {
    const tools = req.tools ?? [];
    if (cfg.profile.toolLoading !== 'on_demand') return tools.map(wireTool);
    const active = new Set(checkpoint.session.activeTools);
    return tools.filter(tool => active.has(tool.name)).map(tool => ({
      name: tool.name, description: tool.description ?? '', parameters: tool.parameters,
    }));
  }
  function modelRequest(): ChatRequest {
    const laid = buildModelRequest({
      task: { tenantId: checkpoint.task.tenantId, input: checkpoint.task.input, model: req.model ?? 'local', capabilities: checkpoint.task.capabilities },
      profile: cfg.profile, stableSystem: checkpoint.stableSystem, history: checkpoint.messages,
      plan: checkpoint.session.plan, progress: checkpoint.session.progress, evidenceIndex: '',
      externalTools: [], internalTools: [], sampling,
    });
    return { ...laid, tools: [...offeredExternal(), ...internal.map(tool => tool.definition)] };
  }
  function delegateUnknown(turn: ModelTurn): ToolCall[] | undefined {
    if (!req.benchmarkUnknownTools) return undefined;
    if (turn.invalidToolCalls.length === 0 || turn.invalidToolCalls.some(call => call.error !== 'unknown_tool')) return undefined;
    const calls: ToolCall[] = [
      ...turn.toolCalls,
      ...turn.invalidToolCalls.map(call => ({ id: call.id, name: call.name, args: call.args ?? {} })),
    ];
    const order = turn.toolCallOrder;
    if (!order || new Set(order).size !== calls.length || calls.some(call => !order.includes(call.id))) {
      fail('INVALID_MODEL_RESPONSE', { accounting: turn.accounting, usage: turn.usage, invalidToolCalls: turn.invalidToolCalls });
    }
    calls.sort((left, right) => order.indexOf(left.id) - order.indexOf(right.id));
    return calls;
  }

  function latestExternal(): { call: ToolCall; answered: boolean } | undefined {
    const answered = toolIds(checkpoint.messages);
    for (let index = checkpoint.messages.length - 1; index >= 0; index -= 1) {
      const message = checkpoint.messages[index]!;
      if (message.role !== 'assistant' || !message.toolCalls?.length) continue;
      const external = message.toolCalls.filter(call => !isInternal(call.name));
      if (external.length === 0) continue;
      const call = external[0]!;
      return { call, answered: answered.has(call.id) };
    }
    return undefined;
  }
  /** Gate one external call. Later calls in the same model response wait until this result is observed. */
  function returnExternal(turn: ModelTurn, calls: readonly ToolCall[]): StepResponse {
    const [first, ...rest] = calls;
    if (!first) {
      checkpoint.messages.push(assistantMessage(turn, []));
      return respond(turn, []);
    }
    if (rest.length > 0) checkpoint.queuedExternal = [...(checkpoint.queuedExternal ?? []), ...rest];
    gate(first, false);
    checkpoint.messages.push(assistantMessage(turn, [first]));
    return respond({ ...turn, toolCalls: [first] }, [first]);
  }
  function releaseQueued(): StepResponse | undefined {
    const queued = checkpoint.queuedExternal ?? [];
    if (queued.length === 0) return undefined;
    const latest = latestExternal();
    if (!latest?.answered) {
      if (!latest) {
        delete checkpoint.queuedExternal;
        return undefined;
      }
      gate(latest.call, false);
      return respond({ text: '', toolCalls: [latest.call], invalidToolCalls: [], accounting: null, usage: null }, [latest.call]);
    }
    const next = queued[0]!;
    const remaining = queued.slice(1);
    if (remaining.length === 0) delete checkpoint.queuedExternal;
    else checkpoint.queuedExternal = remaining;
    gate(next, false);
    const turn: ModelTurn = { text: '', toolCalls: [next], invalidToolCalls: [], accounting: null, usage: null };
    checkpoint.messages.push(assistantMessage(turn, [next]));
    return respond(turn, [next]);
  }

  function refreshState(): void {
    state.plan = checkpoint.session.plan;
    state.progress = checkpoint.session.progress;
    state.activeTools = checkpoint.session.activeTools;
    state.provenanceIndex = checkpoint.session.provenanceIndex;
    if (checkpoint.session.compactionId === undefined) delete state.compactionId;
    else state.compactionId = checkpoint.session.compactionId;
  }
  async function prepareOffload(): Promise<void> {
    let defs: ToolDef[] = modelRequest().tools ?? [];
    for (const extension of cfg.extensions ?? []) {
      if (!extension.prepareContext) continue;
      const sink: ContextSink = {};
      const prepared = structuredClone(state) as PreparedSessionState;
      (prepared.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds = { tenantId: 'step', runId: storageId };
      prepared.compactionSink = sink;
      prepared.abortSignal = signal;
      prepared.enabledHooks = cfg.profile.hooks;
      prepared.toolDefs = defs;
      prepared.preCompact = async payload => (await settle('PreCompact', checkpoint.nextSeq, payload)).decision.kind === 'allow';
      let next: SessionState;
      try { next = await extension.prepareContext(prepared); }
      catch {
        applyOverlay(checkpoint, sink);
        refreshState();
        fail(signal.aborted ? 'CANCELLED' : 'MODEL_ERROR');
      }
      if (!sink.meta) {
        if (!applyContextPreparation(checkpoint, next)) fail('MODEL_ERROR');
        refreshState();
        defs = modelRequest().tools ?? [];
        continue;
      }
      applyOverlay(checkpoint, sink);
      const post = structuredClone(checkpoint);
      if (!applyContextPreparation(post, next) || post.session?.compactionId !== sink.meta.compactionId) fail('MODEL_ERROR');
      try {
        await commitEvents(events => session.commitContext(post, [...events, ...compactionEvents(sink.meta!)], budgetRow(post), sink.beforeSwap));
      } catch {
        refreshState();
        fail('MODEL_ERROR');
      }
      installCheckpoint(checkpoint, post);
      refreshState();
      defs = modelRequest().tools ?? [];
      try {
        await settle('PostCompact', checkpoint.nextSeq, {
          compactionId: sink.meta.compactionId, mode: sink.meta.mode, fallback: sink.meta.fallback, modelCall: sink.meta.modelCall,
          ...(sink.meta.artifact !== undefined ? { artifact: sink.meta.artifact } : {}),
        });
      } catch { /* observer only */ }
    }
  }

  await resumeReserved();
  foldUpstream();
  const released = releaseQueued();
  if (released) return released;

  while (checkpoint.used.modelCalls < checkpoint.limits.modelCalls) {
    await prepareOffload();
    if (checkpoint.used.modelCalls >= checkpoint.limits.modelCalls) fail('BUDGET_EXCEEDED');
    const request = modelRequest();
    const seq = checkpoint.nextSeq;
    const pre = await settle('PreModel', seq, { request });
    if (pre.decision.kind !== 'allow') fail('MODEL_ERROR');
    checkpoint.used.modelCalls += 1;
    checkpoint.nextSeq += 1;
    let turn = await collectTurn(cfg.model, request, streamOpts);
    const first = await settle('PostModel', seq, postPayload(turn, repairTools));
    const deniedByOther = first.decision.kind !== 'allow' && first.trail.at(-1)?.hook !== JSON_REPAIR_HOOK;
    if (deniedByOther) fail('TOOL_DENIED');
    const retry = repairEnabled && !repaired ? repairRequest(request, turn, repairTools) : undefined;
    if (retry) {
      if (checkpoint.used.modelCalls >= checkpoint.limits.modelCalls) fail('BUDGET_EXCEEDED');
      const repairSeq = checkpoint.nextSeq;
      const again = await settle('PreModel', repairSeq, { request: retry });
      if (again.decision.kind !== 'allow') fail('MODEL_ERROR');
      checkpoint.used.modelCalls += 1;
      checkpoint.nextSeq += 1;
      turn = await collectTurn(cfg.model, retry, streamOpts);
      repaired = true;
      const second = await settle('PostModel', repairSeq, postPayload(turn, repairTools));
      if (second.decision.kind !== 'allow' && second.trail.at(-1)?.hook !== JSON_REPAIR_HOOK) fail('TOOL_DENIED');
    }
    const delegated = delegateUnknown(turn);
    if (!delegated && rejectsTurn(turn, req.benchmarkUnknownTools === true)) {
      fail('INVALID_MODEL_RESPONSE', { accounting: turn.accounting, usage: turn.usage, invalidToolCalls: turn.invalidToolCalls });
    }
    const calls = delegated ?? turn.toolCalls;
    const internalCalls = calls.filter(call => isInternal(call.name));
    const externalCalls = calls.filter(call => !isInternal(call.name));
    if (internalCalls.length > 0) {
      checkpoint.messages.push(assistantMessage(turn, internalCalls));
      for (const call of internalCalls) {
        const outcome = await settle('PreTool', checkpoint.nextSeq, { id: call.id, name: call.name, args: call.args, internal: true });
        if (outcome.decision.kind !== 'allow') fail('TOOL_DENIED');
        gate(call, true);
        const tool = internalByName.get(call.name);
        if (!tool) fail('UNKNOWN_TOOL');
        const parsed = tool.schema.safeParse(call.args);
        if (!parsed.success) fail('INVALID_TOOL_ARGS');
        const result = await reuseOrRun(tool, call, parsed.data);
        checkpoint.messages.push({ role: 'tool', content: canonical(result), toolCallId: call.id });
        if (engine) engine.absorbFreeText(result);
        await settle('PostTool', checkpoint.nextSeq, { id: call.id, name: call.name, args: parsed.data, internal: true, result });
        previousToolIds.add(call.id);
        await commitEvents(events => session.save(checkpoint, 'RUNNING', { seq: checkpoint.nextSeq++, kind: 'tool', payload: { id: call.id, name: call.name, args: parsed.data, result }, status: 'SUCCEEDED' }, { budget: budgetRow(checkpoint), events }));
      }
      rememberGuard();
      repaired = false;
      continue;
    }
    if (externalCalls.length > 0) return returnExternal(turn, externalCalls);
    checkpoint.messages.push(assistantMessage(turn, []));
    return respond(turn, []);
  }
  fail('BUDGET_EXCEEDED');
}

/** Same accept rule as the C0 route: malformed JSON, or any invalid call when unknown tools stay local. */
function rejectsTurn(turn: ModelTurn, benchmarkUnknownTools: boolean): boolean {
  return turn.invalidToolCalls.some(call => call.error === 'malformed_json' || !benchmarkUnknownTools);
}

function postPayload(turn: ModelTurn, tools: readonly RepairTool[]): unknown {
  return {
    response: { text: turn.text, toolCalls: turn.toolCalls, invalidToolCalls: turn.invalidToolCalls },
    tools: tools.map(tool => ({ name: tool.name, ...(tool.parameters ? { parameters: tool.parameters } : {}) })),
  };
}
