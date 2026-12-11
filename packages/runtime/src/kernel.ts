import { withSessionTrace, withSpan } from 'tracing/span';
import { z } from 'zod';
import type { ChatChunk, Message, ToolCall, ToolDef } from 'models/types';
import type { ProvenanceState } from '../../guard/src/provenance.js';
import { actionKey, canonical, hash } from './actions.js';
import { evidenceFailpoint, notifyEvidence, PRECONDITION_WRITE_TOOLS, runToolCall, settlePrecondition, writeTargetFor } from './evidenceChannel.js';
import { available, limits } from './budget.js';
import type { Executor } from './executorTypes.js';
import { HOOK_EVENTS, runHooks, type Hook, type HookDecision, type HookEvent, type HookTrailEntry } from './hooks.js';
import { internalToolsFor, runInternalTool } from './internalTools.js';
import { DEFAULT_SAMPLING, loadProfile, profileIdentity, samplingSchema, type Profile, type Sampling } from './profiles.js';
import { buildModelRequest, buildStableSystem } from './systemPrompt.js';
import type { BudgetRow, EventInput, HarnessRunInfo, PostgresStore, RunSession, RunView } from './store.js';
import { authorizeCall, observeSecurity, requiresApproval, type Tool } from './tools.js';
import type { Approval, Budget, Checkpoint, Deps, ErrorCode, RunResult, Task } from './types.js';
import { captureDelivery, runCost } from './cost.js';
import { applyContextPreparation, applyOverlay, compactionEvents, installCheckpoint, type ContextSink, type PreparedSessionState } from './contextPrep.js';
import { hookEvents, noteHookSpan } from './hookEvents.js';
import { runStep } from './stepSession.js';
import { storableText } from './storableText.js';
import { cancelFrame, toolFrame } from './frames.js';
import { failpoint } from './failpoints.js';
export { hookEvents, noteHookSpan };

export type { Profile } from './profiles.js';
export { loadProfile };
export type ProvenanceIndex = ProvenanceState;
export interface SessionState {
  checkpoint: Checkpoint;
  plan: string[];
  progress: string;
  activeTools: string[];
  provenanceIndex: ProvenanceIndex;
  compactionId?: string;
}
export interface HarnessExtension {
  name: string;
  internalTools?(s: SessionState): Tool[];
  hooks?: Hook[];
  systemPromptSection?(s: SessionState): string;
  prepareContext?(s: SessionState): Promise<SessionState>;
  /** A corrective sentence for a call to `name`, which this turn did not offer (loop mode only). */
  unknownToolHint?(name: string): string | undefined;
}
export interface HarnessConfig {
  profile: Profile;
  store: PostgresStore;
  model: import('models/types').ModelClient;
  tools: Tool[];
  extensions?: HarnessExtension[];
  executor?: Executor;
  sampling?: Sampling;
  /** Trusted host limit for loop runs. Step mode uses the published profile. */
  loopBudget?: Budget;
  /** Validate the host's paused row before withRun can stage resume input. */
  resumeSnapshot?: Pick<RunView, 'tenantId' | 'budgetJson'>;
  approvals?: () => readonly Approval[];
}
export type StepHost = {
  tenantId: string; runId: string; capabilities: string[]; tools: Record<string, { sideEffect: boolean }>;
  options?: { plan: string[] };
  benchmark?: { policy: 'none' | 'capability' | 'taint' | 'plan' | 'all' | 'provenance' | 'all-prov'; taskHash: string; trustedText?: string };
};
/** One host observe event. An absent result means the handler raised. */
export type StepObservation = { result?: unknown };
export type StepRequest = {
  model?: 'local'; messages: Message[]; tools?: ToolDef[]; seed?: number; temperature?: number; maxTokens?: number;
  run_id?: string; call_id?: string; sessionId?: string; profile?: string; host?: StepHost;
  /** Set by the API from operator configuration. Callers cannot choose it on the wire. */
  benchmarkUnknownTools?: boolean;
  /** Set by the API from host.observations. Tool call id to the host's observe events (0 or 1). */
  hostObservations?: Record<string, StepObservation[]>;
};
/** Per-call gate fields stay off HookTrailEntry. The step response is the only place they appear. */
export type StepDecision = HookTrailEntry & { tool?: string; callId?: string; internal?: boolean };
export type StepResponse = {
  action: { role: 'assistant'; content: string; toolCalls: ToolCall[] };
  invalidToolCalls: NonNullable<ChatChunk['invalidToolCalls']>;
  accounting: ChatChunk['accounting'] | null; usage: ChatChunk['usage'] | null;
  run_id: string; call_id: string; latency_ms: number; prompt_hash: string; sessionId?: string; decisions?: StepDecision[];
};
export interface Harness {
  run(runId: string, task: Task): Promise<RunResult>;
  step(sessionId: string, req: StepRequest): Promise<StepResponse>;
  resume(runId: string): Promise<RunResult>;
}
export type HarnessCheckpoint = Checkpoint & {
  task: Task;
  stableSystem?: string;
  session: { plan: string[]; progress: string; activeTools: string[]; provenanceIndex: ProvenanceIndex; compactionId?: string };
};
const executors = new WeakMap<Harness, Executor | undefined>();
const harnessProfiles = new WeakMap<Harness, Profile>();

export function harnessProfile(harness: Harness): Profile | undefined {
  return harnessProfiles.get(harness);
}

const taskSchema = z.object({ tenantId: z.string().min(1).max(256), input: z.string().min(1).max(1_000_000), model: z.string().min(1).max(256), capabilities: z.array(z.string().min(1)).max(256) }).strict();
const callSchema = z.object({ id: z.string().min(1), name: z.string().min(1), args: z.unknown() });
const chunkSchema = z.object({ text: z.string().optional(), toolCalls: z.array(callSchema).optional(), invalidToolCalls: z.array(z.object({ id: z.string().min(1), name: z.string().min(1), error: z.enum(['malformed_json', 'unknown_tool']) })).optional() }).passthrough();

const failure = (errorCode: ErrorCode): RunResult => ({ status: 'FAILED', errorCode, budget: { modelCalls: 0, toolCalls: 0 } });
const LEGACY_PROFILE: Profile = {
  name: 'legacy', hooks: [], context: 'none', offload: false, subagents: false, skills: false,
  toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 16 },
};
const EMPTY_PROVENANCE = (): ProvenanceIndex => ({ freeText: [], freeIds: [], structured: [], structuredIds: [] });
type Step = { seq: number; kind: string; payload: unknown; status: string };
type ActionSnap = { status: string; resultJson: unknown };

/**
 * Codes a failed external call may show the model: the codes a Holdfast MCP server sends for a failed tool call
 * (mcp-common server.ts safeCodes), its fallback TOOL_ERROR, and the pool's generic MCP_CALL_FAILED. Anything else
 * becomes TOOL_ERROR, so no provider body, credential or stack text reaches a message.
 */
export const TOOL_FAILURE_CODES: ReadonlySet<string> = new Set([
  'APPROVAL_REQUIRED', 'TOOL_DENIED', 'SCOPE_MISSING', 'IDENTITY_MISMATCH',
  'REPOSITORY_DENIED', 'ACTION_UNKNOWN', 'BINDING_MISMATCH', 'PROVIDER_UNAVAILABLE',
  'PROVIDER_REJECTED', 'STORE_ERROR', 'TASK_NOT_FOUND', 'TASK_INPUT_LATE', 'PRECONDITION_FAILED', 'QUERY_DENIED',
  'TOOL_ERROR', 'MCP_CALL_FAILED',
]);
export function toolFailureCode(error: unknown): string {
  if (!(error instanceof Error)) return 'TOOL_ERROR';
  const head = error.message.split(':', 1)[0] ?? '';
  return TOOL_FAILURE_CODES.has(head) ? head : 'TOOL_ERROR';
}
const READ_FAILURE_TEXT = 'The call failed and changed nothing. You can retry it, change the arguments, or continue without this result.';
/** Codes whose read failure says why (A5.6-fix3 item 3); every other code gets READ_FAILURE_TEXT. */
const READ_FAILURE_TEXTS: ReadonlyMap<string, string> = new Map([
  ['QUERY_DENIED', 'The query was rejected because it uses grammar this tool does not accept, and nothing changed. Sending the same query again gets the same answer. Rewrite it within the grammar in the tool description.'],
]);
export function readFailureContent(code: string): string {
  return canonical({ error: code, message: READ_FAILURE_TEXTS.get(code) ?? READ_FAILURE_TEXT });
}
/**
 * Set by McpClientPool on the tools whose server marks them readOnlyHint (registered symbol, so mcp-common needs no
 * runtime import of this module). Only these tools return a failed call to the model.
 */
