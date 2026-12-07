import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { z } from 'zod';
import type { Message, Usage } from 'models/types';
import { offloadToolResult, textTokenCount } from 'context/offload';
import { createHarness, buildStableSystem, harnessFingerprint, hookEvents, type HarnessExtension, type ProvenanceIndex, type SessionState } from 'runtime/kernel';
import { HOOK_EVENTS, runHooks, type Hook, type HookEvent } from 'runtime/hooks';
import { internalToolsFor } from 'runtime/internalTools';
import { DEFAULT_SAMPLING, profileIdentity, profileSchema, samplingSchema, type Profile, type Sampling } from 'runtime/profiles';
import { limits } from '../../runtime/src/budget.js';
import { insertRunEvents, type EventInput } from 'runtime/store';
import { defineTool, type Tool } from 'runtime/tools';
import type { Budget, RunResult, SecurityState } from 'runtime/types';
import { cancelFrame, toolFrame } from 'runtime/frames';
import { failpoint } from 'runtime/failpoints';
import type { AgentDefinition } from './definitions.js';
import { reserveStrategy, settleChild } from './budget.js';

export type SpawnArgs = { agent: string; task: string; evidence?: string[] | undefined; tools?: string[] | undefined; maxSteps?: number | undefined; mode?: 'isolated' | 'fork' | undefined };
export type SpawnResult = { status: 'succeeded' | 'failed' | 'budget_exhausted'; result: string; artifacts: string[]; usage: Usage };
export interface SpawnCall { args: unknown; frame: { runId: string; seq: number; toolCallId: string }; tenantId: string; signal: AbortSignal }
export class SpawnPending extends Error {
  readonly code: 'CHILD_NEEDS_APPROVAL' | 'CHILD_NOT_TERMINAL' | 'RUN_BUSY';
  constructor(code: 'CHILD_NEEDS_APPROVAL' | 'CHILD_NOT_TERMINAL' | 'RUN_BUSY') {
    super(code);
    this.name = 'SpawnPending';
    this.code = code;
  }
}
export interface SpawnDeps {
  store: import('runtime/store').PostgresStore;
  model: import('models/types').ModelClient;
  tools: readonly Tool[];
  definitions: readonly AgentDefinition[];
  profile: Profile;
  extensions: readonly HarnessExtension[];
  childGuard?: (o: { trustedText: string; capabilities: readonly string[] }) => HarnessExtension;
  rootTrustedText: string;
  artifacts: import('context/artifacts').ArtifactStore;
  loop: boolean;
  nestingLevel: number;
  sampling?: Sampling;
  hooks?: readonly Hook[];
  capabilities: readonly string[];
  tenantId: string;
  onSlot?: (e: { event: 'SLOT_WAITING' | 'SLOT_ACQUIRED'; parentRunId: string; childRunId: string; slot?: number }) => void;
}

// The descriptions are what the model reads to fill a call (they reach it through the tool's JSON schema).
// They change no validation: the interface is spec 3.1 verbatim.
const spawnArgsSchema = z.object({
  agent: z.string().min(1).describe("Name of one of the agent definitions listed in this tool's description."),
  task: z.string().min(1).describe('Complete instructions for the subagent: what to do, what to return, and every fact from this conversation that it needs.'),
  evidence: z.array(z.string()).optional().describe('Optional. Ids of evidence already recorded in this session, such as those listed in a summary or the notes; the subagent receives each with its resource and version. Leave it out unless you have such ids: a spawn that lists anything else, such as a tool name or a sentence, is refused with MISSING_EVIDENCE.'),
  tools: z.array(z.string()).optional().describe("Optional. A subset of the definition's tools to grant the subagent; by default it gets every tool of the definition that this session can use."),
  maxSteps: z.number().int().min(1).optional().describe("Optional. Lowers the subagent's limit on model calls and tool calls below the definition's own."),
  mode: z.enum(['isolated', 'fork']).optional().describe('Optional. isolated (the default): the subagent starts from the task alone. fork: it starts from a copy of this conversation followed by the task.'),
}).strict();

const TERMINAL = new Set(['DONE', 'FAILED', 'BUDGET_EXCEEDED']);
const ZERO: Usage = { input: 0, output: 0 };
const EMPTY_INDEX = (): ProvenanceIndex => ({ freeText: [], freeIds: [], structured: [], structuredIds: [] });

class SlotAborted extends Error {
  constructor() { super('SLOT_ABORTED'); this.name = 'SlotAborted'; }
}

