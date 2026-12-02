import { fromJsonSchema } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv';
import { z } from 'zod';
import type { McpClientPool } from 'mcp-common/clientPool';
import { appendRunEvent } from 'runtime/store';
import { failpoint } from 'runtime/failpoints';
import type { Tool, ToolContext } from 'runtime/tools';
import {
  EVENT, PRELOCK, REJECT, intentId, isIso, isLogicalId, isPlanHash, loadIntents, openIntent,
  type IntentView, type JobVia, type StoredPlan, type TerminalCode,
} from './idempotency.js';

export const LB = { server: 'lakebridge', names: ['get_release', 'get_run', 'search_runbook', 'compare_releases', 'create_refresh_plan', 'execute_refresh', 'get_refresh_job'] } as const;
export type LbName = (typeof LB.names)[number];
export type ToolDeps = { connectionString: string; tenantId: string; now: () => Date };

const KEY = 'idempotency_key';
const RETRY_UNKNOWN = 'call execute_refresh again with the same plan_id and approval_id; the harness reuses the same idempotency identity';

/** Deep copy of a listed input schema without idempotency_key. JobInput keeps job_id as its only, required identity. */
export function stripKey(listed: Record<string, unknown>, def: 'ExecuteInput' | 'JobInput'): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(listed)) as { $defs?: Record<string, { properties?: Record<string, unknown>; required?: string[] }> };
  const target = copy.$defs?.[def];
  if (!target?.properties || !(KEY in target.properties)) throw new Error('LAKEBRIDGE_SCHEMA_CHANGED');
  delete target.properties[KEY];
  target.required = (target.required ?? []).filter(name => name !== KEY);
  if (def === 'JobInput') {
    const job = target.properties['job_id'] as { anyOf?: Record<string, unknown>[]; title?: string } | undefined;
    const branch = job?.anyOf?.find(item => item['type'] === 'string');
    if (!branch) throw new Error('LAKEBRIDGE_SCHEMA_CHANGED');
    target.properties['job_id'] = { ...branch, ...(job?.title ? { title: job.title } : {}) };
    target.required = ['job_id'];
  }
  return copy as Record<string, unknown>;
}

/** Deep copy without any idempotency_key member: every model-visible result goes through this. */
export function redactJob<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => redactJob(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) if (key !== KEY) out[key] = redactJob(item);
    return out as T;
  }
  return value;
}

/** Defence in depth: no string the model sees may contain the intent key. */
function scrub<T>(value: T, key: string): T {
  if (typeof value === 'string') return (value.includes(key) ? value.split(key).join('[redacted]') : value) as T;
  if (Array.isArray(value)) return value.map(item => scrub(item, key)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrub(v, key)])) as T;
  return value;
}

const envelopeSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.object({ code: z.string().min(1), message: z.string() }).passthrough().nullable().optional(),
}).passthrough().refine(env => env.ok === !env.error);
export type Envelope = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string } };
export const jobSchema = z.object({ job_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/), plan_id: z.string(), approval_id: z.string(), state: z.string().min(1) }).passthrough();
type Job = z.infer<typeof jobSchema>;

export function envelope(reply: { text: string; structured: unknown }): Envelope {
  let raw = reply.structured;
  if (raw === undefined || raw === null) {
    try { raw = JSON.parse(reply.text) as unknown; } catch { throw new Error('LAKEBRIDGE_BAD_ENVELOPE'); }
  }
  const parsed = envelopeSchema.safeParse(raw);
  if (!parsed.success) throw new Error('LAKEBRIDGE_BAD_ENVELOPE');
  return parsed.data.ok ? { ok: true, data: parsed.data.data ?? null } : { ok: false, error: { code: parsed.data.error!.code, message: parsed.data.error!.message } };
}

function validator(parameters: Record<string, unknown>): z.ZodType {
  const standard = fromJsonSchema(JSON.parse(JSON.stringify(parameters)) as Parameters<typeof fromJsonSchema>[0], new AjvJsonSchemaValidator());
  const validate = standard['~standard'].validate;
  return z.any().superRefine((value, ctx) => {
    const result = validate(value);
    if (result instanceof Promise) { result.catch(() => undefined); ctx.addIssue('INVALID_TOOL_ARGS'); return; }
    for (const issue of result.issues ?? []) ctx.addIssue(issue.message ?? 'INVALID_TOOL_ARGS');
  });
}

