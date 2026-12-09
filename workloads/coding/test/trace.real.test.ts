import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createEvidenceRegistry } from 'context/evidence';
import { explain, scopedExplainReader } from 'executor/explain';
import { sqlLeaseStore } from 'executor/leases';
import { connectRunner } from 'executor/runnerClient';
import { RunnerExecutor } from 'executor/runnerExecutor';
import { createRouter } from 'models/router';
import { configureTracing } from 'tracing/exporter';
import { LocalAssignmentAuthority, readJournalIdentity } from '../../../packages/executor/src/assignment.js';
import { SessionHost } from '../../../packages/executor/src/reconcileHost.js';
import { composeSessions } from '../../../packages/executor/src/sessions.js';
import { createSessionsApp } from '../../../services/api/src/routes/sessions.js';
import { createCodingLoop } from '../loop.js';
import { rowsOutsideSession, textField } from './langfuseRows.js';
import { assign, binding, database, type Fixture } from './support.js';

const reconcileId = /^[0-9a-f]{64}(?:-a[23])?$/;
const sessionToolKind = /^(?:list_files|read_file|search|apply_patch|run_command|get_diff|finish|verify.*)$/;

function sessionTrace(sessionId: string): string {
  return createHash('sha256').update(`holdfast.trace.v1:${sessionId}`).digest('hex').slice(0, 32);
}

function sse(call: { id: string; name: string; args: unknown } | null): string {
  const events = call
    ? [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } },
    ]
    : [
      { choices: [{ index: 0, delta: { content: 'done' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
    ];
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n';
}

type WireMessage = { role?: string; content?: string; tool_calls?: { function?: { name?: string } }[] };

function plannedCall(messages: WireMessage[]): { id: string; name: string; args: unknown } | null {
  const names = messages.flatMap(message => (message.tool_calls ?? []).flatMap(call => call.function?.name ? [call.function.name] : []));
  let sha: string | undefined;
  for (const message of messages) {
    if (typeof message.content !== 'string') continue;
    const match = /"sha256"\s*:\s*"([0-9a-f]{64})"/.exec(message.content);
    if (match && message.content.includes('limiter.py')) sha = match[1];
  }
  if (!names.includes('list_files')) return { id: 'call_list', name: 'list_files', args: {} };
  if (!names.includes('read_file')) return { id: 'call_read', name: 'read_file', args: { path: 'limiter.py' } };
  if (!names.includes('apply_patch')) {
    if (!sha) throw new Error('read_file did not return limiter.py sha256');
    return { id: 'call_patch', name: 'apply_patch', args: { files: [{ path: 'trace_note.txt', expected_sha256: 'absent', content: 'trace\n' }] } };
  }
  if (!names.includes('run_command')) return { id: 'call_cmd', name: 'run_command', args: { command: ['python', '-I', '-B', '-c', 'print(1)'] } };
  if (!names.includes('finish')) return { id: 'call_finish', name: 'finish', args: {} };
  return null;
}

async function listen(): Promise<{ url: string; requests: () => number; close: () => Promise<void> }> {
  let requests = 0;
  const server = createServer(async (req, reply) => {
    requests++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let call: { id: string; name: string; args: unknown } | null;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { messages?: WireMessage[] };
      call = plannedCall(body.messages ?? []);
    } catch (error) {
      reply.writeHead(500, { 'content-type': 'text/plain' });
      reply.end(error instanceof Error ? error.message : 'stub failed');
      return;
    }
    reply.writeHead(200, { 'content-type': 'text/event-stream' });
    reply.end(sse(call));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub bind failed');
  return { url: `http://127.0.0.1:${address.port}`, requests: () => requests, close: () => new Promise(resolve => server.close(() => resolve())) };
}

function idsOf(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(',').filter(part => /^[A-Za-z0-9_-]{1,128}$/.test(part));
}

async function langfuseObservations(query: string): Promise<unknown[]> {
  const host = process.env.LANGFUSE_HOST ?? process.env.LANGFUSE_BASE_URL;
  const publicKey = process.env.LANGFUSE_PUBLIC_KEY;
  const secretKey = process.env.LANGFUSE_SECRET_KEY;
  if (!host || !publicKey || !secretKey) throw new Error('Langfuse URL and keys are missing');
  const auth = Buffer.from(`${publicKey}:${secretKey}`).toString('base64');
  const base = host.replace(/\/$/, '');
  const collected: unknown[] = [];
  let cursor = '';
  for (let page = 1; page <= 20; page++) {
    const cursorQuery = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const response = await fetch(`${base}/api/public/v2/observations?${query}&limit=100${cursorQuery}`, {
      headers: { authorization: `Basic ${auth}` },
    });
    if (!response.ok) throw new Error(`langfuse v2/observations ${response.status}`);
    const body = await response.json() as { data?: unknown[]; meta?: { cursor?: unknown } };
    const rows = body.data ?? [];
    collected.push(...rows);
    const next = body.meta?.cursor;
    if (typeof next !== 'string' || next === '') return collected;
    cursor = next;
  }
  throw new Error('langfuse v2/observations exceeded 20 pages');
}

function loggedRows(text: string): { ua?: string; body?: string }[] {
  const rows: { ua?: string; body?: string }[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line) as { ua?: string; body?: string });
    } catch {
      // A poll can observe the line the proxy is still writing.
    }
  }
  return rows;
}

function idsIn(rows: { body?: string }[]): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    let parsed: { items?: { text?: string }[] };
    try {
      parsed = JSON.parse(row.body ?? '{}') as { items?: { text?: string }[] };
    } catch {
      continue;
    }
    for (const item of parsed.items ?? []) for (const part of (item.text ?? '').split(',')) if (/^[A-Za-z0-9_-]{1,128}$/.test(part)) out.add(part);
  }
  return out;
}

