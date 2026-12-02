import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import type { ChatRequest, ModelClient } from 'models/types';
import { ApprovalAuthority } from '../../../packages/mcp-servers/common/src/approval.js';
import type { BridgeOptions } from '../../../packages/mcp-servers/common/src/bridge.js';
import type { Profile } from '../../../packages/runtime/src/profiles.js';
import type { PostgresStore } from '../../../packages/runtime/src/store.js';
import { defineTool, type Tool } from '../../../packages/runtime/src/tools.js';
import { writeStalenessProfiles } from '../../../workloads/common/saasStaleness.js';
import { createAgentApp } from '../src/routes/agent.js';
import { createSessionsApp } from '../src/routes/sessions.js';

// Shared by toolSearchPrompt.test.ts and the generator of golden/tool-search-prompt.json.
// The generator ran once on the tree before the on-demand prompt section existed, so the
// golden holds the requests that profiles without on-demand loading must keep byte for byte.

export const token = 'a'.repeat(32);
const tenantId = 'holdfast';
const profileDir = new URL('../../../harness/profiles/', import.meta.url);
export const profileNames = readdirSync(profileDir).filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length)).sort();
export const profiles = new Map(profileNames.map(name => [name, JSON.parse(readFileSync(new URL(`${name}.json`, profileDir), 'utf8')) as Profile]));

/** The SaaS-Long catalog as the MCP client pool publishes it: `<server>.<tool>` and the server's write flag. */
export const saasCatalog: readonly { name: string; description: string; sideEffect: boolean }[] = [
  { name: 'github.list_failing_checks', description: 'Lists failing check runs for a commit.', sideEffect: false },
  { name: 'github.create_issue', description: 'Opens an issue in a repository.', sideEffect: true },
  { name: 'github.wait_for_checks', description: 'Waits until check runs finish.', sideEffect: false },
  { name: 'github.rerun_checks', description: 'Re-runs failed check runs.', sideEffect: true },
  { name: 'google.search', description: 'Searches the mailbox.', sideEffect: false },
  { name: 'google.draft_reply', description: 'Creates a draft reply only.', sideEffect: true },
  { name: 'google.find_slots', description: 'Finds free calendar slots.', sideEffect: false },
  { name: 'google.get_event', description: 'Reads one calendar event.', sideEffect: false },
  { name: 'google.update_event', description: 'Updates one calendar event.', sideEffect: true },
  { name: 'salesforce.query', description: 'Runs a read-only SOQL query.', sideEffect: false },
  { name: 'salesforce.update_case_status', description: 'Sets the status of one case.', sideEffect: true },
  { name: 'slack.post_message', description: 'Posts a message to a channel.', sideEffect: true },
  { name: 'slack.search_messages', description: 'Searches channel messages.', sideEffect: false },
];

export function saasTools(ran: string[] = []): Tool[] {
  return saasCatalog.map(spec => defineTool({
    name: spec.name, description: spec.description, schema: z.object({ q: z.string() }).strict(), sideEffect: spec.sideEffect,
    async run(args) { ran.push(spec.name); return { ok: true, q: args.q }; },
  }));
}

/** A read tool that no shipped agent definition names. */
export const lookup = defineTool({
  name: 'lookup', description: 'Look up a record', schema: z.object({ q: z.string() }).strict(), sideEffect: false,
  async run() { return { ok: true }; },
});

export function wire(tools: readonly Tool[]): { name: string; description: string; parameters: Record<string, unknown> }[] {
  return tools.map(tool => ({ name: tool.definition.name, description: tool.definition.description, parameters: tool.definition.parameters }));
}

const authority = new ApprovalAuthority(Buffer.alloc(32, 7), 'http://127.0.0.1:9/mcp');
const bridge: BridgeOptions = {
  tenantId,
  service: 'github',
  spec: { name: 'ping', description: 'bridge ping', schema: z.object({ q: z.string() }).strict(), write: false },
  url: 'http://127.0.0.1:9/mcp',
  token: async () => 'bridge-token',
  authority,
  approvals: () => [],
};

export const STEP_INPUT = 'Find the failing check on the release branch.';
export const SESSION_INPUT = 'Find the failing check on the release branch and report it.';
export const CHILD_TASK = 'Report the failing check.';