type CheckpointJson = {
  task?: { model?: string; capabilities?: string[] };
  messages?: Message[];
  deliveries?: { accounting?: { usage?: { input?: number; output?: number } } }[];
  result?: RunResult;
  used?: Budget;
  session?: { plan?: string[]; progress?: string; activeTools?: string[]; provenanceIndex?: ProvenanceIndex };
  security?: SecurityState;
  subagent?: { spawnKey: string; parentRunId: string; agent: string; grant: Budget; depth: number; rootTrustedText: string };
};

type BuiltChild = { profile: Profile; tools: Tool[]; extensions: HarnessExtension[]; grant: Budget; resolved: string[]; sampling: Sampling };

function refused(code: string, detail?: string): SpawnResult {
  return { status: 'failed', result: detail ? `refused: ${code}. ${detail}` : `refused: ${code}`, artifacts: [], usage: { ...ZERO } };
}

function budgetExhausted(): SpawnResult {
  return { status: 'budget_exhausted', result: 'budget_exhausted: reservation refused', artifacts: [], usage: { ...ZERO } };
}

export function spawnKey(parentRunId: string, seq: number, toolCallId: string): string {
  return `${parentRunId}:${seq}:${toolCallId}`;
}

async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  await client.connect();
  try { return await work(client); }
  finally { await client.end().catch(() => {}); }
}

function pgError(error: unknown): { code?: string; constraint?: string } {
  return error !== null && typeof error === 'object' ? error as { code?: string; constraint?: string } : {};
}

function hooksValid(extensions: readonly HarnessExtension[], profile: Profile): boolean {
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

function hooksFor(extensions: readonly HarnessExtension[], profile: Profile, event: HookEvent): Hook[] {
  const byName = new Map<string, Hook>();
  for (const extension of extensions) for (const hook of extension.hooks ?? []) byName.set(hook.name, hook);
  return profile.hooks.flatMap(name => {
    const hook = byName.get(name);
    return hook && hook.events.includes(event) ? [hook] : [];
  });
}

function childProfileOf(parent: Profile, grant: Budget): Profile {
  const fields = profileSchema.parse(Object.fromEntries(Object.entries(parent).filter(([key]) => key !== 'sha256')));
  return { ...fields, budget: grant, systemPrompt: true };
}

function sessionTaint(profile: Profile): boolean {
  return profile.hooks.includes('taint') || profile.hooks.includes('all');
}

function probeState(): SessionState {
  return {
    checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 0, toolCalls: 0 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] },
    plan: [], progress: '', activeTools: [], provenanceIndex: EMPTY_INDEX(),
  };
}

function narrow(deps: SpawnDeps, definition: AgentDefinition, args: SpawnArgs): { resolved: string[]; tools: Tool[]; maxSteps: number } {
  const requested = args.tools ?? definition.tools;
  const resolved = deps.tools.map(tool => tool.name).filter(name => deps.capabilities.includes(name) && definition.tools.includes(name) && requested.includes(name));
  const maxSteps = Math.min(definition.maxSteps, args.maxSteps ?? definition.maxSteps);
  return { resolved, tools: deps.tools.filter(tool => resolved.includes(tool.name)), maxSteps };
}

function buildChild(deps: SpawnDeps, definition: AgentDefinition, tools: Tool[], resolved: string[], grant: Budget, depth: number, trusted: string): BuiltChild | undefined {
  try {
    const profile = childProfileOf(deps.profile, grant);
    const sampling = samplingSchema.parse(deps.sampling ?? DEFAULT_SAMPLING);
    const childDeps: SpawnDeps = { ...deps, tools, capabilities: resolved, nestingLevel: depth + 1, profile, rootTrustedText: trusted };
    const extensions: HarnessExtension[] = [...deps.extensions];
    if (deps.childGuard) extensions.push(deps.childGuard({ trustedText: trusted, capabilities: resolved }));
    extensions.push({ name: 'agent-definition', systemPromptSection: () => definition.systemPrompt });
    extensions.push(subagentExtension(childDeps));
    if (!hooksValid(extensions, profile)) return undefined;
    const internal = internalToolsFor(extensions, probeState());
    if (internal.some(tool => tools.some(external => external.name === tool.name))) return undefined;
    return { profile, tools, extensions, grant, resolved, sampling };
  } catch {
    return undefined;
  }
}

function forkMessages(messages: Message[], taskMessage: string): Message[] {
  const copy = structuredClone(messages);
  for (let index = copy.length - 1; index >= 0; index -= 1) {
    const message = copy[index];
    if (!message || message.role !== 'assistant') continue;
    if (message.toolCalls?.length) {
      const kept = message.toolCalls.filter(call => copy.some(item => item.role === 'tool' && item.toolCallId === call.id));
      if (kept.length) message.toolCalls = kept;
      else delete message.toolCalls;
    }
    if (message.content === '' && !message.toolCalls?.length) copy.splice(index, 1);
    break;
  }
  copy.push({ role: 'user', content: taskMessage });
  return copy;
}

