import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createGuard } from '../../guard/src/policy.js';
import { ApprovalAuthority } from '../../mcp-servers/common/src/approval.js';
import { McpClientPool } from '../../mcp-servers/common/src/clientPool.js';
import { ActionJournal } from '../../mcp-servers/common/src/journal.js';
import { startServer } from '../../mcp-servers/common/src/server.js';
import { authConfig, database as mcpDatabase, jwt } from '../../mcp-servers/common/test/helpers.js';
import { hash } from '../src/actions.js';
import { runAgent } from '../src/loop.js';
import type { Approval } from '../src/types.js';
import { database, scripted } from './helpers.js';

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); });
afterAll(async () => { await db?.client.end(); await db?.container.stop(); });

const schema = z.object({ text: z.string() }).strict();
const task = { tenantId: 'tenant-a', input: 'synthetic trusted instruction', model: 'fixture', capabilities: ['fixture.post_message'] };
const args = { text: 'trusted initial action' };

function modelCall(name: string) {
  return scripted([{ toolCalls: [{ id: randomUUID(), name, args }] }, { text: 'done' }]);
}

/**
 * createHarness accepts a scripted model, but its deps carry neither security nor approvals.
 * An external side-effect tool then stops at NEEDS_APPROVAL before tool.run, so a missing
 * proof would not fail that run. runAgent is the loop that records a policy authorization.
 */
async function approvedPool() {
  const mdb = await mcpDatabase();
  const key = randomBytes(32);
  let effects = 0;
  const journal = new ActionJournal(mdb.pool, mdb.cipher);
  const server = await startServer({
    name: 'fixture', port: 0, auth: authConfig, approvalKey: key, journal,
    tools: [{ name: 'post_message', schema, scopes: [], write: true, async execute() { effects++; return { id: 'fixture' }; } }],
  });
  const approvals: Approval[] = [];
  const pool = new McpClientPool();
  await pool.connect({
    name: 'fixture',
    transport: { kind: 'http', url: server.url, bearer: async () => jwt(server.url) },
    approval: { tenantId: task.tenantId, authority: new ApprovalAuthority(key, server.url), approvals: () => approvals },
  });
  const tool = (await pool.tools()).find(item => item.name === 'fixture.post_message');
  if (!tool?.lookup) throw new Error('missing tool');
  return {
    mdb, journal, pool, tool, approvals,
    effects: () => effects,
    async close() { await pool.close(); await server.close(); await mdb.close(); },
  };
}

async function policyRecord(journal: ActionJournal, mdb: Awaited<ReturnType<typeof mcpDatabase>>) {
  const rows = await mdb.pool.query<{ action_key: string }>('SELECT action_key FROM mcp_actions');
  const key = rows.rows[0]?.action_key;
  if (!key) throw new Error('missing action');
  const record = await journal.read(task.tenantId, key);
  if (!record) throw new Error('missing record');
  return record;
}

test('loop mode runs a pool write once with the policy authorization', async () => {
  const fixture = await approvedPool();
  try {
    const gated = createGuard();
    const held = await runAgent(randomUUID(), task, {
      store: db.store, tools: [fixture.tool], model: modelCall(fixture.tool.name), security: gated,
    });
    expect(held).toMatchObject({ status: 'NEEDS_APPROVAL' });
    expect(fixture.effects()).toBe(0);
    const security = createGuard({ allowUntainted: [fixture.tool.name] });
    const done = await runAgent(randomUUID(), task, {
      store: db.store, tools: [fixture.tool], model: modelCall(fixture.tool.name), security,
    });
    expect(done).toMatchObject({ status: 'DONE' });
    expect(fixture.effects()).toBe(1);
    const record = await policyRecord(fixture.journal, fixture.mdb);
    expect(record.authorization).toEqual({ source: 'policy', policyHash: security.policyHash });
  } finally {
    await fixture.close();
  }
}, 120_000);

