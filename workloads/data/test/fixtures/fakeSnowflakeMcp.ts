// Local stand-in for a Snowflake-managed MCP server (one CORTEX_AGENT_RUN tool plus the three supplementary
// background tools). Like the managed server it only has the tools capability and answers every POST with SSE:
// a keep-alive comment, then one `message` event that holds the whole JSON-RPC response.
// `agentStarts` plays the part of the account's query history: one entry per agent run the server started.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';

export const FAKE_AGENT_TOOL = 'sf_holdfast_b42-public-lca_agent';
export const FAKE_TOKEN = 'fake-pat-for-tests';

type RunState = 'in_progress' | 'completed' | 'failed' | 'cancelled';
export interface FakeRun { runId: string; threadId: string; text: string; status: RunState; statusPolls: number; resultReads: number }

export interface FakeSnowflake {
  url: string;
  /** One entry per agent run started (the stand-in for Snowflake's query history). */
  agentStarts: FakeRun[];
  runs: Map<string, FakeRun>;
  /** protocolVersion requested by every initialize. */
  initializeVersions: string[];
  /** Requests rejected for a missing or wrong bearer token. */
  unauthorized: number;
  /** The next N agent starts register their run, then the connection is destroyed before any reply byte. */
  dropStartReplies: number;
  /** The next N agent starts are refused without starting a run: a tool error (`tool`) or a JSON-RPC error (`rpc`). */
  rejectStarts: number;
  rejectWith: 'tool' | 'rpc';
  /** Agent starts refused so far (none of them started a run). */
  rejectedStarts: number;
  /** The next N agent starts register their run but reply without a run_id. */
  startsWithoutRunId: number;
  /** The next N agent starts are answered with a tool error that has no content (no run is started). */
  emptyErrorStarts: number;
  /** The next N agent starts register their run and reply with structuredContent only (no text content). */
  startsWithoutText: number;
  /** Agent starts register their run, then wait this long before replying. */
  startDelayMs: number;
  /** The next N requests of any kind have their connection destroyed before any reply byte. */
  dropRequests: number;
  /** The next N `server/discover` probes are answered with HTTP 503, as a gateway in front of the server would. */
  failDiscover: number;
  /** The next N `ping` requests have their connection destroyed before any reply byte. */
  dropPings: number;
  /** When set, tools/list leaves the agent tool out (as if it were listed on a later page). */
  hideAgentTool: boolean;
  /** When set, every status poll answers with this status instead of the run's own. */
  statusOverride?: string | undefined;
  /** A run completes on its N-th status poll (0 = only when complete() is called). */
  completeAfterPolls: number;
  /** Awaited on every status poll, after the poll was counted and before the reply is sent. */
  onStatusPoll?: (run: FakeRun) => void | Promise<void>;
  complete(runId: string): void;
  close(): Promise<void>;
}

function sse(res: ServerResponse, message: unknown): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.write(': keep-alive\n\n');
  res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}