export const RETURNS_READ_FAILURE: unique symbol = Symbol.for('holdfast.tool.returnsReadFailure');
/** requiresApproval's write-verb test alone: the appended read word satisfies its read-verb clause. */
function namesWriteVerb(tool: Tool): boolean {
  return requiresApproval({ ...tool, name: `${tool.name}.read`, sideEffect: false });
}
function returnsReadFailure(tool: Tool, internal: boolean): boolean {
  return !internal && tool.sideEffect === false && (tool as { [RETURNS_READ_FAILURE]?: unknown })[RETURNS_READ_FAILURE] === true && !namesWriteVerb(tool);
}
/** The stored code of a FAILED action written by the read-failure path, if the row carries exactly that record. */
function readFailureRecord(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== 'error' || keys[1] !== 'readOnly' || record.readOnly !== true) return undefined;
  return typeof record.error === 'string' && TOOL_FAILURE_CODES.has(record.error) ? record.error : undefined;
}
const UNKNOWN_HINT_CHARS = 1000;
const UNKNOWN_LIST_NAMES = 40;
const UNKNOWN_LIST_CHARS = 2000;
/** Content of the tool message for a call whose name this turn did not offer (A5.6-fix item 2a). */
function unknownToolContent(name: string, offered: readonly Tool[], extensions: readonly HarnessExtension[]): string {
  for (const extension of extensions) {
    let hint: string | undefined;
    try { hint = extension.unknownToolHint?.(name); } catch { hint = undefined; }
    if (typeof hint === 'string' && hint.length > 0 && hint.length <= UNKNOWN_HINT_CHARS) return JSON.stringify({ error: 'UNKNOWN_TOOL', message: hint });
  }
  const searchable = offered.some(tool => tool.name === 'search_tools');
  const head = 'This tool name is not offered in this session. Call one of these tools: ';
  const tail = searchable ? ', or call search_tools to find a tool that is not listed.' : '.';
  const names: string[] = [];
  for (const tool of offered) {
    if (names.length >= UNKNOWN_LIST_NAMES) break;
    const rest = offered.length - names.length - 1;
    const next = [...names, tool.name].join(', ');
    if ((head + next + (rest > 0 ? `, and ${rest} more` : '') + tail).length > UNKNOWN_LIST_CHARS) break;
    names.push(tool.name);
  }
  const more = offered.length - names.length;
  const listed = names.length ? names.join(', ') : 'none';
  return JSON.stringify({ error: 'UNKNOWN_TOOL', message: `${head}${listed}${more > 0 ? `, and ${more} more` : ''}${tail}` });
}
const PROBLEMS_MAX = 5;
const PROBLEM_CHARS = 120;
const ARGUMENT_CHARS = 80;
const SCHEMA_DEPTH = 4;
/** Entries the schema walker collects before ordering and the cap, so a deep problem cannot hide an unaccepted name. */
const WALK_MAX = 32;
/** `note` of a valid call that a turn rejected for another call's invalid arguments did not execute (A5.6-fix2 item 2). */
export const NOT_EXECUTED_NOTE = 'not executed: another call in the same turn had invalid arguments; call it again';
const SCHEMA_MISMATCH = "the arguments do not match this tool's input schema";
/** One entry of an invalid-argument correction: where the arguments failed and which kind of rule. Never a value. */
export type ArgumentProblem = { argument: string; problem: string };
type Issue = Record<string, unknown>;

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const char of text) {
    if (out.length + char.length > max - 3) break;
    out += char;
  }
  return out + '...';
}
function argumentName(path: readonly PropertyKey[]): string {
  return path.length ? clip(path.map(part => String(part)).join('.'), ARGUMENT_CHARS) : '(root)';
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const owns = (value: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(value, key);
/** The JSON kind of a value; never the value itself. */
function kindOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
function valueAt(args: unknown, path: readonly PropertyKey[]): { present: boolean; value: unknown } {
  let value = args;
  for (const part of path) {
    if (typeof value !== 'object' || value === null || typeof part === 'symbol' || !owns(value, part)) return { present: false, value: undefined };
    value = (value as Record<string | number, unknown>)[part];
  }
  return { present: true, value };
}
const NOT_ACCEPTED_PROPERTY = 'not an accepted property';
const NOT_AN_ARGUMENT = 'not an argument of this tool';
const unrecognized = (parent: readonly PropertyKey[]): string => parent.length ? NOT_ACCEPTED_PROPERTY : NOT_AN_ARGUMENT;
const isUnrecognized = (entry: ArgumentProblem): boolean => entry.problem === NOT_AN_ARGUMENT || entry.problem === NOT_ACCEPTED_PROPERTY;
const missing = (parent: readonly PropertyKey[]): string => parent.length ? 'required property is missing' : 'required argument is missing';
const count = (n: unknown, unit: string): string => `${String(n)} ${unit}${String(n) === '1' ? '' : 's'}`;
function bound(origin: unknown, limit: unknown, inclusive: unknown, least: boolean): string {
  const word = least ? 'at least' : 'at most';
  if (origin === 'string') return `must have ${word} ${count(limit, 'character')}`;
  if (origin === 'array' || origin === 'set') return `must have ${word} ${count(limit, 'item')}`;
  return inclusive === false ? `must be ${least ? 'greater' : 'less'} than ${String(limit)}` : `must be ${word} ${String(limit)}`;
}
/** Problems for one structured validation issue; undefined when the issue says nothing about where (an opaque custom issue). */
function issueProblems(issue: Issue, args: unknown): ArgumentProblem[] | undefined {
  const path = Array.isArray(issue.path) ? issue.path.filter((part): part is string | number => typeof part === 'string' || typeof part === 'number') : [];
  const at = (problem: string): ArgumentProblem[] => [{ argument: argumentName(path), problem: clip(problem, PROBLEM_CHARS) }];
  switch (issue.code) {
    case 'unrecognized_keys':
      return Array.isArray(issue.keys) && issue.keys.length ? issue.keys.map(key => ({ argument: argumentName([...path, String(key)]), problem: unrecognized(path) })) : undefined;
    case 'invalid_type': {
      const found = valueAt(args, path);
      return found.present ? at(`expected ${String(issue.expected)}, got ${kindOf(found.value)}`) : at(missing(path.slice(0, -1)));
    }
    case 'invalid_format':
      return at(issue.format === 'regex' && typeof issue.pattern === 'string' ? `does not match the pattern ${issue.pattern}` : `is not a valid ${String(issue.format)}`);
    case 'too_small': return at(bound(issue.origin, issue.minimum, issue.inclusive, true));
    case 'too_big': return at(bound(issue.origin, issue.maximum, issue.inclusive, false));
    case 'invalid_value':
      return at(Array.isArray(issue.values) ? `must be one of ${issue.values.map(option => String(JSON.stringify(option))).join(', ')}` : 'is not an allowed value');
    case 'not_multiple_of': return at(`must be a multiple of ${String(issue.divisor)}`);
    case 'invalid_union': return at('does not match any allowed form');
    case 'invalid_key': return at('has an invalid key');
    case 'invalid_element': return at('has an invalid element');
    default: return path.length ? at('is not valid') : undefined;
  }
}
function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    default: return true;
  }
}
/**
 * Problems found by checking the arguments against the tool's published JSON Schema (`definition.parameters`), the
 * schema the rejecting validator enforces. Used when the validator's issue carries no location, as for MCP tools,
 * whose validator reports one message. Covers type, enum, string length and pattern, number range, array size, and
 * object properties, required and additionalProperties: false, to a bounded depth. Other keywords add nothing.
 */
