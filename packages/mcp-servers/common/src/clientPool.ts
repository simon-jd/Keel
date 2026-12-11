import { Client, StreamableHTTPClientTransport, fromJsonSchema, type ClientOptions, type Transport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import { z } from 'zod';
import { hash } from 'runtime/actions';
import { currentToolCall, evidenceFailpoint, notifyEvidence, PRECONDITION_WRITE_TOOLS, takePrecondition, writeTargetFor } from 'runtime/evidenceChannel';
import type { Approval } from 'runtime/types';
import { storableText } from 'runtime/storableText';
import type { Tool, ToolContext } from 'runtime/tools';
import { readEvidenceMeta } from './evidenceMeta.js';
import type { ApprovalAuthority, Guard } from './approval.js';
import { boundedBody, trustedUrl } from './http.js';
import { negotiatedVersion, negotiationOptions } from './negotiate.js';

export interface ServerConfig {
  name: string;
  transport:
    | { kind: 'http'; url: string; bearer: () => Promise<string> }
    | { kind: 'stdio'; command: string; args: string[]; env: Record<string, string> };
  /** Present for loop-mode writes. The authority is bound to this server's resource URL. */
  approval?: { tenantId: string; authority: ApprovalAuthority; approvals: () => readonly Approval[]; guard?: Guard };
}

type ListedTool = Awaited<ReturnType<Client['listTools']>>['tools'][number];

/**
 * The codes a Holdfast MCP server sends for a failed tool call (server.ts safeCodes) plus its fallback TOOL_ERROR.
 * Only a read-only call passes one of these through; any other text, and every side-effecting call, stays
 * MCP_CALL_FAILED. Kept equal to server.ts by a test.
 */
export const PASS_THROUGH_CODES: ReadonlySet<string> = new Set([
  'APPROVAL_REQUIRED', 'TOOL_DENIED', 'SCOPE_MISSING', 'IDENTITY_MISMATCH',
  'REPOSITORY_DENIED', 'ACTION_UNKNOWN', 'BINDING_MISMATCH', 'PROVIDER_UNAVAILABLE',
  'PROVIDER_REJECTED', 'STORE_ERROR', 'TASK_NOT_FOUND', 'TASK_INPUT_LATE', 'PRECONDITION_FAILED', 'QUERY_DENIED',
  'TOOL_ERROR',
]);
/** Same key as runtime/kernel's RETURNS_READ_FAILURE (Symbol.for is process-global); no runtime import of the kernel. */
const RETURNS_READ_FAILURE = Symbol.for('holdfast.tool.returnsReadFailure');

type Inflight = {
  generation: number;
  client: Client;
  transport: Transport;
};

type Slot = {
  config: ServerConfig;
  client: Client | null;
  pending: Inflight | null;
  protocolVersion: string;
  dead: boolean;
  generation: number;
  opening: Promise<void> | null;
};

const CALL_TIMEOUT_MS = 12_000;
const NAME = /^[A-Za-z][\w.-]{0,63}$/;

/**
 * One long-lived MCP session per server for harness loop mode.
 * tools() returns runtime tools the loop executes. C0 keeps createRuntimeTool in bridge.ts, which opens a client per call.
 */
export class McpClientPool {
  private readonly slots = new Map<string, Slot>();
  private shuttingDown = false;

  async connect(config: ServerConfig): Promise<{ protocolVersion: string }> {
    if (this.shuttingDown) throw new Error('POOL_CLOSED');
    checkConfig(config);
    let slot = this.slots.get(config.name);
    if (slot) {
      await this.dropClient(slot);
      slot.config = config;
    } else {
      slot = { config, client: null, pending: null, protocolVersion: '', dead: true, generation: 0, opening: null };
      this.slots.set(config.name, slot);
    }
    try {
      await this.ensure(slot);
    } catch (error) {
      this.slots.delete(config.name);
      await this.dropClient(slot);
      throw fail(error, 'MCP_CONNECT_FAILED');
    }
    return { protocolVersion: slot.protocolVersion };
  }

  async tools(): Promise<Tool[]> {
    if (this.shuttingDown) throw new Error('POOL_CLOSED');
    const tools: Tool[] = [];
    for (const slot of this.slots.values()) {
      const listed = await this.withClient(slot, client => client.listTools(undefined, requestOptions()), true);
      for (const tool of listed.tools) tools.push(this.runtimeTool(slot, tool));
    }
    return tools;
  }

  async close(): Promise<void> {
    this.shuttingDown = true;
    const slots = [...this.slots.values()];
    this.slots.clear();
    const openings = slots.map(slot => slot.opening);
    await Promise.all(slots.map(slot => this.dropClient(slot)));
    await Promise.all(openings.map(opening => opening?.catch(() => undefined)));
  }

  private runtimeTool(slot: Slot, listed: ListedTool): Tool {
    if (!NAME.test(listed.name)) throw new Error('INVALID_TOOL');
    const name = `${slot.config.name}.${listed.name}`;
    if (!/^[A-Za-z][\w.-]{0,127}$/.test(name)) throw new Error('INVALID_TOOL');
    const sideEffect = listed.annotations?.readOnlyHint !== true;
    const marked = (listed as { _meta?: Record<string, unknown> })._meta?.['holdfast/precondition'] === true;
    if (marked !== (PRECONDITION_WRITE_TOOLS as readonly string[]).includes(name)) throw new Error('INVALID_TOOL');
    const description = listed.description ?? '';
    const parameters = parametersOf(listed.inputSchema);
    const schema = zodFromJsonSchema(parameters);
    const approval = slot.config.approval;
    const task = listed._meta?.['holdfast/task'] === true;
    const lookup = task
      ? async () => 'absent' as const
      : approval && slot.config.transport.kind === 'http' ? (actionKey: string) => this.lookup(slot, name, actionKey) : undefined;
    const tool: Tool = {
      name,
      schema,
      sideEffect,
      definition: { name, description, parameters },
      run: (args, ctx) => task
        ? this.runTask(slot, name, schema, args, ctx, sideEffect)
        : this.call(slot, listed.name, name, schema, args, ctx, sideEffect),
      ...(lookup ? { lookup } : {}),
    };
    // Enumerable, so the hosts' `{ ...tool, run }` wrappers keep it; the kernel returns a failed call of a marked
    // tool to the model instead of ending the run.
    return sideEffect ? tool : Object.assign(tool, { [RETURNS_READ_FAILURE]: true as const });
  }

  /** Listed-tool facts for callToolAsTask. Task tools are recognized from holdfast/task, not from a prior tools() call. */
  async describe(serverName: string, mcpName: string): Promise<{ sideEffect: boolean; approval?: NonNullable<ServerConfig['approval']> }> {
    const slot = this.slot(serverName);
    const listed = await this.withClient(slot, (client) => client.listTools(undefined, requestOptions()), true);
    const tool = listed.tools.find((item) => item.name === mcpName);
    if (!tool) throw new Error('MCP_CALL_FAILED');
    return {
      sideEffect: tool.annotations?.readOnlyHint !== true,
      ...(slot.config.approval ? { approval: slot.config.approval } : {}),
    };
  }

  async invoke(
    serverName: string, mcpName: string, args: Record<string, unknown>, meta: Record<string, unknown> | undefined, signal: AbortSignal, retry: boolean,
  ): Promise<{ text: string; structured: unknown }> {
    const slot = this.slot(serverName);
    const result = await this.withClient(slot, (client) => client.callTool({
      name: mcpName,
      arguments: args,
      ...(meta ? { _meta: meta } : {}),
    }, { ...requestOptions(), signal }), retry);
    const content = result.content[0];
    const text = content && content.type === 'text' ? content.text : '';
    if (result.isError) throw new Error(text || 'MCP_CALL_FAILED');
    if (!content || content.type !== 'text') throw new Error('MCP_CALL_FAILED');
    return { text, structured: result.structuredContent };
  }

  async rpc<T>(serverName: string, method: string, params: Record<string, unknown>, schema: z.ZodType<T>, signal: AbortSignal): Promise<T> {
    const slot = this.slot(serverName);
    const parsed = await this.withClient(
      slot,
      (client) => client.request({ method, params }, withResultMeta(schema), { ...requestOptions(), signal }),
      true,
    );
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && '_meta' in parsed) {
      const copy = { ...(parsed as Record<string, unknown>) };
      delete copy['_meta'];
      return copy as T;
    }
    return parsed;
  }

  private slot(serverName: string): Slot {
    const slot = this.slots.get(serverName);
    if (!slot) throw new Error('MCP_CALL_FAILED');
    return slot;
  }

  private async runTask(slot: Slot, toolName: string, schema: z.ZodType, args: unknown, ctx: ToolContext, sideEffect: boolean): Promise<unknown> {
    if (this.shuttingDown) throw new Error('POOL_CLOSED');
    const approval = slot.config.approval;
    if (approval && sideEffect) {
      const parsed = schema.parse(args);
      if (ctx.tenantId !== approval.tenantId || ctx.tool !== toolName || ctx.argsHash !== hash(parsed)) throw new Error('BINDING_MISMATCH');
      ctx.signal.throwIfAborted();
    } else {
      ctx.signal.throwIfAborted();
    }
    const { runToolAsTask } = await import('./tasks/client.js');
    return runToolAsTask(this, ctx, ctx.runId, ctx.actionKey, toolName, args, ctx.signal);
  }

  private async call(slot: Slot, mcpName: string, toolName: string, schema: z.ZodType, args: unknown, ctx: ToolContext, sideEffect: boolean): Promise<unknown> {
    if (this.shuttingDown) throw new Error('POOL_CLOSED');
    const scope = currentToolCall();
    const preconditionTool = (PRECONDITION_WRITE_TOOLS as readonly string[]).includes(toolName);
    let arm: { resourceUri: string; version: string } | undefined;
    if (scope && preconditionTool) {
      arm = takePrecondition(scope);
      const target = writeTargetFor(toolName, args);
      if (arm && arm.resourceUri !== target) throw new Error('PRECONDITION_FAILED');
      if (!arm && scope.enabledHooks.includes('evidence-precondition')) throw new Error('PRECONDITION_FAILED');
    }
    const approval = slot.config.approval;
    let arguments_: Record<string, unknown>;
    let proof: string | undefined;
    if (approval && sideEffect) {
      const parsed = schema.parse(args);
      if (ctx.tenantId !== approval.tenantId || ctx.tool !== toolName || ctx.argsHash !== hash(parsed)) throw new Error('BINDING_MISMATCH');
      ctx.signal.throwIfAborted();
      const binding: Approval = { tenantId: ctx.tenantId, runId: ctx.runId, tool: ctx.tool, actionKey: ctx.actionKey, argsHash: ctx.argsHash };
      proof = await approval.authority.issue(binding, parsed, approval.approvals(), approval.guard, ctx.policyAuthorization);
      arguments_ = argumentsOf(parsed);
    } else {
      ctx.signal.throwIfAborted();
      arguments_ = argumentsOf(args);
    }
    if (scope && sideEffect) evidenceFailpoint('evidence_before_call');
    const meta: Record<string, unknown> = {};
    if (proof) meta['holdfast/approval'] = proof;
    if (arm) meta['holdfast/precondition'] = arm;
    // A side-effect call is not retried. Resending it could repeat a write the journal already reserved.
    const result = await this.withClient(slot, client => client.callTool(
      { name: mcpName, arguments: arguments_, ...(Object.keys(meta).length ? { _meta: meta } : {}) },
      { ...requestOptions(), signal: ctx.signal },
    ), !sideEffect);
    if (result.isError) {
      const content = result.content[0];
      const text = content && content.type === 'text' ? content.text : '';
      if (text === 'PRECONDITION_FAILED' && preconditionTool && arm && scope) {
        try {
          await notifyEvidence({ runId: scope.runId, seq: scope.seq, toolCallId: scope.toolCallId, tool: toolName, contentHash: hash(null), items: [], writes: [], failure: { reason: 'precondition_failed', resourceUri: arm.resourceUri } });
        } catch { /* The provider wrote nothing; a sink error still returns PRECONDITION_FAILED. */ }
        throw new Error('PRECONDITION_FAILED');
      }
      throw new Error(!sideEffect && PASS_THROUGH_CODES.has(text) ? text : 'MCP_CALL_FAILED');
    }
    const content = result.content[0];
    if (!content || content.type !== 'text') throw new Error('MCP_CALL_FAILED');
    let body: unknown;
    try {
      // The run stores and shows this text, so the evidence hash below has to be taken from it.
      body = storableText(JSON.parse(content.text) as unknown);
    } catch {
      throw new Error('MCP_CALL_FAILED');
    }
    const evidence = readEvidenceMeta((result as { _meta?: unknown })._meta);
    if (scope && sideEffect) evidenceFailpoint('evidence_after_provider');
    if (scope && (evidence.items.length > 0 || evidence.writes.length > 0)) {
      await notifyEvidence({ runId: scope.runId, seq: scope.seq, toolCallId: scope.toolCallId, tool: toolName, contentHash: hash(body), items: evidence.items, writes: evidence.writes });
    }
    return body;
  }

  /** Same contract as bridge.ts: POST /actions/lookup, bearer, 12s, 8 KiB, no redirects. */
  private async lookup(slot: Slot, toolName: string, actionKey: string): Promise<'done' | 'absent'> {
    const transport = slot.config.transport;
    if (transport.kind !== 'http' || !slot.config.approval) throw new Error('ACTION_UNKNOWN');
    const url = trustedUrl(transport.url);
    try {
      const response = await fetch(new URL('/actions/lookup', url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${await transport.bearer()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ actionKey, tool: toolName }),
        redirect: 'error',
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      const data = JSON.parse((await boundedBody(response, 8192)).toString()) as { status?: unknown };
      if (!response.ok || (data.status !== 'done' && data.status !== 'absent')) throw new Error('ACTION_UNKNOWN');
      return data.status;
    } catch (error) {
      if (error instanceof Error && error.message === 'ACTION_UNKNOWN') throw error;
      throw new Error('ACTION_UNKNOWN');
    }
  }

  private async withClient<T>(slot: Slot, op: (client: Client) => Promise<T>, retry: boolean): Promise<T> {
    const client = await this.ensure(slot);
    try {
      return await op(client);
    } catch (error) {
      if (error instanceof Error && error.message === 'PRECONDITION_FAILED') throw error;
      if (!reconnectable(error)) throw fail(error, 'MCP_CALL_FAILED');
      await this.retireFailed(slot, client);
      if (!retry || this.shuttingDown) throw fail(error, 'MCP_CALL_FAILED');
      const next = await this.ensure(slot);
      try {
        return await op(next);
      } catch (second) {
        throw fail(second, 'MCP_CALL_FAILED');
      }
    }
  }

  private async ensure(slot: Slot): Promise<Client> {
    if (this.shuttingDown) throw new Error('POOL_CLOSED');
    if (slot.client && !slot.dead) return slot.client;
    if (!slot.opening) slot.opening = this.open(slot).finally(() => { slot.opening = null; });
    await slot.opening;
    if (this.shuttingDown) throw new Error('POOL_CLOSED');
    if (!slot.client || slot.dead) throw new Error('MCP_CONNECT_FAILED');
    return slot.client;
  }

  private async open(slot: Slot): Promise<void> {
    if (slot.client || slot.pending) await this.dropClient(slot);
    if (this.shuttingDown) throw new Error('POOL_CLOSED');
    const options: ClientOptions = negotiationOptions();
    const client = new Client({ name: 'holdfast-runtime', version: '1.0.0' }, options);
    const transport = transportFor(slot.config);
    const generation = slot.generation + 1;
    slot.generation = generation;
    const inflight: Inflight = { generation, client, transport };
    slot.pending = inflight;
    let closedDuringConnect = false;
    client.onclose = () => {
      closedDuringConnect = true;
      if (slot.client === client && slot.generation === generation) slot.dead = true;
    };
    try {
      await client.connect(transport);
      if (slot.pending !== inflight || slot.generation !== generation || this.shuttingDown || closedDuringConnect) {
        await this.abandon(inflight);
        throw new Error(this.shuttingDown ? 'POOL_CLOSED' : 'MCP_CONNECT_FAILED');
      }
      slot.protocolVersion = negotiatedVersion(client.getNegotiatedProtocolVersion());
      slot.client = client;
      if (slot.pending === inflight) slot.pending = null;
      slot.dead = false;
    } catch (error) {
      if (slot.pending === inflight) slot.pending = null;
      if (slot.generation === generation) slot.generation += 1;
      await this.abandon(inflight);
      throw error;
    }
  }

  /** Close one failed call's client. A newer session in the slot stays up. */
  private async retireFailed(slot: Slot, failed: Client): Promise<void> {
    if (slot.client === failed) {
      slot.client = null;
      slot.dead = true;
      slot.generation += 1;
    }
    await failed.close().catch(() => undefined);
  }

  private async dropClient(slot: Slot): Promise<void> {
    const client = slot.client;
    const pending = slot.pending;
    slot.client = null;
    slot.pending = null;
    slot.dead = true;
    slot.generation += 1;
    const closing: Promise<void>[] = [];
    if (pending) closing.push(this.abandon(pending));
    if (client && client !== pending?.client) closing.push(client.close().then(() => undefined, () => undefined));
    await Promise.all(closing);
  }

  /**
   * Close the transport first. A stdio server/discover probe is a sibling process
   * Client.close() cannot see, because the session transport is not attached until
   * the probe finishes. Closing that transport aborts the sibling.
   */
  private async abandon(inflight: Inflight): Promise<void> {
    await inflight.transport.close().catch(() => undefined);
    await inflight.client.close().catch(() => undefined);
  }
}

/** The 2026 codec stamps `_meta` on every result after the handler returns. Callers' schemas stay strict. */
function withResultMeta<T>(schema: z.ZodType<T>): z.ZodType<T> {
  if (!(schema instanceof z.ZodObject)) return schema;
  return schema.extend({ _meta: z.unknown().optional() }) as unknown as z.ZodType<T>;
}

function requestOptions(): { timeout: number; maxTotalTimeout: number } {
  return { timeout: CALL_TIMEOUT_MS, maxTotalTimeout: CALL_TIMEOUT_MS };
}

function transportFor(config: ServerConfig): Transport {
  const transport = config.transport;
  if (transport.kind === 'http') {
    const bearer = transport.bearer;
    return new StreamableHTTPClientTransport(trustedUrl(transport.url), {
      authProvider: { token: () => bearer() },
      requestInit: { redirect: 'error' },
    });
  }
  return new StdioClientTransport({
    command: transport.command,
    args: [...transport.args],
    env: { ...transport.env },
    stderr: 'ignore',
  });
}

function checkConfig(config: ServerConfig): void {
  if (!NAME.test(config.name)) throw new Error('MCP_CONFIG_INVALID');
  const transport = config.transport;
  if (transport.kind === 'http') {
    if (typeof transport.bearer !== 'function') throw new Error('MCP_CONFIG_INVALID');
    trustedUrl(transport.url);
    return;
  }
  if (transport.kind !== 'stdio') throw new Error('MCP_CONFIG_INVALID');
  if (transport.command.length === 0 || transport.command.includes('\0')) throw new Error('MCP_CONFIG_INVALID');
  if (transport.args.some(arg => arg.includes('\0'))) throw new Error('MCP_CONFIG_INVALID');
  for (const [key, value] of Object.entries(transport.env)) {
    if (key.includes('\0') || value.includes('\0')) throw new Error('MCP_CONFIG_INVALID');
  }
}

function parametersOf(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object', properties: {} };
  return JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
}

/**
 * definition.parameters and schema both enforce this JSON Schema. A record schema would accept values the server rejects.
 * Each tool gets a new validator. The SDK default caches compiled schemas by $id for the process, so a later tool
 * that reuses an $id would be checked with the first tool's body. The fresh instance still resolves a $ref to its own $id.
 */
function zodFromJsonSchema(parameters: Record<string, unknown>): z.ZodType {
  const standard = fromJsonSchema(
    JSON.parse(JSON.stringify(parameters)) as Parameters<typeof fromJsonSchema>[0],
    new AjvJsonSchemaValidator(),
  );
  const validate = standard['~standard'].validate;
  return z.any().superRefine((value, ctx) => {
    const result = validate(value);
    if (result instanceof Promise) {
      result.catch(() => undefined);
      ctx.addIssue('INVALID_TOOL_ARGS');
      return;
    }
    for (const issue of result.issues ?? []) ctx.addIssue(issue.message ?? 'INVALID_TOOL_ARGS');
  });
}

function argumentsOf(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('MCP_CALL_FAILED');
  return args as Record<string, unknown>;
}

function reconnectable(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    if (current instanceof TypeError && current.message === 'fetch failed') return true;
    const record = current as { code?: unknown; status?: unknown; cause?: unknown; message?: unknown };
    if (typeof record.code === 'string' && ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(record.code)) return true;
    if (record.status === 404 || record.status === 502 || record.status === 503 || record.status === 504) return true;
    if (typeof record.message === 'string' && /fetch failed|ECONNREFUSED|ECONNRESET|connection closed|not connected|session not found|socket hang up|other side closed/i.test(record.message)) return true;
    current = record.cause;
  }
  return false;
}

function fail(error: unknown, code: string): Error {
  const message = error instanceof Error ? error.message : 'unknown';
  return new Error(`${code}: ${message}`);
}