function toolResult(structured: Record<string, unknown>): Record<string, unknown> {
  return { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured };
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export async function fakeSnowflake(opts: { completeAfterPolls?: number } = {}): Promise<FakeSnowflake> {
  let thread = 9000;
  const state: Omit<FakeSnowflake, 'url' | 'close' | 'complete'> = {
    agentStarts: [], runs: new Map(), initializeVersions: [], unauthorized: 0, dropStartReplies: 0,
    rejectStarts: 0, rejectWith: 'tool', rejectedStarts: 0, startsWithoutRunId: 0, emptyErrorStarts: 0, startsWithoutText: 0,
    dropRequests: 0, failDiscover: 0, dropPings: 0, hideAgentTool: false, startDelayMs: 0,
    completeAfterPolls: opts.completeAfterPolls ?? 0,
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) { state.unauthorized++; res.writeHead(401).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return; }
    const msg = await body(req) as { id?: number | string; method?: string; params?: Record<string, unknown> };
    if (state.dropRequests > 0) { state.dropRequests -= 1; req.socket.destroy(); return; }
    if (msg.method === 'server/discover' && state.failDiscover > 0) { state.failDiscover -= 1; res.writeHead(503).end('upstream connect error'); return; }
    if (msg.method === 'ping' && state.dropPings > 0) { state.dropPings -= 1; req.socket.destroy(); return; }
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    const reply = (result: unknown) => sse(res, { jsonrpc: '2.0', id: msg.id, result });
    const fail = (code: number, message: string) => sse(res, { jsonrpc: '2.0', id: msg.id, error: { code, message } });
    const params = msg.params ?? {};
    switch (msg.method) {
      case 'initialize': {
        const requested = String(params['protocolVersion'] ?? '');
        state.initializeVersions.push(requested);
        reply({
          protocolVersion: '2025-11-25',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'snowflake-managed-mcp-stand-in', version: '1.0.0' },
          instructions: 'One Cortex Agent tool; background runs are polled with the supplementary tools.',
        });
        return;
      }
      case 'ping': reply({}); return;
      case 'tools/list': {
        const text = { type: 'object', properties: { text: { type: 'string' }, background: { type: 'boolean' }, thread_id: { type: 'string' }, parent_message_id: { type: 'string' } }, required: ['text'] };
        reply({ tools: [
          ...state.hideAgentTool ? [] : [{ name: FAKE_AGENT_TOOL, title: 'Sponsor wage agent', description: 'Answers questions over the LCA semantic view.', inputSchema: text, annotations: { readOnlyHint: true, openWorldHint: false } }],
          // Like the managed server on 2025-11-25: the generated run-management tools are listed after the agent.
          ...['ASYNC_AGENT_RUN_STATUS', 'AGENT_RUN_RESULT', 'ASYNC_AGENT_RUN_CANCEL'].map(name => ({ name, description: `Background run: ${name}`, inputSchema: { type: 'object', properties: { run_id: { type: 'string' } }, required: ['run_id'] } })),
        ] });
        return;
      }
      case 'tools/call': {
        const name = String(params['name'] ?? '');
        const args = (params['arguments'] ?? {}) as Record<string, unknown>;
        if (name === FAKE_AGENT_TOOL) {
          if (args['background'] !== true) { fail(-32602, 'this stand-in only serves background runs'); return; }
          if (state.rejectStarts > 0) {
            state.rejectStarts -= 1; state.rejectedStarts += 1;
            const why = 'Warehouse HOLDFAST_WH is suspended by resource monitor HOLDFAST_RM';
            if (state.rejectWith === 'rpc') fail(-32603, why);
            else reply({ content: [{ type: 'text', text: why }], isError: true });
            return;
          }
          if (state.emptyErrorStarts > 0) { state.emptyErrorStarts -= 1; state.rejectedStarts += 1; reply({ content: [], isError: true }); return; }
          thread += 1;
          const run: FakeRun = { runId: `${thread}-1`, threadId: String(thread), text: String(args['text'] ?? ''), status: 'in_progress', statusPolls: 0, resultReads: 0 };
          state.agentStarts.push(run);
          state.runs.set(run.runId, run);
          if (state.startDelayMs > 0) await new Promise(resolve => setTimeout(resolve, state.startDelayMs));
          if (state.dropStartReplies > 0) { state.dropStartReplies -= 1; req.socket.destroy(); return; }
          if (state.startsWithoutText > 0) { state.startsWithoutText -= 1; reply({ content: [], structuredContent: { run_id: run.runId, thread_id: run.threadId, status: 'in_progress' } }); return; }
          if (state.startsWithoutRunId > 0) { state.startsWithoutRunId -= 1; reply(toolResult({ thread_id: run.threadId, status: 'in_progress' })); return; }
          reply(toolResult({ run_id: run.runId, thread_id: run.threadId, status: 'in_progress', next_step: 'ASYNC_AGENT_RUN_STATUS' }));
          return;
        }
        const run = state.runs.get(String(args['run_id'] ?? ''));
        if (!run) { reply({ content: [{ type: 'text', text: 'run not found' }], isError: true }); return; }
        if (name === 'ASYNC_AGENT_RUN_STATUS') {
          run.statusPolls += 1;
          if (state.completeAfterPolls > 0 && run.status === 'in_progress' && run.statusPolls >= state.completeAfterPolls) run.status = 'completed';
          await state.onStatusPoll?.(run);
          if (state.statusOverride !== undefined) { reply(toolResult({ run_id: run.runId, status: state.statusOverride })); return; }
          reply(toolResult({ run_id: run.runId, status: run.status, next_step: run.status === 'completed' ? 'AGENT_RUN_RESULT' : 'ASYNC_AGENT_RUN_STATUS' }));
          return;
        }
        if (name === 'AGENT_RUN_RESULT') {
          if (run.status !== 'completed') { reply({ content: [{ type: 'text', text: 'run not completed' }], isError: true }); return; }
          run.resultReads += 1;
          reply(toolResult({ run_id: run.runId, thread_id: run.threadId, message_id: '2', role: 'assistant', content: [{ type: 'text', text: `answer to: ${run.text}` }] }));
          return;
        }
        if (name === 'ASYNC_AGENT_RUN_CANCEL') { run.status = 'cancelled'; reply(toolResult({ run_id: run.runId, status: 'cancelled' })); return; }
        fail(-32602, `unknown tool ${name}`);
        return;
      }
      default: fail(-32601, `method not found: ${String(msg.method)}`);
    }
  };

  const node: Server = createServer((req, res) => { void handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  const address = node.address();
  if (!address || typeof address === 'string') throw new Error('LISTEN_FAILED');
  const fake: FakeSnowflake = Object.assign(state, {
    url: `http://127.0.0.1:${address.port}/api/v2/databases/HOLDFAST_B42/schemas/PUBLIC/mcp-servers/holdfast_lca_mcp`,
    complete(runId: string) { const run = state.runs.get(runId); if (run && run.status === 'in_progress') run.status = 'completed'; },
    async close() { node.closeAllConnections(); await new Promise<void>(resolve => node.close(() => resolve())); },
  });
  return fake;
}
