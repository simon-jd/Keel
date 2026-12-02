// Scripted LakeBridge ops MCP server: a branch-for-branch copy of ops-agent/src/lakebridge_ops/tools.py (LakeBridge
// 9d622de) over stdio, publishing the real server's recorded tools/list. T-DIFF holds it to the real server.
import { readFileSync } from 'node:fs';
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';

const listing = JSON.parse(readFileSync(new URL('./lakebridge-tools.json', import.meta.url), 'utf8'));
const BASE = process.env.LB_BRIDGE_URL ?? '';
const TOKEN = process.env.LB_AGENT_TOKEN ?? '';
const DATASET = process.env.LB_DATASET_ID ?? '';
const TIMEOUT_MS = 15_000;
const CODES = ['INVALID_REQUEST', 'NOT_FOUND', 'FORBIDDEN', 'INCOMPATIBLE_SCHEMA', 'INVALID_KEYS', 'INCOMPLETE_DIFF', 'INTEGRITY_ERROR', 'STALE_PLAN', 'EXPIRED', 'APPROVAL_REQUIRED', 'CONFLICT', 'DEPENDENCY_UNAVAILABLE', 'RESOURCE_EXHAUSTED', 'UNAVAILABLE', 'SUBMISSION_UNKNOWN'];

class TransportError extends Error {}
class ValueError extends Error {}
const failed = (code, message) => ({ ok: false, error: { code, message } });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Python truthiness: None, False, 0, '', [] and {} are false. */
const truthy = value => !(value === null || value === undefined || value === false || value === 0 || value === '' || (Array.isArray(value) && value.length === 0) || (isObject(value) && Object.keys(value).length === 0));

function parseJson(text) {
  try { return JSON.parse(text); } catch { throw new ValueError('invalid JSON'); }
}

async function request(method, route, { params, json } = {}) {
  const url = new URL(route, BASE);
  if (params) for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  let response;
  let text;
  try {
    response = await fetch(url, {
      method, headers: { Authorization: 'Bearer ' + TOKEN, ...(json !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}), redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) { throw new TransportError(String(error)); }
  if (method === 'POST' && route === '/refresh-jobs' && (response.status >= 500 || response.status === 408)) {
    return failed('SUBMISSION_UNKNOWN', 'Server/proxy error does not establish submission outcome');
  }
  if (response.status < 200 || response.status > 299) {
    const body = parseJson(text);
    if (!isObject(body)) throw new Error('error body is not an object');           // body.get(...) AttributeError
    return { ok: false, error: 'error' in body ? body.error : { code: 'INVALID_REQUEST', message: 'Business API rejected the request' } };
  }
  return { ok: true, data: parseJson(text) };
}

function jobOf(result) {
  if (!isObject(result.data) || !('job' in result.data)) throw new Error('KeyError: job'); // result["data"]["job"]
  return result.data.job;
}
function field(job, name) {
  if (!isObject(job) || !(name in job)) throw new Error('KeyError: ' + name);
  return job[name];
}

async function call(name, args) {
  try {
    if (name === 'get_release') {
      if (args.dataset_id !== DATASET) return failed('FORBIDDEN', "Dataset is outside this companion's registration");
      return await request('GET', `/releases/${args.dataset_id}/${args.release_id}`);
    }
    if (name === 'get_run') return await request('GET', `/runs/${DATASET}/${args.run_id}`);
    if (name === 'search_runbook') return await request('GET', '/runbooks', { params: { query: args.query, source_version: args.source_version } });
    if (name === 'compare_releases') return await request('POST', '/comparisons', { json: { consumer_id: args.consumer_id, from_release: args.from_release, to_release: args.to_release } });
    if (name === 'create_refresh_plan') return await request('POST', '/refresh-plans', { json: { comparison_id: args.comparison_id, consumer_id: args.consumer_id, rebuild: args.rebuild ?? false } });
    if (name === 'get_refresh_job') {
      if (truthy(args.job_id)) return await request('GET', '/refresh-jobs/' + args.job_id);
      const result = await request('GET', '/refresh-jobs/by-key/' + args.idempotency_key);
      if (result.ok) result.data = jobOf(result);
      return result;
    }
    let found = await request('GET', '/refresh-jobs/by-key/' + args.idempotency_key);
    if (!found.ok) return found;
    const prior = jobOf(found);
    if (truthy(prior)) {
      if (field(prior, 'plan_id') !== args.plan_id || field(prior, 'approval_id') !== args.approval_id) return failed('CONFLICT', 'Idempotency identity belongs to another request');
      return { ok: true, data: prior };
    }
    let submitted;
    try {
      submitted = await request('POST', '/refresh-jobs', { json: { plan_id: args.plan_id, approval_id: args.approval_id, idempotency_key: args.idempotency_key } });
    } catch (error) {
      if (!(error instanceof TransportError || error instanceof ValueError)) throw error;
      submitted = failed('SUBMISSION_UNKNOWN', 'Submission response lost');
    }
    if (!submitted.ok && isObject(submitted.error) && submitted.error.code === 'SUBMISSION_UNKNOWN') {
      found = await request('GET', '/refresh-jobs/by-key/' + args.idempotency_key);
      if (found.ok && truthy(jobOf(found))) {
        const job = jobOf(found);
        if (field(job, 'plan_id') !== args.plan_id || field(job, 'approval_id') !== args.approval_id) return failed('CONFLICT', 'Idempotency identity belongs to another request');
        return { ok: true, data: job };
      }
      return failed('SUBMISSION_UNKNOWN', 'Query this same idempotency identity again');
    }
    if (!submitted.ok && !isObject(submitted.error)) throw new Error('error is not an object');
    return submitted;
  } catch (error) {
    if (error instanceof TransportError) return failed(name === 'execute_refresh' ? 'SUBMISSION_UNKNOWN' : 'UNAVAILABLE', 'Business API response unavailable; retain the same task identity');
    if (error instanceof ValueError) return failed('UNAVAILABLE', 'Business API returned an invalid structured response');
    throw error;
  }
}

/** ToolResult.model_validate: ok and error must disagree; error.code must be a registered ErrorCode. */
function toolResult(result) {
  const error = result.error ?? null;
  if (result.ok === (error !== null)) throw new Error('Tool result success and error disagree');
  if (error !== null && (!isObject(error) || !CODES.includes(error.code) || typeof error.message !== 'string')) throw new Error('validation error for ToolResult');
  const structured = { ok: result.ok, data: result.data ?? null, error: error === null ? null : { code: error.code, message: error.message } };
  return { content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

serveStdio(() => {
  const server = new McpServer({ name: listing.serverInfo.name, version: listing.serverInfo.version }, { instructions: listing.instructions });
  for (const tool of listing.tools) {
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: fromJsonSchema(tool.inputSchema, new AjvJsonSchemaValidator()),
      outputSchema: fromJsonSchema(tool.outputSchema, new AjvJsonSchemaValidator()),
      annotations: tool.annotations,
    }, async ({ request: args }) => {
      if (tool.name === 'get_refresh_job' && ((args.job_id ?? null) === null) === ((args.idempotency_key ?? null) === null)) throw new Error('Supply exactly one persisted job identity');
      return toolResult(await call(tool.name, args));
    });
  }
  return server;
});
process.stdin.on('end', () => process.exit(0));