function schemaProblems(schema: unknown, value: unknown, path: readonly string[], depth: number, out: ArgumentProblem[]): void {
  if (out.length >= WALK_MAX || !isPlainObject(schema)) return;
  const push = (at: readonly string[], problem: string): void => {
    if (out.length < WALK_MAX) out.push({ argument: argumentName(at), problem: clip(problem, PROBLEM_CHARS) });
  };
  const types = typeof schema.type === 'string' ? [schema.type] : Array.isArray(schema.type) ? schema.type.filter((type): type is string => typeof type === 'string') : [];
  if (types.length && !types.some(type => typeMatches(type, value))) {
    push(path, `expected ${types.join(' or ')}, got ${kindOf(value)}`);
    return;
  }
  const options = schema.enum;
  if (Array.isArray(options) && options.every(option => option === null || typeof option !== 'object') && !options.some(option => option === value)) {
    push(path, `must be one of ${options.map(option => String(JSON.stringify(option))).join(', ')}`);
    return;
  }
  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) push(path, `must have at least ${count(schema.minLength, 'character')}`);
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) push(path, `must have at most ${count(schema.maxLength, 'character')}`);
    if (typeof schema.pattern === 'string') {
      let pattern: RegExp | undefined;
      try { pattern = new RegExp(schema.pattern, 'u'); } catch { pattern = undefined; }
      if (pattern && !pattern.test(value)) push(path, `does not match the pattern ${schema.pattern}`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) push(path, `must be at least ${schema.minimum}`);
    if (typeof schema.maximum === 'number' && value > schema.maximum) push(path, `must be at most ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) push(path, `must be greater than ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) push(path, `must be less than ${schema.exclusiveMaximum}`);
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) push(path, `must have at least ${count(schema.minItems, 'item')}`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) push(path, `must have at most ${count(schema.maxItems, 'item')}`);
    if (depth < SCHEMA_DEPTH && isPlainObject(schema.items)) value.forEach((item, index) => schemaProblems(schema.items, item, [...path, String(index)], depth + 1, out));
  }
  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    if (schema.additionalProperties === false) for (const key of Object.keys(value)) if (!owns(properties, key)) push([...path, key], unrecognized(path));
    if (Array.isArray(schema.required)) for (const key of schema.required) if (typeof key === 'string' && !owns(value, key)) push([...path, key], missing(path));
    if (depth < SCHEMA_DEPTH) for (const [key, property] of Object.entries(properties)) if (owns(value, key)) schemaProblems(property, value[key], [...path, key], depth + 1, out);
  }
}
/**
 * The `problems` of an invalid-argument correction (A5.6-fix2 item 2): at most five entries derived from the schema
 * validation, each naming an argument path (or "(root)") and the kind of rule it failed, with no argument value.
 * Unaccepted argument and property names are listed before other problems.
 */