type InBand = { ok: false; error: { code: string; message: string }; holdfast?: Record<string, unknown> };
const inBand = (code: string, message: string, holdfast?: Record<string, unknown>): InBand => ({ ok: false, error: { code, message }, ...(holdfast ? { holdfast } : {}) });
const unknown = (code: string): InBand => inBand(code, 'refresh outcome not established', { outcome: 'unknown', retry: RETRY_UNKNOWN });

/** The seven model-visible LakeBridge tools. Every one has lookup 'absent', so an UNKNOWN reservation re-enters run(). */
export function presentLakebridgeTools(pool: McpClientPool, listed: readonly Tool[], deps: ToolDeps): Tool[] {
  const found = new Map(listed.map(tool => [tool.name, tool]));
  const cs = deps.connectionString;
  const invoke = async (name: LbName, request: Record<string, unknown>, ctx: ToolContext, retry: boolean): Promise<Envelope> =>
    envelope(await pool.invoke(LB.server, name, { request }, undefined, ctx.signal, retry));
  const record = (ctx: ToolContext, type: string, payload: unknown) => appendRunEvent(cs, ctx.runId, type, payload);
  const terminal = (ctx: ToolContext, view: IntentView, code: TerminalCode, source: 'harness' | 'bridge') => record(ctx, EVENT.terminal, { intentId: view.intentId, code, source });

  async function read(name: LbName, request: Record<string, unknown>, ctx: ToolContext, retry: boolean): Promise<unknown> {
    try {
      return redactJob(await invoke(name, request, ctx, retry));
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return inBand('UNAVAILABLE', 'LakeBridge tool channel failed');
    }
  }

  async function create(args: { request: Record<string, unknown> }, ctx: ToolContext): Promise<unknown> {
    if (ctx.tenantId !== deps.tenantId) throw new Error('LAKEBRIDGE_TENANT_MISMATCH');
    const intents = await loadIntents(cs, ctx.runId);
    const stored = intents.find(view => view.createActionKey === ctx.actionKey);
    if (stored) return { ok: true, data: redactJob(stored.plan) };
    const open = openIntent(intents);
    if (open?.approval) return inBand('OPEN_INTENT', `plan ${open.planId} is approved and its refresh outcome is not recorded; call execute_refresh for it`);
    if (open) {
      await terminal(ctx, open, 'SUPERSEDED', 'harness');
      failpoint('lb_after_supersede');
    }
    const reply = await invoke('create_refresh_plan', args.request, ctx, false);
    failpoint('lb_after_create_rpc');
    if (!reply.ok) return redactJob(reply);
    const plan = reply.data as Partial<StoredPlan> | null;
    if (!plan || !isLogicalId(plan.plan_id) || !isPlanHash(plan.plan_hash) || !isIso(plan.expires_at)) throw new Error('LAKEBRIDGE_BAD_PLAN');
    await record(ctx, EVENT.intent, { intentId: intentId(ctx.tenantId, ctx.runId, plan.plan_id), planId: plan.plan_id, planHash: plan.plan_hash, expiresAt: plan.expires_at, createActionKey: ctx.actionKey, plan });
    failpoint('lb_after_intent_commit');
    return { ok: true, data: redactJob(plan) };
  }

  async function execute(args: { request: { plan_id: string; approval_id: string } }, ctx: ToolContext): Promise<unknown> {
    if (ctx.tenantId !== deps.tenantId) throw new Error('LAKEBRIDGE_TENANT_MISMATCH');
    const { plan_id: planId, approval_id: approvalId } = args.request;
    const view = (await loadIntents(cs, ctx.runId)).filter(item => item.planId === planId).at(-1);
    if (!view) return inBand('NO_INTENT', `no plan ${planId} was created in this run`);
    const key = view.intentId;
    /** The key sent on the wire: always the stored intent id, never recomputed. */
    const wireKey = view.intentId;
    const out = (value: unknown) => scrub(redactJob(value), wireKey);
    if (view.terminal) return out(inBand(view.terminal.code, 'this plan already has a final outcome', { final: true }));
    if (view.job) {
      const current = await invoke('get_refresh_job', { job_id: view.job.jobId }, ctx, true);
      return out(current.ok ? current : { ok: true, data: view.job.row });
    }
    if (!view.approval) return inBand('APPROVAL_REQUIRED', 'a human approval of this plan is required');
    if (approvalId !== view.approval.approvalId) return inBand('APPROVAL_MISMATCH', 'approval_id is not the approval recorded for this plan');
    const approval = view.approval;

    const hit = async (raw: unknown, via: JobVia): Promise<unknown> => {
      const job = jobSchema.safeParse(raw);
      if (!job.success) return out(unknown('INVALID_JOB'));
      if (job.data.plan_id !== view.planId || job.data.approval_id !== approval.approvalId) {
        await terminal(ctx, view, 'CONFLICT', 'bridge');
        return out(inBand('CONFLICT', 'the idempotency identity is bound to another plan or approval', { final: true }));
      }
      await record(ctx, EVENT.job, { intentId: key, jobId: job.data.job_id, state: job.data.state, via, row: redactJob(job.data as Job) });
      failpoint('lb_after_job_commit');
      return out({ ok: true, data: job.data });
    };

    failpoint('lb_before_lookup');
    const found = await invoke('get_refresh_job', { [KEY]: wireKey }, ctx, true);
    if (!found.ok) return out(unknown(found.error.code));
    if (found.data) return hit(found.data, 'lookup');
    if (deps.now().getTime() >= Date.parse(view.expiresAt) && view.submits === 0) {
      await terminal(ctx, view, 'EXPIRED', 'harness');
      return out(inBand('EXPIRED', 'the plan expired before it was submitted', { final: true }));
    }
    const priorSubmits = view.submits;
    await record(ctx, EVENT.submit, { intentId: key, attempt: priorSubmits + 1 });
    failpoint('lb_before_submit');
    const submitted = await invoke('execute_refresh', { plan_id: view.planId, approval_id: approval.approvalId, [KEY]: wireKey }, ctx, false);
    failpoint('lb_after_submit_reply');
    if (submitted.ok) return hit(submitted.data, 'submit');
    const confirm = await invoke('get_refresh_job', { [KEY]: wireKey }, ctx, true);
    if (!confirm.ok) return out(unknown(submitted.error.code));
    if (confirm.data) return hit(confirm.data, 'lookup');
    const code = submitted.error.code;
    const rejected = (REJECT as readonly string[]).includes(code) && !((PRELOCK as readonly string[]).includes(code) && priorSubmits >= 1);
    if (!rejected) return out(unknown(code));
    await terminal(ctx, view, code as TerminalCode, 'bridge');
    failpoint('lb_after_terminal_commit');
    return out({ ...submitted, holdfast: { final: true } });
  }

  return LB.names.map(name => {
    const source = found.get(`${LB.server}.${name}`);
    if (!source) throw new Error('LAKEBRIDGE_TOOL_MISSING');
    const parameters = name === 'execute_refresh' ? stripKey(source.definition.parameters, 'ExecuteInput')
      : name === 'get_refresh_job' ? stripKey(source.definition.parameters, 'JobInput')
        : JSON.parse(JSON.stringify(source.definition.parameters)) as Record<string, unknown>;
    const toolName = `${LB.server}.${name}`;
    const run = async (args: unknown, ctx: ToolContext): Promise<unknown> => {
      const request = ((args as { request?: Record<string, unknown> }).request ?? {}) as Record<string, unknown>;
      switch (name) {
        case 'create_refresh_plan': return create(args as { request: Record<string, unknown> }, ctx);
        case 'execute_refresh': return execute(args as { request: { plan_id: string; approval_id: string } }, ctx);
        case 'get_refresh_job': return read(name, { job_id: request['job_id'] }, ctx, true);
        case 'compare_releases': return read(name, request, ctx, false);
        default: return read(name, request, ctx, true);
      }
    };
    const tool: Tool = {
      name: toolName, schema: validator(parameters), sideEffect: source.sideEffect,
      definition: { name: toolName, description: source.definition.description, parameters },
      run, lookup: async () => 'absent',
    };
    return tool;
  });
}