async function ancestorDepth(connectionString: string, runId: string): Promise<number> {
  return withClient(connectionString, async client => {
    const found = await client.query<{ depth: number }>(
      `WITH RECURSIVE anc AS (
         SELECT parent_run_id, 1 AS depth FROM runs WHERE id = $1 AND parent_run_id IS NOT NULL
         UNION ALL
         SELECT r.parent_run_id, anc.depth + 1 FROM runs r
         JOIN anc ON r.id = anc.parent_run_id
         WHERE r.parent_run_id IS NOT NULL AND anc.depth < 8
       )
       SELECT COALESCE(MAX(depth), 0)::int AS depth FROM anc`,
      [runId],
    );
    return Number(found.rows[0]?.depth ?? 0);
  });
}

async function parentMode(connectionString: string, runId: string): Promise<string | undefined> {
  return withClient(connectionString, async client => {
    const found = await client.query<{ mode: string }>('SELECT mode FROM runs WHERE id = $1', [runId]);
    return found.rows[0]?.mode;
  });
}

type EvidenceOutcome = { text: string } | { refusal: string };

const ECHO_LIMIT = 10;
const ECHO_CHARS = 80;
const VALID_LIMIT = 20;

/** The id inside a model-written artifact reference such as `artifact <sha>` or `[artifact <sha> · …]`; labels only. */
function artifactCandidate(entry: string): string {
  let value = entry.trim();
  if (value.startsWith('[')) value = value.slice(1);
  if (/^artifact /i.test(value)) value = value.slice('artifact '.length);
  const cut = value.search(/ ·|\]|\s/);
  return (cut === -1 ? value : value.slice(0, cut)).trim();
}
function echo(entry: string): string {
  return JSON.stringify(entry.length > ECHO_CHARS ? `${entry.slice(0, ECHO_CHARS)}...` : entry);
}

/**
 * Accepts exactly as before: every supplied id is an evidence id of this run, listed once. Otherwise the refusal
 * explains which entries are not evidence ids (labelling artifact ids, which are never translated) and lists the
 * run's evidence ids, so the model can retry.
 */