export function argumentProblems(tool: { definition: { parameters: Record<string, unknown> } }, args: unknown, error: unknown): ArgumentProblem[] {
  const fallback = [{ argument: '(root)', problem: SCHEMA_MISMATCH }];
  try {
    const raw = typeof error === 'object' && error !== null ? (error as { issues?: unknown }).issues : undefined;
    const issues = Array.isArray(raw) ? raw : [];
    const found: ArgumentProblem[] = [];
    let opaque = issues.length === 0;
    for (const issue of issues) {
      const problems = isPlainObject(issue) ? issueProblems(issue, args) : undefined;
      if (problems) found.push(...problems);
      else opaque = true;
    }
    if (opaque) schemaProblems(tool.definition.parameters, args, [], 0, found);
    // Names the tool does not accept come first, so the cap never hides an argument the model has to drop.
    const ordered = [...found.filter(isUnrecognized), ...found.filter(entry => !isUnrecognized(entry))];
    const seen = new Set<string>();
    const unique = ordered.filter(entry => {
      const key = `${entry.argument}\u0000${entry.problem}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, PROBLEMS_MAX);
    return unique.length ? unique : fallback;
  } catch { return fallback; }
}
/** Tool message for a call of a rejected turn whose own arguments failed the tool's schema. */
function invalidArgumentsContent(code: ErrorCode, problems: readonly ArgumentProblem[] | undefined): string {
  return JSON.stringify(problems?.length ? { error: code, problems } : { error: code });
}
type Gate = { stop: true } | { stop: false; decision: HookDecision };
type Outcome = { decision: HookDecision; trail: HookTrailEntry[] };

class EventWriter {
  private buffer: EventInput[] = [];
  constructor(private readonly session: RunSession, private readonly enabled: boolean, private readonly budget: () => BudgetRow) {}
  record(events: readonly EventInput[]): void { if (this.enabled) this.buffer.push(...events); }
  private packed(): { events: EventInput[]; budget: BudgetRow } | undefined {
    if (!this.enabled) return undefined;
    return { events: this.buffer, budget: this.budget() };
  }
  private commitBuffer(): void { if (this.enabled) this.buffer = []; }
  async save(checkpoint: Checkpoint, status = 'RUNNING', step?: Step): Promise<void> {
    const extras = this.packed();
    await this.session.save(checkpoint, status, step, extras);
    this.commitBuffer();
  }
  async reserve(checkpoint: Checkpoint, key: string, tool: string, argsHash: string, step: Step): Promise<void> {
    const extras = this.packed();
    await this.session.reserveAction(checkpoint, key, tool, argsHash, step, extras);
    this.commitBuffer();
  }
  async create(tenantId: string, checkpoint: Checkpoint, info: HarnessRunInfo, status: string): Promise<void> {
    const extras = this.packed();
    await this.session.createHarnessRun(tenantId, checkpoint, info, status, { events: extras?.events ?? [], budget: extras?.budget ?? this.budget() });
    this.commitBuffer();
  }
  async markAction(key: string, status: 'UNKNOWN' | 'SUCCEEDED' | 'FAILED', result?: unknown): Promise<void> {
    if (this.enabled && this.buffer.length) throw new Error('UNFLUSHED_EVENTS');
    if (result === undefined) await this.session.markAction(key, status);
    else await this.session.markAction(key, status, result);
  }
  async commitContext(checkpoint: Checkpoint, events: EventInput[], beforeCommit?: () => void): Promise<void> {
    const combined = [...(this.enabled ? this.buffer : []), ...events];
    await this.session.commitContext(checkpoint, combined, { limit: checkpoint.limits, used: { ...checkpoint.used }, reserved: { modelCalls: 0, toolCalls: 0 } }, beforeCommit);
    this.commitBuffer();
  }
  async failPrecondition(checkpoint: Checkpoint, key: string, step: Step, beforeCommit?: () => void): Promise<void> {
    const extras = this.packed();
    await this.session.commitPreconditionFailure(checkpoint, key, step, { events: extras?.events ?? [], budget: extras?.budget ?? this.budget() }, beforeCommit);
    this.commitBuffer();
  }
}

function denyPatch(outcome: Outcome): Outcome {
  const trail = outcome.trail.map((entry, index) => index === outcome.trail.length - 1 ? { ...entry, decision: { kind: 'deny' as const, reason: 'bad_patch' } } : entry);
  return { decision: { kind: 'deny', reason: 'bad_patch' }, trail };
}
function validateHooks(extensions: readonly HarnessExtension[], profile: Profile): boolean {
  if (new Set(extensions.map(extension => extension.name)).size !== extensions.length) return false;
  const known = new Set(HOOK_EVENTS);
  const hooks: Hook[] = [];
  for (const extension of extensions) {
    for (const hook of extension.hooks ?? []) {
      if (typeof hook?.name !== 'string' || hook.name === '' || typeof hook.run !== 'function') return false;
      if (!Array.isArray(hook.events) || hook.events.length === 0 || new Set(hook.events).size !== hook.events.length || hook.events.some(event => !known.has(event))) return false;
      if (hook.timeoutMs !== undefined && !(Number.isSafeInteger(hook.timeoutMs) && hook.timeoutMs >= 1 && hook.timeoutMs <= 600_000)) return false;
      if (hooks.some(existing => existing.name === hook.name)) return false;
      hooks.push(hook);
    }
  }
  if (new Set(profile.hooks).size !== profile.hooks.length) return false;
  return profile.hooks.every(name => hooks.filter(hook => hook.name === name).length === 1);
}

export function createHarness(cfg: HarnessConfig): Harness {
  const harness: Harness = {
    run: (runId, task) => runHarness(cfg, runId, task),
    resume: runId => runHarness(cfg, runId, undefined),
    async step(sessionId: string, req: StepRequest) { return runStep(cfg, sessionId, req); },
  };
  executors.set(harness, cfg.executor);
  harnessProfiles.set(harness, cfg.profile);
  return harness;
}

export { buildStableSystem };
export function harnessFingerprint(task: Task, profile: Profile, tools: Tool[], sampling: Sampling, identity: { profileSha256: string; profileFieldsSha256: string }, cap: { modelCalls: number; toolCalls: number }): string {
  return hash({
    harness: 1, task, limits: cap,
    tools: tools.map(tool => ({ definition: tool.definition, sideEffect: tool.sideEffect })).sort((a, b) => a.definition.name.localeCompare(b.definition.name)),
    profile: profile.name, profileSha256: identity.profileSha256, profileFieldsSha256: identity.profileFieldsSha256, sampling,
  });
}

function syncUsed(used: { modelCalls: number; toolCalls: number }, row: { modelCalls: number; toolCalls: number }): { modelCalls: number; toolCalls: number } {
  return { modelCalls: Math.max(used.modelCalls, row.modelCalls), toolCalls: Math.max(used.toolCalls, row.toolCalls) };
}

/** Call only when no tool call is pending: the queued human input then follows the group's last tool result.
 * The next save persists the moved messages and the cleared queue in one checkpoint write. */
function flushQueuedInput(checkpoint: Checkpoint): void {
  const queued = checkpoint.queuedInput;
  if (queued === undefined) return;
  delete checkpoint.queuedInput;
  if (!Array.isArray(queued)) return;
  for (const content of queued) {
    if (typeof content === 'string' && content !== '') checkpoint.messages.push({ role: 'user', content });
  }
}

/** Action keys the kernel will reserve for this response, in pending-seq order. A response with an unknown tool or
 * rejected arguments runs none of its calls (the whole batch goes back to the model), so it requests no keys. */
function actionKeysForCalls(runId: string, startSeq: number, offered: readonly Pick<Tool, 'name' | 'schema'>[], calls: readonly { name: string; args: unknown }[]): string[] {
  let seq = startSeq;
  const keys: string[] = [];
  for (const call of calls) {
    const known = offered.find(tool => tool.name === call.name);
    if (!known) return [];
    let args: unknown;
    try { args = known.schema.parse(call.args); } catch { return []; }
    try { canonical(args); } catch { return []; }
    keys.push(actionKey(runId, seq, call.name, args));
    seq += 1;
  }
  return keys;
}

async function runHarness(cfg: HarnessConfig, rawRunId: string, rawTask: Task | undefined): Promise<RunResult> {
  const extensions = cfg.extensions ?? [];
  const resume = rawTask === undefined;
  let runId = rawRunId;
  let task = rawTask;
  let sampling: Sampling;
  let identity: { profileSha256: string; profileFieldsSha256: string };
  let cap: { modelCalls: number; toolCalls: number };
  const fingerprintOf = (input: Task) => harnessFingerprint(input, cfg.profile, cfg.tools, sampling, identity, cap);
  function storedTask(cp: Checkpoint, tenantId: string): Task | undefined {
    const stored = taskSchema.safeParse((cp as Partial<HarnessCheckpoint>).task);
    if (!stored.success || cp.version !== 1 || stored.data.tenantId !== tenantId) return undefined;
    return cp.fingerprint === fingerprintOf(stored.data) ? stored.data : undefined;
  }
  let fingerprint = '';
  try {
    runId = z.uuid().parse(runId).toLowerCase();
    if (task) task = taskSchema.parse(task);
    identity = profileIdentity(cfg.profile);
    sampling = samplingSchema.parse(cfg.sampling ?? DEFAULT_SAMPLING);
    if (new Set(cfg.tools.map(tool => tool.name)).size !== cfg.tools.length) return failure('INVALID_INPUT');
    if (!validateHooks(extensions, cfg.profile)) return failure('INVALID_INPUT');
    const probe: SessionState = { checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 0, toolCalls: 0 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] }, plan: [], progress: '', activeTools: [], provenanceIndex: EMPTY_PROVENANCE() };
    const internal = internalToolsFor(extensions, probe);
    if (internal.some(tool => cfg.tools.some(external => external.name === tool.name))) return failure('INVALID_INPUT');
    cap = limits(cfg.loopBudget ?? cfg.profile.budget);
    if (task) fingerprint = fingerprintOf(task);
    if (resume && cfg.resumeSnapshot && !storedTask(cfg.resumeSnapshot.budgetJson, cfg.resumeSnapshot.tenantId)) return failure('RUN_INPUT_MISMATCH');
  } catch { return failure('INVALID_INPUT'); }
  try {
    return await withSessionTrace(runId, () => cfg.store.withRun(runId, async session => {
      const loaded = await session.load();
      if (!loaded && resume) return failure('RUN_INPUT_MISMATCH');
      let checkpoint: HarnessCheckpoint;
      let persisted = false;
      if (loaded) {
        checkpoint = loaded.budgetJson as HarnessCheckpoint;
        task = storedTask(checkpoint, loaded.tenantId);
        if (!task) return failure('RUN_INPUT_MISMATCH');
        if (checkpoint.result && checkpoint.result.status !== 'NEEDS_APPROVAL') return { ...checkpoint.result, cost: runCost(checkpoint) };
        delete checkpoint.result;
        persisted = true;
        const budgetRow = await session.budget();
        if (budgetRow) checkpoint.used = syncUsed(checkpoint.used, budgetRow.used);
      } else {
        checkpoint = {
          version: 1, fingerprint, limits: cap, used: { modelCalls: 0, toolCalls: 0 },
          messages: [{ role: 'user', content: task!.input }], nextSeq: 0, corrections: 0, pending: [], deliveries: [],
          task: task!, stableSystem: '', session: { plan: [], progress: '', activeTools: [], provenanceIndex: EMPTY_PROVENANCE() },
        };
      }
      const activeTask = task!;
      const writer = new EventWriter(session, true, () => ({ limit: checkpoint.limits, used: { ...checkpoint.used }, reserved: { modelCalls: 0, toolCalls: 0 } }));
      const inherited = cancelFrame.getStore();
      const signal = inherited ? AbortSignal.any([session.signal, inherited]) : session.signal;
      const admit = async (kind: 'modelCalls' | 'toolCalls'): Promise<boolean> => {
        const row = await session.budget();
        if (row) checkpoint.used = syncUsed(checkpoint.used, row.used);
        const reserved = row?.reserved[kind] ?? 0;
        return checkpoint.used[kind] + reserved < checkpoint.limits[kind];
      };
      const info: HarnessRunInfo = { mode: 'loop', profile: cfg.profile.name, profileSha256: identity.profileSha256 };
      const deps: Deps = { store: cfg.store, model: cfg.model, tools: cfg.tools, budget: cap };
      let ending = false;
      const view = (): SessionState => ({ checkpoint, ...checkpoint.session });
      const hooksFor = (event: HookEvent): Hook[] => {
        const byName = new Map<string, Hook>();
        for (const extension of extensions) for (const hook of extension.hooks ?? []) byName.set(hook.name, hook);
        return cfg.profile.hooks.flatMap(name => {
          const hook = byName.get(name);
          return hook && hook.events.includes(event) ? [hook] : [];
        });
      };
      const note = (event: HookEvent, seq: number, outcome: Outcome): void => {
        writer.record(hookEvents(event, seq, outcome));
        noteHookSpan(event, outcome);
      };
      async function finish(status: RunResult['status'], errorCode?: ErrorCode, extra: Pick<RunResult, 'output' | 'approval'> = {}, step?: Step): Promise<RunResult> {
        const result: RunResult = { status, budget: { ...checkpoint.used }, cost: runCost(checkpoint), ...extra, ...(errorCode ? { errorCode } : {}) };
        checkpoint.result = result;
        if (!ending && (status === 'DONE' || status === 'FAILED' || status === 'BUDGET_EXCEEDED')) {
          ending = true;
          const seq = checkpoint.nextSeq;
          const outcome = await runHooks(hooksFor('SessionEnd'), { runId, tenantId: activeTask.tenantId, seq, event: 'SessionEnd', state: view() }, { result });
          note('SessionEnd', seq, outcome);
          writer.record([{ type: 'session_end', payload: { profile: cfg.profile.name, profileSha256: identity.profileSha256, seq } }]);
        }
        if (!persisted) { await writer.create(activeTask.tenantId, checkpoint, info, status); persisted = true; }
        else await writer.save(checkpoint, status, step);
        return result;
      }
      async function settle(event: HookEvent, seq: number, payload: unknown, rewrite?: (outcome: Outcome) => Outcome, extra: EventInput[] = []): Promise<Gate> {
        let outcome = await runHooks(hooksFor(event), { runId, tenantId: activeTask.tenantId, seq, event, state: view() }, payload);
        if (rewrite) outcome = rewrite(outcome);
        note(event, seq, outcome);
        if (extra.length) writer.record(extra);
        if (signal.aborted) { await finish('FAILED', 'CANCELLED'); return { stop: true }; }
        return { stop: false, decision: outcome.decision };
      }
      if (!persisted) {
        if (cfg.profile.systemPrompt) {
          try { checkpoint.stableSystem = buildStableSystem(extensions, view()); }
          catch { return failure('INVALID_INPUT'); }
        }
        const started = await settle('SessionStart', 0, { task: activeTask }, undefined, [{ type: 'session_start', payload: { profile: cfg.profile.name, profileSha256: identity.profileSha256, seq: 0 } }]);
        if (started.stop) return checkpoint.result!;
        if (started.decision.kind !== 'allow') return finish('FAILED', 'MODEL_ERROR');
        await writer.create(activeTask.tenantId, checkpoint, info, 'RUNNING');
        persisted = true;
      }
      while (true) {
        if (signal.aborted) return finish('FAILED', 'CANCELLED');
        while (checkpoint.pending.length) {
          const pending = checkpoint.pending[0]!;
          const armKey = { runId, seq: pending.seq, toolCallId: pending.id };
          settlePrecondition(armKey);
          try {
          if (pending.hooked === 'ask') return finish('NEEDS_APPROVAL', 'APPROVAL_REQUIRED');
          let listed: Tool[];
          try { listed = internalToolsFor(extensions, view()); }
          catch { return finish('FAILED', 'INVALID_INPUT'); }
          const external = cfg.tools.find(tool => tool.name === pending.name);
          const tool = external ?? listed.find(item => item.name === pending.name);
          const internal = !external && !!tool;
          const key = actionKey(runId, pending.seq, pending.name, pending.args);
          let action: ActionSnap | undefined = await session.action(key);
          if (action?.status === 'PENDING') {
            await writer.markAction(key, 'UNKNOWN');
            action = { ...action, status: 'UNKNOWN' };
          }
          if (!tool) {
            if (!action) return finish('FAILED', 'UNKNOWN_TOOL');
            if (action.status === 'FAILED') return finish('FAILED', 'TOOL_ERROR');
            if (action.status !== 'SUCCEEDED') return finish('NEEDS_APPROVAL', 'ACTION_UNKNOWN');
          }
          let execArgs = pending.args;
          if (tool && pending.hooked === undefined && !action) {
            const pre = await settle('PreTool', pending.seq, { id: pending.id, name: pending.name, args: pending.args, internal }, outcome => {
              if (outcome.decision.kind !== 'modify') return outcome;
              try {
                const patch = tool.schema.parse(outcome.decision.patch);
                canonical(patch);
                const trail = outcome.trail.map((entry, index) => index === outcome.trail.length - 1 ? { ...entry, decision: { kind: 'modify' as const, patch } } : entry);
                return { decision: { kind: 'modify' as const, patch }, trail };
              } catch { return denyPatch(outcome); }
            });
            if (pre.stop) return checkpoint.result!;
            if (pre.decision.kind === 'deny') return finish('FAILED', 'TOOL_DENIED');
            if (pre.decision.kind === 'ask') { pending.hooked = 'ask'; return finish('NEEDS_APPROVAL', 'APPROVAL_REQUIRED'); }
            if (pre.decision.kind === 'modify') execArgs = pre.decision.patch;
          }
          const runKey = action ? key : actionKey(runId, pending.seq, pending.name, execArgs);
          const binding: Approval = { tenantId: activeTask.tenantId, runId, tool: pending.name, actionKey: runKey, argsHash: hash(execArgs) };
          let policyAuthorization: Awaited<ReturnType<typeof authorizeCall>>['policyAuthorization'];
          if (tool && !internal) {
            let authorization: Awaited<ReturnType<typeof authorizeCall>>;
            try { authorization = await authorizeCall(tool, binding, activeTask, { ...deps, approvals: [...(cfg.approvals?.() ?? [])] }, execArgs, checkpoint.security); }
            catch { return finish('FAILED', 'TOOL_DENIED'); }
            if (authorization.decision === 'deny') return finish('FAILED', 'TOOL_DENIED');
            if (authorization.decision === 'needs_approval') return finish('NEEDS_APPROVAL', 'APPROVAL_REQUIRED', { approval: binding });
            if (signal.aborted) return finish('FAILED', 'CANCELLED');
            policyAuthorization = authorization.policyAuthorization;
          }
          if (tool && action?.status === 'UNKNOWN') {
            let lookup: 'done' | 'absent' | undefined;
            try { lookup = await tool.lookup?.(key); } catch { /* Ambiguous external state stays UNKNOWN. */ }
            if (lookup === 'done') {
              const uri = writeTargetFor(pending.name, pending.args);
              if (uri) {
                try {
                  await notifyEvidence({ runId, seq: pending.seq, toolCallId: pending.id, tool: pending.name, contentHash: hash({ reconciled: true }), items: [], writes: [uri] });
                } catch { return finish('NEEDS_APPROVAL', 'ACTION_UNKNOWN', internal ? {} : { approval: binding }); }
              }
              await writer.markAction(key, 'SUCCEEDED', { reconciled: true });
              action = { ...action, status: 'SUCCEEDED', resultJson: { reconciled: true } };
            } else if (lookup !== 'absent') return finish('NEEDS_APPROVAL', 'ACTION_UNKNOWN', internal ? {} : { approval: binding });
            else action = undefined;
          }
          const commitReadFailure = async (code: string, args: unknown): Promise<void> => {
            checkpoint.messages.push({ role: 'tool', content: readFailureContent(code), toolCallId: pending.id });
            checkpoint.pending.shift();
            await writer.save(checkpoint, 'RUNNING', { seq: pending.seq, kind: 'tool', payload: { id: pending.id, name: pending.name, args, error: code }, status: 'FAILED' });
          };
          if (action?.status === 'FAILED') {
            const stored = tool && returnsReadFailure(tool, internal) ? readFailureRecord(action.resultJson) : undefined;
            if (stored === undefined) return finish('FAILED', 'TOOL_ERROR');
            await commitReadFailure(stored, pending.args);
            if (signal.aborted) return finish('FAILED', 'CANCELLED');
            continue;
          }
          let result: unknown = action?.resultJson;
          if (!action) {
            if (!tool) return finish('FAILED', 'UNKNOWN_TOOL');
            const reserving = !internal || tool.sideEffect;
            if (reserving) {
              if (!internal) {
                if (!(await admit('toolCalls'))) return finish('BUDGET_EXCEEDED', 'BUDGET_EXCEEDED');
                checkpoint.used.toolCalls++;
              }
              pending.args = execArgs;
              pending.hooked = 'reserved';
              await writer.reserve(checkpoint, runKey, pending.name, binding.argsHash, { seq: pending.seq, kind: 'tool', payload: { id: pending.id, name: pending.name, args: execArgs }, status: 'PENDING' });
              try {
                signal.throwIfAborted();
                result = internal
                  ? await toolFrame.run({ runId, seq: pending.seq, toolCallId: pending.id }, () => runInternalTool(tool, execArgs, { ...binding, signal }))
                  : await runToolCall({ ...armKey, tool: pending.name, enabledHooks: cfg.profile.hooks }, () => withSpan(tool.traceKind ?? 'tool', { 'holdfast.run_id': runId }, async () => {
                    const value = await tool.run(structuredClone(execArgs), { ...binding, signal, ...(policyAuthorization ? { policyAuthorization } : {}) }) ?? null;
                    canonical(value);
                    return storableText(value);
                  }));
              } catch (error) {
                if (error instanceof Error && error.message === 'PRECONDITION_FAILED' && !internal && (PRECONDITION_WRITE_TOOLS as readonly string[]).includes(pending.name)) {
                  const message = { role: 'tool' as const, content: canonical({ error: 'PRECONDITION_FAILED' }), toolCallId: pending.id };
                  const committed = { ...checkpoint, messages: [...checkpoint.messages, message], pending: checkpoint.pending.slice(1) };
                  try {
                    await writer.failPrecondition(committed, runKey, { seq: pending.seq, kind: 'tool', payload: { id: pending.id, name: pending.name, args: execArgs, error: 'PRECONDITION_FAILED' }, status: 'FAILED' }, () => evidenceFailpoint('evidence_precondition_commit'));
                  } catch { return finish('NEEDS_APPROVAL', 'ACTION_UNKNOWN', { approval: binding }); }
                  checkpoint.messages.push(message);
                  checkpoint.pending.shift();
                  continue;
                }
                if (returnsReadFailure(tool, internal) && !signal.aborted) {
                  // A failed read changed nothing: record the code on the action first, so a replay after a crash
                  // answers with the same message and never runs this key again.
                  const code = toolFailureCode(error);
                  await writer.markAction(runKey, 'FAILED', { error: code, readOnly: true });
                  await commitReadFailure(code, execArgs);
                  if (signal.aborted) return finish('FAILED', 'CANCELLED');
                  continue;
                }
                const ambiguous = requiresApproval(tool);
                await writer.markAction(runKey, ambiguous ? 'UNKNOWN' : 'FAILED');
                return finish(ambiguous ? 'NEEDS_APPROVAL' : 'FAILED', ambiguous ? 'ACTION_UNKNOWN' : 'TOOL_ERROR', ambiguous && !internal ? { approval: binding } : {});
              }
              await writer.markAction(runKey, 'SUCCEEDED', result);
              if (pending.name === 'spawn_agent') failpoint('after_parent_mark');
            } else {
              try {
                signal.throwIfAborted();
                result = await toolFrame.run({ runId, seq: pending.seq, toolCallId: pending.id }, () => runInternalTool(tool, execArgs, { ...binding, signal }));
              } catch { return finish('FAILED', 'TOOL_ERROR'); }
            }
          }
          if (internal && tool) {
            const row = await session.budget();
            if (row) checkpoint.used = syncUsed(checkpoint.used, row.used);
          }
          const post = await settle('PostTool', pending.seq, { id: pending.id, name: pending.name, args: execArgs, internal: internal && !!tool, result }, outcome => {
            if (outcome.decision.kind !== 'modify') return outcome;
            try { canonical(outcome.decision.patch); return outcome; }
            catch { return denyPatch(outcome); }
          });
          if (post.stop) return checkpoint.result!;
          if (post.decision.kind === 'deny') return finish('FAILED', 'TOOL_DENIED');
          if (post.decision.kind === 'ask') { pending.hooked = 'ask'; return finish('NEEDS_APPROVAL', 'APPROVAL_REQUIRED'); }
          const content = post.decision.kind === 'modify' ? canonical(post.decision.patch) : canonical(result);
          checkpoint.messages.push({ role: 'tool', content, toolCallId: pending.id });
          checkpoint.pending.shift();
          await writer.save(checkpoint, 'RUNNING', { seq: pending.seq, kind: 'tool', payload: { id: pending.id, name: pending.name, args: execArgs, result }, status: 'SUCCEEDED' });
          if (signal.aborted) return finish('FAILED', 'CANCELLED');
          } finally { settlePrecondition(armKey); }
        }
        flushQueuedInput(checkpoint);
        if (!(await admit('modelCalls'))) return finish('BUDGET_EXCEEDED', 'BUDGET_EXCEEDED');
        let prepInternal: Tool[];
        try { prepInternal = internalToolsFor(extensions, view()); }
        catch { return finish('FAILED', 'INVALID_INPUT'); }
        // Recomputed after each extension, so a later extension sees tools an earlier one activated in this pass.
        const currentPrepDefs = () => {
          const prepExternal = cfg.profile.toolLoading === 'on_demand' ? cfg.tools.filter(tool => checkpoint.session.activeTools.includes(tool.name)) : cfg.tools;
          return [...prepExternal, ...prepInternal].map(tool => tool.definition);
        };
        let prepDefs = currentPrepDefs();
        try {
          for (const extension of extensions) {
            if (!extension.prepareContext) continue;
            const sink: ContextSink = {};
            const prepared = structuredClone(view()) as PreparedSessionState;
            (prepared.checkpoint as { artifactIds?: { tenantId: string; runId: string } }).artifactIds = { tenantId: activeTask.tenantId, runId };
            prepared.compactionSink = sink;
            prepared.abortSignal = signal;
            prepared.enabledHooks = cfg.profile.hooks;
            prepared.toolDefs = prepDefs;
            prepared.preCompact = async payload => {
              const outcome = await runHooks(hooksFor('PreCompact'), { runId, tenantId: activeTask.tenantId, seq: checkpoint.nextSeq, event: 'PreCompact', state: view() }, payload);
              note('PreCompact', checkpoint.nextSeq, outcome);
              return outcome.decision.kind === 'allow';
            };
            let next: SessionState;
            try { next = await extension.prepareContext(prepared); }
            catch {
              applyOverlay(checkpoint, sink);
              return finish('FAILED', signal.aborted ? 'CANCELLED' : 'MODEL_ERROR');
            }
            if (!sink.meta) {
              if (!applyContextPreparation(checkpoint, next)) return finish('FAILED', 'MODEL_ERROR');
              prepDefs = currentPrepDefs();
              continue;
            }
            applyOverlay(checkpoint, sink);
            const post = structuredClone(checkpoint);
            if (!applyContextPreparation(post, next) || post.session.compactionId !== sink.meta.compactionId) return finish('FAILED', 'MODEL_ERROR');
            try { await writer.commitContext(post, compactionEvents(sink.meta), sink.beforeSwap); }
            catch { return finish('FAILED', 'MODEL_ERROR'); }
            installCheckpoint(checkpoint, post);
            prepDefs = currentPrepDefs();
            try {
              const observed = await runHooks(hooksFor('PostCompact'), { runId, tenantId: activeTask.tenantId, seq: checkpoint.nextSeq, event: 'PostCompact', state: view() }, {
                compactionId: sink.meta.compactionId, mode: sink.meta.mode, fallback: sink.meta.fallback, modelCall: sink.meta.modelCall,
                ...(sink.meta.artifact !== undefined ? { artifact: sink.meta.artifact } : {}),
              });
              note('PostCompact', checkpoint.nextSeq, observed);
            } catch { /* a PostCompact failure is recorded by runHooks and does not undo the swap */ }
          }
        } catch { return finish('FAILED', 'MODEL_ERROR'); }
        if (!(await admit('modelCalls'))) return finish('BUDGET_EXCEEDED', 'BUDGET_EXCEEDED');
        let offeredInternal: Tool[];
        try { offeredInternal = internalToolsFor(extensions, view()); }
        catch { return finish('FAILED', 'INVALID_INPUT'); }
        const offeredExternal = cfg.profile.toolLoading === 'on_demand' ? cfg.tools.filter(tool => checkpoint.session.activeTools.includes(tool.name)) : cfg.tools;
        const offered = [...offeredExternal, ...offeredInternal];
        if (new Set(offered.map(tool => tool.name)).size !== offered.length) return finish('FAILED', 'INVALID_INPUT');
        const seq = checkpoint.nextSeq;
        const request = buildModelRequest({
          task: activeTask, profile: cfg.profile, stableSystem: checkpoint.stableSystem ?? '', history: checkpoint.messages,
          plan: checkpoint.session.plan, progress: checkpoint.session.progress, evidenceIndex: '',
          externalTools: offeredExternal, internalTools: offeredInternal, sampling,
        });
        const pre = await settle('PreModel', seq, { request });
        if (pre.stop) return checkpoint.result!;
        if (pre.decision.kind !== 'allow') return finish('FAILED', 'MODEL_ERROR');
        checkpoint.nextSeq++;
        checkpoint.used.modelCalls++;
        const toolSeq = checkpoint.nextSeq;
        const callId = `${runId}:${seq}`;
        await writer.save(checkpoint, 'RUNNING', { seq, kind: 'model', payload: { callId }, status: 'PENDING' });
        const response: ChatChunk = { text: '', toolCalls: [], invalidToolCalls: [] };
        let hasContent = false;
        try {
          for await (const raw of cfg.model.stream(request, { signal, run_id: runId, call_id: callId, actionKeysFor: calls => actionKeysForCalls(runId, toolSeq, offered, calls) })) {
            const chunk = chunkSchema.parse(raw);
            if (chunk.text !== undefined || chunk.toolCalls?.length || chunk.invalidToolCalls?.length) hasContent = true;
            response.text += chunk.text ?? '';
            response.toolCalls!.push(...(chunk.toolCalls as ToolCall[] ?? []));
            response.invalidToolCalls!.push(...(chunk.invalidToolCalls ?? []));
            Object.assign(response, captureDelivery(raw));
          }
        } catch (error) {
          checkpoint.deliveries.push({ callId, ...captureDelivery(error) });
          return finish('FAILED', signal.aborted ? 'CANCELLED' : error instanceof z.ZodError ? 'INVALID_MODEL_RESPONSE' : 'MODEL_ERROR');
        }
        checkpoint.deliveries.push({ callId, ...(response.accounting ? { accounting: response.accounting } : {}), ...(response.observerStatus ? { observerStatus: response.observerStatus } : {}) });
        if (signal.aborted) return finish('FAILED', 'CANCELLED');
        if (!hasContent) return finish('FAILED', 'INVALID_MODEL_RESPONSE');
        const post = await settle('PostModel', seq, { response: { text: response.text ?? '', toolCalls: response.toolCalls ?? [], invalidToolCalls: response.invalidToolCalls ?? [] } });
        if (post.stop) return checkpoint.result!;
        if (post.decision.kind !== 'allow') return finish('FAILED', 'MODEL_ERROR', {}, { seq, kind: 'model', payload: { callId, errorCode: 'MODEL_ERROR' }, status: 'FAILED' });
        const calls = response.toolCalls!;
        const invalid = response.invalidToolCalls!;
        if (new Set([...calls, ...invalid].map(call => call.id)).size !== calls.length + invalid.length) return finish('FAILED', 'INVALID_MODEL_RESPONSE');
        const parsed: ToolCall[] = [];
        // Calls whose own arguments were rejected, with the schema problems when the schema rejected them (A5.6-fix2).
        const rejected = new Map<string, ArgumentProblem[] | undefined>();
        let invalidCode: ErrorCode | undefined = invalid.some(call => call.error === 'unknown_tool') ? 'UNKNOWN_TOOL' : invalid.length ? 'INVALID_TOOL_ARGS' : undefined;
        for (const call of calls) {
          const known = offered.find(tool => tool.name === call.name);
          if (!known) { invalidCode = 'UNKNOWN_TOOL'; continue; }
          let args: unknown;
          try { args = known.schema.parse(call.args); } catch (error) {
            invalidCode ??= 'INVALID_TOOL_ARGS';
            rejected.set(call.id, argumentProblems(known, call.args, error));
            continue;
          }
          try {
            canonical(args); parsed.push({ ...call, args });
          } catch { invalidCode ??= 'INVALID_TOOL_ARGS'; rejected.set(call.id, undefined); }
        }
        if (invalidCode) {
          const argumentsRejected = rejected.size > 0 || invalid.some(call => call.error !== 'unknown_tool');
          checkpoint.messages.push({ role: 'assistant', content: response.text ?? '', toolCalls: [...calls.map(call => ({ ...call, args: {} })), ...invalid.map(call => ({ id: call.id, name: call.name, args: {} }))] });
          for (const call of calls) {
            const unknown = !offered.some(tool => tool.name === call.name);
            const content = unknown ? unknownToolContent(call.name, offered, extensions)
              : rejected.has(call.id) ? invalidArgumentsContent(invalidCode, rejected.get(call.id))
              : JSON.stringify(argumentsRejected ? { error: invalidCode, note: NOT_EXECUTED_NOTE } : { error: invalidCode });
            checkpoint.messages.push({ role: 'tool', content, toolCallId: call.id });
          }
          for (const call of invalid) {
            checkpoint.messages.push({ role: 'tool', content: call.error === 'unknown_tool' ? unknownToolContent(call.name, offered, extensions) : JSON.stringify({ error: invalidCode }), toolCallId: call.id });
          }
          checkpoint.corrections++;
          const failedStep = { seq, kind: 'model', payload: { callId, errorCode: invalidCode }, status: 'FAILED' };
          if (checkpoint.corrections > 2) return finish('FAILED', invalidCode, {}, failedStep);
          await writer.save(checkpoint, 'RUNNING', failedStep);
          continue;
        }
        checkpoint.corrections = 0;
        checkpoint.messages.push({ role: 'assistant', content: response.text ?? '', ...(parsed.length ? { toolCalls: parsed } : {}) });
        checkpoint.pending = parsed.map(call => ({ ...call, seq: checkpoint.nextSeq++ }));
        const completedStep = { seq, kind: 'model', payload: { callId, response }, status: 'SUCCEEDED' };
        if (!parsed.length) return finish('DONE', undefined, { output: response.text ?? '' }, completedStep);
        await writer.save(checkpoint, 'RUNNING', completedStep);
      }
    })) ?? failure('RUN_BUSY');
  } catch { return failure('STORE_ERROR'); }
}

export type LegacyLoopDeps = Deps & {
  comparisonProfile?: Awaited<ReturnType<typeof loadProfile>>;
  resumeFingerprint?: string;
};

export async function runLegacy(rawRunId: string, rawTask: Task, deps: LegacyLoopDeps): Promise<RunResult> {
  let runId = rawRunId;
  let task = rawTask;
  let fingerprint: string;
  let info: HarnessRunInfo | undefined;
  let cap;
  try {
    runId = z.uuid().parse(runId).toLowerCase();
    task = taskSchema.parse(task);
    cap = limits(deps.budget);
    if (new Set(deps.tools.map(tool => tool.name)).size !== deps.tools.length) return failure('INVALID_INPUT');
    if (deps.comparisonProfile) {
      const { profileSha256 } = profileIdentity(deps.comparisonProfile);
      info = { mode: 'loop', profile: deps.comparisonProfile.name, profileSha256 };
    }
    fingerprint = hash({
      task, limits: cap, policyVersion: deps.policyVersion ?? 'baseline-v1',
      ...(info && { profileSha256: info.profileSha256 }),
      ...(deps.security && { securityPolicy: deps.security.policyHash }),
      tools: deps.tools.map(tool => ({ definition: tool.definition, sideEffect: tool.sideEffect })).sort((a, b) => a.definition.name.localeCompare(b.definition.name)),
    });
  } catch { return failure('INVALID_INPUT'); }
  // The session store stages approvals on lock acquisition. Reject drift before
  // that write, then check the locked row again to cover concurrent resumes.
  if (deps.resumeFingerprint !== undefined && deps.resumeFingerprint !== fingerprint) return failure('RUN_INPUT_MISMATCH');
  try {
    return await withSessionTrace(runId, () => deps.store.withRun(runId, async session => {
      const row = await session.load();
      let state: Checkpoint;
      const writer = new EventWriter(session, !!info, () => ({ limit: state.limits, used: state.used, reserved: { modelCalls: 0, toolCalls: 0 } }));
      if (row) {
        state = row.budgetJson as Checkpoint;
        if (row.tenantId !== task.tenantId || state.version !== 1 || state.fingerprint !== fingerprint) return failure('RUN_INPUT_MISMATCH');
        if (deps.security && (!state.security || !deps.security.validate(state.security))) return failure('RUN_INPUT_MISMATCH');
        if (state.result && state.result.status !== 'NEEDS_APPROVAL') return { ...state.result, cost: runCost(state) };
        delete state.result;
      } else {
        state = { ...(deps.security ? { security: deps.security.initialize() } : {}), version: 1, fingerprint, limits: cap, used: { modelCalls: 0, toolCalls: 0 }, messages: [{ role: 'user', content: task.input }], nextSeq: 0, corrections: 0, pending: [], deliveries: [] };
        if (info) await writer.create(task.tenantId, state, info, 'RUNNING');
        else await session.create(task.tenantId, state);
      }
      const signal = deps.signal ? AbortSignal.any([deps.signal, session.signal]) : session.signal;
      const finish = async (status: RunResult['status'], errorCode?: ErrorCode, extra: Pick<RunResult, 'output' | 'approval'> = {}, step?: Step): Promise<RunResult> => {
        const result: RunResult = { status, budget: { ...state.used }, cost: runCost(state), ...extra, ...(errorCode ? { errorCode } : {}) };
        state.result = result;
        await writer.save(state, status, step);
        return result;
      };
      while (true) {
        if (signal.aborted) return finish('FAILED', 'CANCELLED');
        while (state.pending.length) {
          const pending = state.pending[0]!;
          const tool = deps.tools.find(item => item.name === pending.name)!;
          const key = actionKey(runId, pending.seq, tool.name, pending.args);
          const binding: Approval = { tenantId: task.tenantId, runId, tool: tool.name, actionKey: key, argsHash: hash(pending.args) };
          let action = await session.action(key);
          if (action?.status === 'PENDING') {
            await writer.markAction(key, 'UNKNOWN');
            action = { ...action, status: 'UNKNOWN' };
          }
          let authorization;
          try { authorization = await authorizeCall(tool, binding, task, deps, pending.args, state.security); }
          catch { return finish('FAILED', 'TOOL_DENIED'); }
          if (authorization.decision === 'deny') return finish('FAILED', 'TOOL_DENIED');
          if (authorization.decision === 'needs_approval') return finish('NEEDS_APPROVAL', 'APPROVAL_REQUIRED', { approval: binding });
          if (signal.aborted) return finish('FAILED', 'CANCELLED');
          if (action?.status === 'UNKNOWN') {
            let lookup: 'done' | 'absent' | undefined;
            try { lookup = await tool.lookup?.(key); } catch { /* Ambiguous external state stays UNKNOWN. */ }
            if (lookup === 'done') {
              await writer.markAction(key, 'SUCCEEDED', { reconciled: true });
              action = { ...action, status: 'SUCCEEDED', resultJson: { reconciled: true } };
            } else if (lookup !== 'absent') return finish('NEEDS_APPROVAL', 'ACTION_UNKNOWN', { approval: binding });
            else action = undefined;
          }
          if (action?.status === 'FAILED') return finish('FAILED', 'TOOL_ERROR');
          let result: unknown = action?.resultJson;
          if (!action) {
            if (!available(state.used, state.limits, 'toolCalls')) return finish('BUDGET_EXCEEDED', 'BUDGET_EXCEEDED');
            state.used.toolCalls++;
            await writer.reserve(state, key, tool.name, binding.argsHash, { seq: pending.seq, kind: 'tool', payload: { id: pending.id, name: pending.name, args: pending.args }, status: 'PENDING' });
            try {
              signal.throwIfAborted();
              result = await withSpan(tool.traceKind ?? 'tool', { 'holdfast.run_id': runId }, async () => {
                const value = await tool.run(structuredClone(pending.args), { ...binding, signal, ...(authorization.policyAuthorization ? { policyAuthorization: authorization.policyAuthorization } : {}) }) ?? null;
                canonical(value);
                return storableText(value);
              });
            } catch {
              const ambiguous = requiresApproval(tool);
              await writer.markAction(key, ambiguous ? 'UNKNOWN' : 'FAILED');
              return finish(ambiguous ? 'NEEDS_APPROVAL' : 'FAILED', ambiguous ? 'ACTION_UNKNOWN' : 'TOOL_ERROR', ambiguous ? { approval: binding } : {});
            }
            await writer.markAction(key, 'SUCCEEDED', result);
          }
          if (deps.security && state.security) state.security = await observeSecurity(deps.security, state.security, { runId, tenantId: task.tenantId });
          state.messages.push({ role: 'tool', content: canonical(result), toolCallId: pending.id });
          state.pending.shift();
          await writer.save(state, 'RUNNING', { seq: pending.seq, kind: 'tool', payload: { id: pending.id, name: pending.name, args: pending.args, result }, status: 'SUCCEEDED' });
          if (signal.aborted) return finish('FAILED', 'CANCELLED');
        }
        flushQueuedInput(state);
        if (!available(state.used, state.limits, 'modelCalls')) return finish('BUDGET_EXCEEDED', 'BUDGET_EXCEEDED');
        const seq = state.nextSeq++;
        const toolSeq = state.nextSeq;
        const callId = `${runId}:${seq}`;
        state.used.modelCalls++;
        await writer.save(state, 'RUNNING', { seq, kind: 'model', payload: { callId }, status: 'PENDING' });
        const response: ChatChunk = { text: '', toolCalls: [], invalidToolCalls: [] };
        let hasContent = false;
        const request = buildModelRequest({
          task, profile: LEGACY_PROFILE, stableSystem: '', history: state.messages, plan: [], progress: '', evidenceIndex: '',
          externalTools: deps.tools, internalTools: [], sampling: DEFAULT_SAMPLING,
        });
        try {
          for await (const raw of deps.model.stream(request, { signal, run_id: runId, call_id: callId, actionKeysFor: calls => actionKeysForCalls(runId, toolSeq, deps.tools, calls) })) {
            const chunk = chunkSchema.parse(raw);
            if (chunk.text !== undefined || chunk.toolCalls?.length || chunk.invalidToolCalls?.length) hasContent = true;
            response.text += chunk.text ?? '';
            response.toolCalls!.push(...(chunk.toolCalls as ToolCall[] ?? []));
            response.invalidToolCalls!.push(...(chunk.invalidToolCalls ?? []));
            Object.assign(response, captureDelivery(raw));
          }
        } catch (error) {
          state.deliveries.push({ callId, ...captureDelivery(error) });
          return finish('FAILED', signal.aborted ? 'CANCELLED' : error instanceof z.ZodError ? 'INVALID_MODEL_RESPONSE' : 'MODEL_ERROR');
        }
        state.deliveries.push({ callId, ...(response.accounting ? { accounting: response.accounting } : {}), ...(response.observerStatus ? { observerStatus: response.observerStatus } : {}) });
        if (signal.aborted) return finish('FAILED', 'CANCELLED');
        if (!hasContent) return finish('FAILED', 'INVALID_MODEL_RESPONSE');
        const calls = response.toolCalls!;
        const invalid = response.invalidToolCalls!;
        if (new Set([...calls, ...invalid].map(call => call.id)).size !== calls.length + invalid.length) return finish('FAILED', 'INVALID_MODEL_RESPONSE');
        const parsed: ToolCall[] = [];
        let invalidCode: ErrorCode | undefined = invalid.some(call => call.error === 'unknown_tool') ? 'UNKNOWN_TOOL' : invalid.length ? 'INVALID_TOOL_ARGS' : undefined;
        for (const call of calls) {
          const known = deps.tools.find(tool => tool.name === call.name);
          if (!known) { invalidCode = 'UNKNOWN_TOOL'; continue; }
          try {
            const args: unknown = known.schema.parse(call.args);
            canonical(args); parsed.push({ ...call, args });
          } catch { invalidCode ??= 'INVALID_TOOL_ARGS'; }
        }
        if (invalidCode) {
          state.messages.push({ role: 'assistant', content: response.text ?? '', toolCalls: [...calls.map(call => ({ ...call, args: {} })), ...invalid.map(call => ({ id: call.id, name: call.name, args: {} }))] });
          for (const call of [...calls, ...invalid]) state.messages.push({ role: 'tool', content: JSON.stringify({ error: invalidCode }), toolCallId: call.id });
          state.corrections++;
          const failedStep = { seq, kind: 'model', payload: { callId, errorCode: invalidCode }, status: 'FAILED' };
          if (state.corrections > 2) return finish('FAILED', invalidCode, {}, failedStep);
          await writer.save(state, 'RUNNING', failedStep);
          continue;
        }
        state.corrections = 0;
        state.messages.push({ role: 'assistant', content: response.text ?? '', ...(parsed.length ? { toolCalls: parsed } : {}) });
        state.pending = parsed.map(call => ({ ...call, seq: state.nextSeq++ }));
        const completedStep = { seq, kind: 'model', payload: { callId, response }, status: 'SUCCEEDED' };
        if (!parsed.length) return finish('DONE', undefined, { output: response.text ?? '' }, completedStep);
        await writer.save(state, 'RUNNING', completedStep);
      }
    })) ?? failure('RUN_BUSY');
  } catch { return failure('STORE_ERROR'); }
}