describe.skipIf(process.env.HOLDFAST_REAL_RUNNER !== '1')('one coding session is one trace', () => {
  let db: Awaited<ReturnType<typeof database>>;
  let client: ReturnType<typeof connectRunner>;
  let executor: RunnerExecutor;
  let deployment: NonNullable<Parameters<typeof assign>[2]>;
  let limits: { network: string; memoryBytes: number; workspaceBytes: number; pids: number; cpus: number };

  beforeAll(async () => {
    db = await database();
    const cfg = JSON.parse(await readFile('/home/postedism/Desktop/holdfast-data/runner-deploy/var/local/runner.json', 'utf8')) as {
      docker_host: string; allow_test_backend: boolean; signing_key_file: string; journal_path: string;
      server: { unix_socket: string };
      profiles: Record<string, { memory_bytes: number; workspace_quota_bytes: number; pids: number; cpus: number; network?: string }>;
    };
    expect(cfg.docker_host).toBe('unix:///run/user/1000/holdfast-runner-docker.sock');
    expect(cfg.allow_test_backend).toBe(false);
    const profile = cfg.profiles['forge-window-admission'];
    if (!profile) throw new Error('forge-window-admission profile is missing');
    limits = { network: profile.network ?? 'none', memoryBytes: profile.memory_bytes, workspaceBytes: profile.workspace_quota_bytes, pids: profile.pids, cpus: profile.cpus };
    client = connectRunner({ socketPath: cfg.server.unix_socket, protoPath: fileURLToPath(new URL('../../../runner/proto/runner/v1/runner.proto', import.meta.url)) });
    const signingKey = await readFile(cfg.signing_key_file);
    const journalId = await readJournalIdentity(cfg.journal_path);
    deployment = { wire: client, journalId, authority: new LocalAssignmentAuthority(cfg.journal_path, journalId, signingKey) };
    executor = new RunnerExecutor({ client, signingKey, leases: sqlLeaseStore(db.pool), runner: 'coding-test', policyVersion: 'trace-v1' });
  }, 180_000);
  afterAll(async () => { client?.close(); await db?.close(); });

  test('model, tool, runner and verify spans share the session trace and explain ids', async () => {
    const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    const piiEndpoint = process.env.HOLDFAST_PII_ENDPOINT;
    const piiLog = process.env.HOLDFAST_TRACE_PII_LOG;
    if (!endpoint || !piiEndpoint || !piiLog) throw new Error('traced runner environment is incomplete');
    const b = binding();
    const sessionId = randomUUID();
    const traceId = sessionTrace(sessionId);
    const index = JSON.parse(await readFile('/home/postedism/Desktop/holdfast-data/forge-private/index.json', 'utf8')) as { tasks: Record<string, { source_tree_sha256: string }> };
    const fixture: Fixture = {
      sourceId: 'forge-window-admission',
      profileId: 'forge-window-admission',
      sourceDigest: index.tasks['window-admission']!.source_tree_sha256,
    };
    const { owner, request } = await assign(db, b, deployment, fixture);
    const stub = await listen();
    const tracing = configureTracing({ endpoint, piiEndpoint, batch: true });
    const model = createRouter({
      local: { provider: 'openaiCompatible', model: 'fixture-v1', endpoint: stub.url, pricing: { inputPerMillion: 1, outputPerMillion: 1 }, apiKey: 'secret-token' },
    });
    const task = { input: 'Trace one coding session.', model: 'local', tenantId: b.tenantId, capabilities: [] as string[] };
    const { recipe, adapters } = createCodingLoop({
      assignment: request, binding: b, sessionId, task, profileId: request.profileId, sourceId: request.sourceId,
      recipeVersion: 'trace-v1', mode: 'evaluation', refreshEvidence: false,
      registry: createEvidenceRegistry(db.pool),
      reconciliation: { executor, db: db.client, owners: new Map([[b.workspaceId, owner]]), policyVersion: 'trace-v1' },
      sandbox: { ...limits, binding: b, profileId: request.profileId },
      profile: { name: 'C1', context: 'none', offload: false, hooks: ['coding-command-approval'], subagents: false, skills: false, toolLoading: 'eager', systemPrompt: false, promptLayout: 'stable_prefix', budget: { modelCalls: 8, toolCalls: 8 } },
      model,
    });
    const token = randomUUID();
    const host = new SessionHost({
      connectionString: db.url, tenantId: b.tenantId, sessionToken: token, adapters,
      recipes: new Map([['coding', recipe]]),
      coordinator: { async acquire() { return owner; }, facts: { async inspect() { return { kind: 'unavailable' as const }; } } },
    });
    const { app } = composeSessions(host, (store, tools) => createSessionsApp({ store, tools, token, tenantId: b.tenantId, model }));
    const resume = () => app.fetch(new Request('http://localhost/v1/sessions/' + sessionId + '/resume', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'Approved' }),
    }));
    let released = false;
    try {
      await host.start();
      let result = await host.startScheduled(sessionId, task, 'coding', new AbortController().signal);
      for (let attempt = 0; attempt < 6 && result.status === 'NEEDS_APPROVAL'; attempt++) {
        expect((await resume()).status).toBe(200);
        const row = (await db.pool.query('SELECT status, budget_json FROM runs WHERE id=$1', [sessionId])).rows[0] as { status: string; budget_json: { result?: typeof result } } | undefined;
        const stored = row?.budget_json.result;
        result = stored ?? { ...result, status: 'FAILED' };
      }
      const storedRow = (await db.pool.query('SELECT budget_json FROM runs WHERE id=$1', [sessionId])).rows[0] as { budget_json: { result?: unknown } } | undefined;
      const eventTypes = ((await db.pool.query('SELECT type FROM run_events WHERE run_id=$1 ORDER BY seq', [sessionId])).rows as { type: string }[]).map(row => row.type);
      expect(result.status, JSON.stringify({ stored: storedRow?.budget_json.result ?? null, events: eventTypes })).toBe('DONE');
      const explainStartedAt = Date.now();
      const snapshot = await explain({ sessionId }, {
        reader: scopedExplainReader(db.url, b.tenantId, sessionId),
        inspectOperation: (binding, operationId) => executor.inspectOperation(binding, operationId),
      });
      const explainIds = new Set<string>();
      for (const entry of snapshot.timeline) {
        const detail = entry.detail as { operationId?: unknown };
        if (typeof detail?.operationId === 'string') explainIds.add(detail.operationId);
      }
      expect(explainIds.size).toBeGreaterThan(0);
      const scope = { traceId, explainIds, explainStartedAt };
      await executor.releaseWorkspace(b);
      released = true;
      await tracing.forceFlush();
      const namesNeeded = ['llm', 'tool', 'verify', 'holdfast.runner.operation', 'holdfast.runner.server/StartOperation', 'holdfast.runner.server/InspectOperation'];
      // Every model call the stub answered, including the last text-only one, and every tool call (list, read, patch,
      // command) must be in the trace: the collector drops no span for lacking an operation id.
      const modelCalls = stub.requests();
      expect(modelCalls).toBe(6);
      const countOf = (rows: unknown[], name: string) => rows.filter(row => textField(row, 'name') === name).length;
      const deadline = Date.now() + 120_000;
      let observations: unknown[] = [];
      let projectRows: unknown[] = [];
      let logged: { ua?: string; body?: string }[] = [];
      const runnerOperationIds = (rows: unknown[]) => {
        const ids = new Set<string>();
        for (const row of rows) {
          if (textField(row, 'name') !== 'holdfast.runner.operation') continue;
          for (const id of idsOf(textField(row, 'holdfast.operation_id'))) ids.add(id);
        }
        return ids;
      };
      for (;;) {
        observations = await langfuseObservations(`traceId=${encodeURIComponent(traceId)}&fields=core,basic,metadata`);
        projectRows = await langfuseObservations('fields=core,basic,metadata');
        logged = loggedRows(await readFile(piiLog, 'utf8'));
        const names = new Set(observations.map(row => textField(row, 'name')));
        const onRunner = runnerOperationIds(observations);
        const goSeen = idsIn(logged.filter(row => (row.ua ?? '').startsWith('Go-http-client')));
        const namesReady = namesNeeded.every(name => names.has(name)) && countOf(observations, 'llm') >= modelCalls && countOf(observations, 'tool') >= 4;
        const explainReady = [...explainIds].every(id => onRunner.has(id));
        const goReady = [...explainIds].every(id => goSeen.has(id));
        const traceIds = [...new Set(projectRows.map(row => textField(row, 'traceId')))];
        // explain's own InspectOperation calls run after the session and are root spans outside it.
        const traceReady = traceIds.includes(traceId) && rowsOutsideSession(projectRows, scope).length === 0;
        if (namesReady && explainReady && goReady && traceReady) break;
        if (Date.now() >= deadline) {
          console.info(JSON.stringify({
            observationCount: observations.length,
            names: [...names],
            traceIds,
            outsideSession: rowsOutsideSession(projectRows, scope),
            explainIds: [...explainIds],
            runnerOperationIds: [...onRunner],
            llmRows: countOf(observations, 'llm'),
            toolRows: countOf(observations, 'tool'),
            modelCalls,
            loggedProxyRows: logged.length,
          }));
          break;
        }
        await delay(1000);
      }
      const goRows = logged.filter(row => (row.ua ?? '').startsWith('Go-http-client'));
      const nodeRows = logged.filter(row => !(row.ua ?? '').startsWith('Go-http-client'));
      const goIds = idsIn(goRows);
      const nodeIds = idsIn(nodeRows);
      expect(goRows.length).toBeGreaterThan(0);
      expect(nodeRows.length).toBeGreaterThan(0);
      expect(projectRows.length).toBeGreaterThan(0);
      expect(projectRows.some(row => textField(row, 'traceId') === traceId)).toBe(true);
      expect(rowsOutsideSession(projectRows, scope)).toEqual([]);
      const explainTraces = new Set(projectRows.map(row => textField(row, 'traceId')).filter(id => id !== traceId));
      console.info(`project traces: session ${traceId} plus ${explainTraces.size} explain InspectOperation root trace(s)`);
      const traced = observations;
      const names = new Set(traced.map(row => textField(row, 'name')));
      for (const name of namesNeeded) expect(names.has(name)).toBe(true);
      expect(countOf(traced, 'llm')).toBe(modelCalls);
      expect(countOf(traced, 'tool')).toBe(4);
      const flat = JSON.stringify(traced);
      expect(flat).not.toContain('secret-token');
      const runnerIds = runnerOperationIds(traced);
      const otherIds = new Set<string>();
      for (const row of traced) {
        const operationId = textField(row, 'holdfast.operation_id');
        expect(operationId).toBeTruthy();
        const ids = idsOf(operationId);
        expect(ids.length).toBeGreaterThan(0);
        if (textField(row, 'name') !== 'holdfast.runner.operation') for (const id of ids) otherIds.add(id);
      }
      const hexRunner = [...runnerIds].filter(id => reconcileId.test(id));
      expect(new Set(hexRunner)).toEqual(explainIds);
      const extras = [...runnerIds].filter(id => !reconcileId.test(id));
      for (const id of extras) {
        const span = traced.find(row => textField(row, 'name') === 'holdfast.runner.operation' && idsOf(textField(row, 'holdfast.operation_id')).includes(id));
        const kind = textField(span, 'holdfast.tool_kind');
        console.info(`runner-operation ${id} holdfast.tool_kind=${kind ?? ''}`);
        expect(kind).toBeTruthy();
        expect(sessionToolKind.test(kind ?? '')).toBe(false);
        expect(goIds.has(id)).toBe(true);
      }
      for (const id of otherIds) expect(explainIds.has(id) || extras.includes(id)).toBe(true);
      // The last model call only answers in text; it carries the verify operation whose result it reads.
      const verifyIds = traced.filter(row => textField(row, 'name') === 'holdfast.runner.operation' && textField(row, 'holdfast.tool_kind') === 'verify')
        .flatMap(row => idsOf(textField(row, 'holdfast.operation_id')));
      expect(verifyIds).toHaveLength(1);
      const seqOf = (row: unknown) => Number((textField(row, 'holdfast.call_id') ?? '').split(':')[1] ?? NaN);
      const lastModel = traced.filter(row => textField(row, 'name') === 'llm').sort((a, b) => seqOf(b) - seqOf(a))[0];
      expect(Number.isInteger(seqOf(lastModel))).toBe(true);
      expect(idsOf(textField(lastModel, 'holdfast.operation_id'))).toContain(verifyIds[0]);
      for (const id of explainIds) {
        expect(nodeIds.has(id)).toBe(true);
        expect(goIds.has(id)).toBe(true);
      }
    } finally {
      if (!released) { try { await executor.releaseWorkspace(b); } catch { /* the runner may already be restored */ } }
      await tracing.shutdown();
      await host.close();
      await stub.close();
    }
  }, 300_000);
});