async function evidenceText(connectionString: string, runId: string, ids: string[] | undefined, task: string): Promise<EvidenceOutcome> {
  if (!ids?.length) return { text: task };
  return withClient(connectionString, async client => {
    const found = await client.query<{ evidence_id: string; resource_uri: string; version: string }>(
      'SELECT evidence_id, resource_uri, version FROM evidence WHERE run_id = $1 AND evidence_id = ANY($2::text[])',
      [runId, ids],
    );
    const byId = new Map(found.rows.map(row => [row.evidence_id, row]));
    if (found.rows.length === ids.length && ids.every(id => byId.has(id))) {
      const lines = ids.map(id => {
        const row = byId.get(id)!;
        return `- ${id}: ${row.resource_uri} @ ${row.version}`;
      });
      return { text: `${task}\n${lines.join('\n')}` };
    }
    const missing = ids.filter(id => !byId.has(id));
    const candidates = missing.map(artifactCandidate);
    const linked = await client.query<{ sha256: string }>(
      'SELECT sha256 FROM run_artifacts WHERE run_id = $1 AND sha256 = ANY($2::text[])',
      [runId, candidates],
    );
    const artifacts = new Set(linked.rows.map(row => row.sha256));
    const valid = await client.query<{ evidence_id: string }>(
      'SELECT evidence_id FROM evidence WHERE run_id = $1 ORDER BY captured_seq, evidence_id LIMIT $2',
      [runId, VALID_LIMIT],
    );
    const total = Number((await client.query<{ n: string }>('SELECT count(*) AS n FROM evidence WHERE run_id = $1', [runId])).rows[0]?.n ?? 0);
    const sentences: string[] = [];
    if (missing.length === 0) {
      sentences.push('evidence lists the same id more than once.');
    } else {
      const shown = missing.slice(0, ECHO_LIMIT).map((entry, index) => {
        const candidate = candidates[index] ?? '';
        const sha = /^[0-9a-f]{64}$/.test(candidate);
        // Evidence ids are sha256 hex too, so a bare sha is only called an artifact when linked to this run or
        // written as an artifact reference (`artifact <sha>`, `[artifact <sha> · ...]`, e.g. inherited by a fork).
        const artifact = artifacts.has(candidate) || (sha && /^\[?artifact /i.test(entry.trim()));
        const label = artifact
          ? ' (an artifact id)'
          : sha ? ' (not an id of this session; it may be an artifact id or an evidence id of another session)' : '';
        return `${echo(entry)}${label}`;
      });
      const more = missing.length > ECHO_LIMIT ? `, and ${missing.length - ECHO_LIMIT} more` : '';
      sentences.push(`These evidence entries are not evidence ids of this session: ${shown.join(', ')}${more}.`);
      sentences.push('Artifacts are not evidence; a subagent cannot receive an artifact, so put the facts it needs in task.');
    }
    sentences.push(valid.rows.length === 0
      ? 'This session has no evidence ids yet.'
      : `Evidence ids of this session (${valid.rows.length} of ${total}, oldest first): ${valid.rows.map(row => row.evidence_id).join(', ')}.`);
    sentences.push('Retry with only these ids in evidence, or leave evidence out and put every fact the subagent needs in task.');
    return { refusal: sentences.join(' ') };
  });
}

async function readSettled(connectionString: string, parentRunId: string, key: string): Promise<SpawnResult | undefined> {
  return withClient(connectionString, async client => {
    const found = await client.query<{ payload_json: { result: SpawnResult } }>(
      `SELECT payload_json FROM run_events WHERE run_id = $1 AND type = 'subagent_settled' AND payload_json->>'spawnKey' = $2`,
      [parentRunId, key],
    );
    return found.rows[0]?.payload_json.result;
  });
}

async function readChild(connectionString: string, childId: string): Promise<{ status: string; checkpoint: CheckpointJson } | undefined> {
  return withClient(connectionString, async client => {
    const found = await client.query<{ status: string; budget_json: CheckpointJson }>('SELECT status, budget_json FROM runs WHERE id = $1', [childId]);
    const row = found.rows[0];
    return row ? { status: row.status, checkpoint: row.budget_json } : undefined;
  });
}

function usageOf(deliveries: CheckpointJson['deliveries']): Usage {
  let input = 0;
  let output = 0;
  for (const delivery of deliveries ?? []) {
    input += Number(delivery.accounting?.usage?.input ?? 0);
    output += Number(delivery.accounting?.usage?.output ?? 0);
  }
  return { input, output };
}

async function presentResult(deps: SpawnDeps, call: SpawnCall, text: string, usage: Usage): Promise<{ result: SpawnResult; stop: EventInput[] }> {
  let body = text;
  let artifacts: string[] = [];
  if (textTokenCount(body) > 2000) {
    const offloaded = await offloadToolResult(body, { thresholdTokens: 2000, headTokens: 300, tailTokens: 100 }, deps.artifacts, { tenantId: call.tenantId, runId: call.frame.runId });
    body = offloaded.contextText;
    if (offloaded.ref) artifacts = [offloaded.ref.sha256];
  }
  const result: SpawnResult = { status: text.startsWith('child budget') ? 'budget_exhausted' : text.startsWith('child failed') ? 'failed' : 'succeeded', result: body, artifacts, usage };
  if (text === 'child budget exhausted') result.status = 'budget_exhausted';
  const state: SessionState = { checkpoint: { version: 1, fingerprint: '', limits: { modelCalls: 0, toolCalls: 0 }, used: { modelCalls: 0, toolCalls: 0 }, messages: [], nextSeq: 0, corrections: 0, pending: [], deliveries: [] }, plan: [], progress: '', activeTools: [], provenanceIndex: EMPTY_INDEX() };
  const outcome = await runHooks((deps.hooks ?? []).filter(hook => hook.events.includes('SubagentStop')), { runId: call.frame.runId, tenantId: call.tenantId, seq: call.frame.seq, event: 'SubagentStop', state }, { result });
  return { result, stop: hookEvents('SubagentStop', call.frame.seq, outcome) };
}

function textFor(status: string, output: string | undefined, errorCode: string | undefined): { status: SpawnResult['status']; text: string } {
  if (status === 'DONE') return { status: 'succeeded', text: output ?? '' };
  if (status === 'BUDGET_EXCEEDED') return { status: 'budget_exhausted', text: 'child budget exhausted' };
  return { status: 'failed', text: `child failed: ${errorCode ?? 'FAILED'}` };
}

async function outcomeFor(deps: SpawnDeps, call: SpawnCall, status: string, checkpoint: CheckpointJson, forced: boolean): Promise<{ result: SpawnResult; stop: EventInput[] }> {
  const usage = usageOf(checkpoint.deliveries);
  const mapped = forced ? { status: 'failed' as const, text: 'child failed: CANCELLED' } : textFor(status, checkpoint.result?.output, checkpoint.result?.errorCode);
  const presented = await presentResult(deps, call, mapped.text, usage);
  presented.result.status = mapped.status;
  return presented;
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new SlotAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new SlotAborted()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function withSlot(connectionString: string, parentRunId: string, childRunId: string, signal: AbortSignal, onSlot: SpawnDeps['onSlot'], work: () => Promise<void>): Promise<void> {
  const client = new Client({ connectionString });
  await client.connect();
  let announced = false;
  try {
    let slot = -1;
    for (;;) {
      if (signal.aborted) throw new SlotAborted();
      for (let index = 0; index < 3; index += 1) {
        const locked = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [`holdfast-subagent:${parentRunId}:${index}`]);
        if (locked.rows[0]?.locked) { slot = index; break; }
      }
      if (slot >= 0) break;
      if (!announced) {
        announced = true;
        onSlot?.({ event: 'SLOT_WAITING', parentRunId, childRunId });
      }
      await sleep(75, signal);
    }
    let failure: unknown;
    let failed = false;
    const pending = work().then(() => undefined, (error: unknown) => { failed = true; failure = error; });
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const status = await client.query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [childRunId]);
      const current = status.rows[0]?.status;
      if (current === 'RUNNING' || current === 'DONE' || current === 'FAILED' || current === 'BUDGET_EXCEEDED' || current === 'NEEDS_APPROVAL') break;
      await sleep(25, signal).catch(error => { if (!(error instanceof SlotAborted)) throw error; });
    }
    onSlot?.({ event: 'SLOT_ACQUIRED', parentRunId, childRunId, slot });
    await pending;
    if (failed) throw failure;
  } finally {
    await client.end().catch(() => {});
  }
}