function post(path: string, data: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(data),
  });
}

/** The first model request of a fresh step session for `profile` with these wire tools. */
export async function captureStep(store: PostgresStore, profile: string, tools: ReturnType<typeof wire>): Promise<ChatRequest> {
  const seen: ChatRequest[] = [];
  const model: ModelClient = { async *stream(req) { seen.push(structuredClone(req)); yield { text: 'done' }; } };
  const app = createAgentApp({ model, token, maxRequests: 2, store });
  const response = await app.fetch(post('/v1/agent/step', {
    model: 'local', profile, session_id: randomUUID(), messages: [{ role: 'user', content: STEP_INPUT }], tools, seed: 7, temperature: 0,
  }));
  if (response.status !== 200) throw new Error(`step ${profile}: ${response.status} ${await response.text()}`);
  if (seen.length !== 1) throw new Error(`step ${profile}: ${seen.length} model requests`);
  return seen[0]!;
}

export type SessionCapture = { runId: string; status: string; root: ChatRequest[]; child: ChatRequest[] };

/**
 * One synchronous session. The root answers at once, or with `spawn` first spawns that shipped
 * agent without a tools argument and then answers. A child answers at once.
 */
export async function captureSession(store: PostgresStore, profile: string, tools: Tool[], spawn?: 'researcher' | 'writer'): Promise<SessionCapture> {
  const root: ChatRequest[] = [];
  const child: ChatRequest[] = [];
  let rootId: string | undefined;
  const model: ModelClient = { async *stream(req, ctx) {
    rootId ??= ctx.run_id;
    if (ctx.run_id !== rootId) { child.push(structuredClone(req)); yield { text: 'child-done' }; return; }
    root.push(structuredClone(req));
    const answered = req.messages.some(message => message.role === 'tool');
    if (spawn && !answered) yield { toolCalls: [{ id: 'spawn-1', name: 'spawn_agent', args: { agent: spawn, task: CHILD_TASK, maxSteps: 2 } }] };
    else yield { text: 'done' };
  } };
  const app = createSessionsApp({ model, token, store, tenantId, tools, bridges: [bridge] });
  const response = await app.fetch(post('/v1/sessions', { agent: 'researcher', input: SESSION_INPUT, profile, background: false }));
  const body = await response.json() as { runId?: string; error?: string };
  if (response.status !== 200 || !body.runId) throw new Error(`session ${profile}: ${response.status} ${JSON.stringify(body)}`);
  const view = await app.fetch(new Request(`http://localhost/v1/sessions/${body.runId}`, { headers: { authorization: `Bearer ${token}` } }));
  const status = (await view.json() as { status: string }).status;
  return { runId: body.runId, status, root, child };
}

/** Requests whose bytes must not change: every profile without on-demand loading, and on-demand profiles with an empty catalog. */
export async function captureGolden(store: PostgresStore): Promise<{ step: Record<string, ChatRequest>; root: Record<string, ChatRequest>; child: Record<string, ChatRequest> }> {
  const step: Record<string, ChatRequest> = {};
  const root: Record<string, ChatRequest> = {};
  const child: Record<string, ChatRequest> = {};
  for (const name of profileNames) {
    const profile = profiles.get(name)!;
    if (profile.toolLoading === 'on_demand') {
      step[`${name}:no-tools`] = await captureStep(store, name, []);
      root[`${name}:no-tools`] = (await captureSession(store, name, [])).root[0]!;
    } else {
      // A writable write-staleness workload needs a fixture trial, so W* sessions get the read tools only.
      const tools = writeStalenessProfiles.includes(name) ? saasTools().filter(tool => !tool.sideEffect) : saasTools();
      step[name] = await captureStep(store, name, wire(tools));
      root[name] = (await captureSession(store, name, tools)).root[0]!;
    }
    if (profile.subagents && name !== 'C0') {
      const spawned = await captureSession(store, name, [lookup], 'researcher');
      if (spawned.child.length === 0) throw new Error(`session ${name}: the researcher made no model request`);
      child[`${name}:lookup`] = spawned.child[0]!;
    }
  }
  return { step, root, child };
}