test('an approved pool write replayed with the same actionKey does not execute twice', async () => {
  const fixture = await approvedPool();
  try {
    const id = randomUUID();
    const security = createGuard({ allowUntainted: [fixture.tool.name] });
    const deps = { store: db.store, tools: [fixture.tool], model: modelCall(fixture.tool.name), security };
    expect(await runAgent(id, task, deps)).toMatchObject({ status: 'DONE' });
    expect(await runAgent(id, task, deps)).toMatchObject({ status: 'DONE' });
    expect(fixture.effects()).toBe(1);
    const record = await policyRecord(fixture.journal, fixture.mdb);
    fixture.approvals.push(record.binding);
    expect(await fixture.tool.run(args, { ...record.binding, signal: AbortSignal.timeout(10_000) })).toEqual({ id: 'fixture' });
    expect(fixture.effects()).toBe(1);
  } finally {
    await fixture.close();
  }
}, 120_000);

test('pool lookup reports done and absent', async () => {
  const fixture = await approvedPool();
  const stdio = new McpClientPool();
  try {
    const security = createGuard({ allowUntainted: [fixture.tool.name] });
    expect(await runAgent(randomUUID(), task, {
      store: db.store, tools: [fixture.tool], model: modelCall(fixture.tool.name), security,
    })).toMatchObject({ status: 'DONE' });
    const record = await policyRecord(fixture.journal, fixture.mdb);
    const lookup = fixture.tool.lookup;
    if (!lookup) throw new Error('missing lookup');
    expect(await lookup(record.binding.actionKey)).toBe('done');
    expect(await lookup('c'.repeat(64))).toBe('absent');
    await stdio.connect({
      name: 'stdio',
      transport: {
        kind: 'stdio',
        command: process.execPath,
        args: [fileURLToPath(new URL('../../mcp-servers/common/test/stdio-fixture.mjs', import.meta.url))],
        env: { HOLDFAST_STDIO_MARK: 'stdio-mark', PATH: process.env.PATH ?? '' },
      },
      approval: { tenantId: task.tenantId, authority: new ApprovalAuthority(randomBytes(32), 'http://127.0.0.1/mcp'), approvals: () => [] },
    });
    const echoed = (await stdio.tools())[0];
    expect(echoed?.name).toBe('stdio.echo_note');
    expect(echoed?.lookup).toBeUndefined();
  } finally {
    await stdio.close().catch(() => undefined);
    await fixture.close();
  }
}, 120_000);

test('a pool write binding mismatch sends no tools/call', async () => {
  const fixture = await approvedPool();
  const original = globalThis.fetch;
  let toolCalls = 0;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof init?.body === 'string' && init.body.includes('"tools/call"')) toolCalls += 1;
    return original(input, init);
  }) as typeof fetch;
  try {
    const security = createGuard({ allowUntainted: [fixture.tool.name] });
    expect(await runAgent(randomUUID(), task, {
      store: db.store, tools: [fixture.tool], model: modelCall(fixture.tool.name), security,
    })).toMatchObject({ status: 'DONE' });
    expect(fixture.effects()).toBe(1);
    expect(toolCalls).toBeGreaterThan(0);
    const seen = toolCalls;
    const base = { runId: randomUUID(), tool: fixture.tool.name, actionKey: 'a'.repeat(64), signal: AbortSignal.timeout(10_000) };
    await expect(fixture.tool.run(args, { ...base, tenantId: 'tenant-b', argsHash: hash(args) })).rejects.toThrow(/^BINDING_MISMATCH$/);
    await expect(fixture.tool.run(args, { ...base, tenantId: task.tenantId, argsHash: 'b'.repeat(64) })).rejects.toThrow(/^BINDING_MISMATCH$/);
    expect(toolCalls).toBe(seen);
    expect(fixture.effects()).toBe(1);
  } finally {
    globalThis.fetch = original;
    await fixture.close();
  }
}, 120_000);