async function lockTree(client: Client, childId: string): Promise<void> {
  const rows = await client.query<{ id: string }>(
    `WITH RECURSIVE tree AS (
       SELECT id, status FROM runs WHERE id = $1
       UNION ALL
       SELECT r.id, r.status FROM runs r JOIN tree ON r.parent_run_id = tree.id
     )
     SELECT id FROM tree WHERE status NOT IN ('DONE', 'FAILED', 'BUDGET_EXCEEDED')`,
    [childId],
  );
  for (const row of rows.rows) {
    const locked = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [row.id]);
    if (!locked.rows[0]?.locked) throw new SpawnPending('RUN_BUSY');
  }
}

async function runHeld(deps: SpawnDeps, call: SpawnCall, childId: string, key: string, built: BuiltChild): Promise<SpawnResult> {
  const childCfg = {
    profile: built.profile, store: deps.store, model: deps.model, tools: [...built.tools], extensions: [...built.extensions], sampling: built.sampling,
  };
  try {
    await cancelFrame.run(call.signal, () => createHarness(childCfg).resume(childId));
  } catch { /* the database status decides */ }
  const row = await readChild(deps.store.connectionString, childId);
  const status = row?.status ?? '';
  if (!row || !TERMINAL.has(status)) {
    throw new SpawnPending(status === 'NEEDS_APPROVAL' ? 'CHILD_NEEDS_APPROVAL' : 'CHILD_NOT_TERMINAL');
  }
  const prepared = await outcomeFor(deps, call, status, row.checkpoint, false);
  const settled = await withClient(deps.store.connectionString, client => settleChild(client, {
    parentRunId: call.frame.runId, childRunId: childId, spawnKey: key, grant: built.grant, force: false, result: prepared.result, stop: prepared.stop,
  }));
  if (settled === 'needs_approval') throw new SpawnPending('CHILD_NEEDS_APPROVAL');
  if (settled === 'not_terminal') throw new SpawnPending('CHILD_NOT_TERMINAL');
  return settled;
}

async function executeChild(deps: SpawnDeps, call: SpawnCall, childId: string, key: string, built: BuiltChild): Promise<SpawnResult> {
  try {
    let value: SpawnResult = refused('CANCELLED');
    await withSlot(deps.store.connectionString, call.frame.runId, childId, call.signal, deps.onSlot, async () => {
      value = await runHeld(deps, call, childId, key, built);
    });
    return value;
  } catch (error) {
    if (!(error instanceof SlotAborted)) throw error;
    return forcedSettle(deps, call, childId, key, built.grant);
  }
}

async function forcedSettle(deps: SpawnDeps, call: SpawnCall, childId: string, key: string, grant: Budget): Promise<SpawnResult> {
  const client = new Client({ connectionString: deps.store.connectionString });
  await client.connect();
  try {
    const found = await client.query<{ status: string; budget_json: CheckpointJson }>('SELECT status, budget_json FROM runs WHERE id = $1', [childId]);
    const row = found.rows[0];
    if (!row) throw new SpawnPending('CHILD_NOT_TERMINAL');
    const terminal = TERMINAL.has(row.status);
    if (!terminal) await lockTree(client, childId);
    const prepared = await outcomeFor(deps, call, row.status, row.budget_json, !terminal);
    const settled = await settleChild(client, {
      parentRunId: call.frame.runId, childRunId: childId, spawnKey: key, grant, force: !terminal, result: prepared.result, stop: prepared.stop,
    });
    if (settled === 'needs_approval' || settled === 'not_terminal') throw new SpawnPending(settled === 'needs_approval' ? 'CHILD_NEEDS_APPROVAL' : 'CHILD_NOT_TERMINAL');
    return settled;
  } finally {
    await client.end().catch(() => {});
  }
}

async function settleTerminal(deps: SpawnDeps, call: SpawnCall, childId: string, key: string, grant: Budget, status: string, checkpoint: CheckpointJson): Promise<SpawnResult> {
  const prepared = await outcomeFor(deps, call, status, checkpoint, false);
  const settled = await withClient(deps.store.connectionString, client => settleChild(client, {
    parentRunId: call.frame.runId, childRunId: childId, spawnKey: key, grant, force: false, result: prepared.result, stop: prepared.stop,
  }));
  if (settled === 'needs_approval') throw new SpawnPending('CHILD_NEEDS_APPROVAL');
  if (settled === 'not_terminal') throw new SpawnPending('CHILD_NOT_TERMINAL');
  return settled;
}

async function trustedOnReattach(connectionString: string, parentRunId: string, key: string, checkpoint: CheckpointJson): Promise<string> {
  const stored = checkpoint.subagent?.rootTrustedText;
  if (typeof stored === 'string') return stored;
  const row = await withClient(connectionString, async client => (await client.query<{ payload_json: { rootTrustedText?: unknown } }>(
    `SELECT payload_json FROM run_events WHERE run_id = $1 AND type = 'subagent_start' AND payload_json->>'spawnKey' = $2 ORDER BY seq LIMIT 1`,
    [parentRunId, key],
  )).rows[0]);
  const fromStart = row?.payload_json.rootTrustedText;
  if (typeof fromStart === 'string') return fromStart;
  throw new SpawnPending('CHILD_NOT_TERMINAL');
}

async function reattach(deps: SpawnDeps, call: SpawnCall, key: string, childId: string): Promise<SpawnResult> {
  const settled = await readSettled(deps.store.connectionString, call.frame.runId, key);
  if (settled) return settled;
  const row = await readChild(deps.store.connectionString, childId);
  if (!row) throw new SpawnPending('CHILD_NOT_TERMINAL');
  const grant = row.checkpoint.subagent?.grant ?? { modelCalls: 0, toolCalls: 0 };
  if (TERMINAL.has(row.status)) return settleTerminal(deps, call, childId, key, grant, row.status, row.checkpoint);
  const trusted = await trustedOnReattach(deps.store.connectionString, call.frame.runId, key, row.checkpoint);
  const definition = deps.definitions.find(item => item.name === (row.checkpoint.subagent?.agent ?? ''));
  const names = row.checkpoint.task?.capabilities ?? [];
  const built = definition ? buildChild(deps, definition, deps.tools.filter(tool => names.includes(tool.name)), [...names], grant, row.checkpoint.subagent?.depth ?? 0, trusted) : undefined;
  if (!built) throw new SpawnPending('CHILD_NOT_TERMINAL');
  return executeChild(deps, call, childId, key, built);
}

async function reserveNew(deps: SpawnDeps, call: SpawnCall, args: SpawnArgs, key: string, definition: AgentDefinition, taskMessage: string, depth: number, built: BuiltChild, startTrail: EventInput[], childTrail: EventInput[]): Promise<SpawnResult | 'exists' | 'exhausted'> {
  const client = new Client({ connectionString: deps.store.connectionString });
  await client.connect();
  let childId = '';
  try {
    await client.query('BEGIN');
    await reserveStrategy.lock(client, call.frame.runId);
    const race = await client.query<{ id: string }>('SELECT id FROM runs WHERE spawn_key = $1', [key]);
    if (race.rows[0]) {
      await client.query('ROLLBACK');
      childId = race.rows[0].id;
      return 'exists';
    }
    const reserved = await reserveStrategy.reserve(client, call.frame.runId, built.grant);
    if (!reserved) {
      await client.query('ROLLBACK');
      return 'exhausted';
    }
    const parent = await client.query<{ tenant_id: string; budget_json: CheckpointJson }>('SELECT tenant_id, budget_json FROM runs WHERE id = $1', [call.frame.runId]);
    const parentRow = parent.rows[0];
    const model = definition.model === 'inherit' ? parentRow?.budget_json.task?.model : definition.model;
    if (!parentRow || typeof model !== 'string' || model.length === 0) throw new Error('INVALID_CONFIG');
    const task = { tenantId: call.tenantId, input: taskMessage, model, capabilities: built.resolved };
    const cap = limits(built.grant);
    const identity = profileIdentity(built.profile);
    const provenance = structuredClone(parentRow.budget_json.session?.provenanceIndex ?? EMPTY_INDEX());
    const messages = args.mode === 'fork' ? forkMessages(parentRow.budget_json.messages ?? [], taskMessage) : [{ role: 'user' as const, content: taskMessage }];
    const fingerprint = harnessFingerprint(task, built.profile, built.tools, built.sampling, identity, cap);
    childId = randomUUID();
    const checkpoint: CheckpointJson & Record<string, unknown> = {
      version: 1, fingerprint, limits: cap, used: { modelCalls: 0, toolCalls: 0 }, messages, nextSeq: 0, corrections: 0, pending: [], deliveries: [],
      task, stableSystem: '', session: { plan: [], progress: '', activeTools: [], provenanceIndex: provenance },
      subagent: { spawnKey: key, parentRunId: call.frame.runId, agent: definition.name, grant: built.grant, depth, rootTrustedText: deps.rootTrustedText },
    };
    if (parentRow.budget_json.security) checkpoint.security = structuredClone(parentRow.budget_json.security);
    // Prompt sections see the child's task: an on-demand catalog follows its narrowed capabilities.
    const view: SessionState = { checkpoint: { version: 1, fingerprint, limits: cap, used: { modelCalls: 0, toolCalls: 0 }, messages, nextSeq: 0, corrections: 0, pending: [], deliveries: [], task } as SessionState['checkpoint'], plan: [], progress: '', activeTools: [], provenanceIndex: provenance };
    checkpoint.stableSystem = buildStableSystem(built.extensions, view);
    await client.query(
      `INSERT INTO runs (id, tenant_id, status, budget_json, parent_run_id, spawn_key, agent, mode, profile, profile_sha256)
       VALUES ($1, $2, 'RESERVED', $3::jsonb, $4, $5, $6, 'loop', $7, $8)`,
      [childId, parentRow.tenant_id, JSON.stringify(checkpoint), call.frame.runId, key, definition.name, built.profile.name, identity.profileSha256],
    );
    if (args.mode === 'fork') {
      // A fork starts from the parent's messages, whose offloaded results point at the parent's artifacts. Link them
      // to the child in this transaction, so a crash leaves both the child and its links or neither. Same tenant only.
      await client.query(
        `INSERT INTO run_artifacts (run_id, sha256, tenant_id)
         SELECT $1, sha256, tenant_id FROM run_artifacts WHERE run_id = $2 AND tenant_id = $3
         ON CONFLICT (run_id, sha256) DO NOTHING`,
        [childId, call.frame.runId, parentRow.tenant_id],
      );
    }
    await client.query(
      `INSERT INTO run_budgets (run_id, limit_json, used_json, reserved_json) VALUES ($1, $2::jsonb, '{"modelCalls":0,"toolCalls":0}'::jsonb, '{"modelCalls":0,"toolCalls":0}'::jsonb)`,
      [childId, JSON.stringify(cap)],
    );
    const tagged = childTrail.map(event => ({ type: event.type, payload: { ...(event.payload as Record<string, unknown>), child: true } }));
    await insertRunEvents(client, childId, [{ type: 'session_start', payload: { profile: built.profile.name, profileSha256: identity.profileSha256, seq: 0 } }, ...tagged]);
    const parentIdentity = profileIdentity(deps.profile);
    await insertRunEvents(client, call.frame.runId, [
      { type: 'subagent_start', payload: { spawnKey: key, childRunId: childId, agent: definition.name, grant: built.grant, mode: args.mode ?? 'isolated', capabilities: built.resolved, parentProfileSha256: parentIdentity.profileSha256, rootTrustedText: deps.rootTrustedText } },
      ...startTrail,
    ]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    const info = pgError(error);
    if (info.code === '23505' && info.constraint === 'runs_spawn_key_key') return 'exists';
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
  failpoint('after_reserve');
  return executeChild(deps, call, childId, key, built);
}

async function denyStart(connectionString: string, parentRunId: string, events: EventInput[]): Promise<void> {
  await withClient(connectionString, async client => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT run_id FROM run_budgets WHERE run_id = $1 FOR UPDATE', [parentRunId]);
      await insertRunEvents(client, parentRunId, events);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
  });
}

export async function spawnAgent(deps: SpawnDeps, call: SpawnCall): Promise<SpawnResult> {
  failpoint('after_intent');
  const parsed = spawnArgsSchema.safeParse(call.args);
  if (!parsed.success) return refused('INVALID_ARGS');
  const args = parsed.data;
  const key = spawnKey(call.frame.runId, call.frame.seq, call.frame.toolCallId);
  const url = deps.store.connectionString;
  const existing = await withClient(url, async client => (await client.query<{ id: string }>('SELECT id FROM runs WHERE spawn_key = $1', [key])).rows[0]);
  if (existing) return reattach(deps, call, key, existing.id);
  if (call.signal.aborted) return refused('CANCELLED');
  const definition = deps.definitions.find(item => item.name === args.agent);
  if (!definition) return refused('UNKNOWN_AGENT');
  const checked = await evidenceText(url, call.frame.runId, args.evidence, args.task);
  if ('refusal' in checked) return refused('MISSING_EVIDENCE', checked.refusal);
  const taskMessage = checked.text;
  if ((await parentMode(url, call.frame.runId)) !== 'loop') return refused('STEP_MODE');
  const depth = Math.max(await ancestorDepth(url, call.frame.runId), deps.nestingLevel);
  if (depth >= 2) return refused('NESTING_LIMIT');
  if (sessionTaint(deps.profile)) return refused('SESSION_TAINT_MODE');
  const narrowed = narrow(deps, definition, args);
  const grant = { modelCalls: narrowed.maxSteps, toolCalls: narrowed.maxSteps };
  const built = buildChild(deps, definition, narrowed.tools, narrowed.resolved, grant, depth, deps.rootTrustedText);
  if (!built) return refused('INVALID_CONFIG');
  const startHooks = (deps.hooks ?? []).filter(hook => hook.events.includes('SubagentStart'));
  const startState: SessionState = probeState();
  const started = await runHooks(startHooks, { runId: call.frame.runId, tenantId: call.tenantId, seq: call.frame.seq, event: 'SubagentStart', state: startState }, { agent: definition.name, task: taskMessage });
  if (started.decision.kind !== 'allow') {
    await denyStart(url, call.frame.runId, hookEvents('SubagentStart', call.frame.seq, started));
    return refused('SUBAGENT_START_DENIED');
  }
  const childHooks = hooksFor(built.extensions, built.profile, 'SessionStart');
  const childStarted = await runHooks(childHooks, { runId: call.frame.runId, tenantId: call.tenantId, seq: 0, event: 'SessionStart', state: startState }, { task: taskMessage });
  const childTrail = hookEvents('SessionStart', 0, childStarted);
  if (childStarted.decision.kind !== 'allow') {
    const tagged = childTrail.map(event => ({ type: event.type, payload: { ...(event.payload as Record<string, unknown>), child: true } }));
    await denyStart(url, call.frame.runId, [...hookEvents('SubagentStart', call.frame.seq, started), ...tagged]);
    return refused('SUBAGENT_START_DENIED');
  }
  const created = await reserveNew(deps, call, args, key, definition, taskMessage, depth, built, hookEvents('SubagentStart', call.frame.seq, started), childTrail);
  if (created === 'exhausted') return budgetExhausted();
  if (created === 'exists') {
    const row = await withClient(url, async client => (await client.query<{ id: string }>('SELECT id FROM runs WHERE spawn_key = $1', [key])).rows[0]);
    if (!row) return budgetExhausted();
    return reattach(deps, call, key, row.id);
  }
  return created;
}

export function subagentExtension(deps: SpawnDeps): HarnessExtension {
  return {
    name: 'subagents',
    internalTools() {
      if (!deps.loop || deps.profile.subagents === false || deps.nestingLevel >= 2) return [];
      if (sessionTaint(deps.profile)) return [];
      const lines = [...deps.definitions].sort((left, right) => left.name.localeCompare(right.name)).map(definition => `${definition.name} — ${definition.description}`);
      return [defineTool({
        name: 'spawn_agent',
        description: lines.join('\n'),
        schema: spawnArgsSchema,
        sideEffect: true,
        async lookup() { return 'absent'; },
        async run(args, ctx) {
          const frame = toolFrame.getStore();
          if (!frame || frame.runId !== ctx.runId) return refused('NO_FRAME');
          return spawnAgent(deps, { args, frame, tenantId: ctx.tenantId, signal: ctx.signal });
        },
      })];
    },
  };
}
