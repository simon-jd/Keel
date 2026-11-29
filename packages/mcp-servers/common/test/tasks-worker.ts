import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeSync } from 'node:fs';
import { Pool } from 'pg';
import { z } from 'zod';
import { TokenCipher } from 'oauth';
import { ApprovalAuthority } from 'mcp-common/approval';
import { McpClientPool } from 'mcp-common/clientPool';
import { ActionJournal } from 'mcp-common/journal';
import { startServer } from 'mcp-common/server';
import { bindTaskClient, callToolAsTask } from 'mcp-common/tasks/client';
import { createTaskServer, type TaskEffectContext, type TaskToolSpec } from 'mcp-common/tasks/server';
import { executeRerunChecks, githubTaskTools, type GithubConfig } from '../../github/src/index.js';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`MISSING ${name}`);
  return value;
}

async function main(): Promise<void> {
  const role = required('HOLDFAST_TASK_ROLE');
  const databaseUrl = required('HOLDFAST_TASK_DATABASE_URL');
  const pool = new Pool({ connectionString: databaseUrl, connectionTimeoutMillis: 3000, max: 4 });
  pool.on('error', () => undefined);
  const cipher = await TokenCipher.fromKeyFile(required('HOLDFAST_TASK_KEY_FILE'));
  const approvalKey = readFileSync(required('HOLDFAST_TASK_APPROVAL_KEY'));
  if (role === 'server') {
    const publicKey = createPublicKey(readFileSync(required('HOLDFAST_TASK_PUBLIC_KEY')));
    const appKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const journal = new ActionJournal(pool, cipher, 3000);
    const tasks = createTaskServer({ pool, cipher, journal, serverName: 'github' });
    const githubConfig: GithubConfig = {
      appId: '42', privateKey: appKeys.privateKey, timeoutMs: 5000, apiBase: required('HOLDFAST_FIXTURE_URL'),
      tenants: { 'tenant-a': { installationId: 123, repositories: ['fixture/repo', 'fixture/ghost'] } },
    };
    const extra = extraTools(tasks, githubConfig);
    const server = await startServer({
      name: 'github', port: 0, approvalKey, journal,
      auth: { issuer: 'https://fixture-as.example', publicKey, subjects: { 'subject-a': 'tenant-a', 'subject-b': 'tenant-b' } },
      tools: [],
      taskTools: [...githubTaskTools(githubConfig, tasks), ...extra],
    });
    writeSync(1, `LISTENING ${server.url}\n`);
    await new Promise<void>(() => {});
    return;
  }
  const url = required('HOLDFAST_SERVER_URL');
  const authority = new ApprovalAuthority(approvalKey, url);
  const approvals = await loadApprovals(pool);
  const mcp = new McpClientPool();
  await mcp.connect({
    name: 'github',
    transport: { kind: 'http', url, bearer: async () => required('HOLDFAST_BEARER') },
    approval: { tenantId: 'tenant-a', authority, approvals: () => approvals },
  });
  bindTaskClient({ pool });
  try {
    const result = await callToolAsTask(
      mcp, required('HOLDFAST_RUN_ID'), required('HOLDFAST_CALL_ID'), required('HOLDFAST_TOOL'),
      JSON.parse(required('HOLDFAST_ARGS')) as unknown, AbortSignal.timeout(20000),
    );
    writeSync(1, `RESULT ${JSON.stringify(result)}\n`);
  } catch (error) {
    writeSync(1, `ERROR ${error instanceof Error ? error.message : 'ERROR'}\n`);
    process.exitCode = 1;
  } finally {
    await mcp.close();
    await pool.end();
  }
}

async function loadApprovals(pool: Pool) {
  const rows = await pool.query<{ action_key: string; run_id: string; tool: string; args_hash: string }>(
    `SELECT action_key, run_id, tool, args_hash FROM actions`,
  );
  return rows.rows.map((row) => ({
    tenantId: 'tenant-a', runId: row.run_id, tool: row.tool, actionKey: row.action_key, argsHash: row.args_hash,
  }));
}

function extraTools(tasks: ReturnType<typeof createTaskServer>, githubConfig: GithubConfig): TaskToolSpec[] {
  return [
    {
      name: 'ask_note', description: 'Asks for a note.', schema: z.object({}).strict(), scopes: ['checks:read'], sideEffect: true, server: tasks,
      ttlMs: () => 60_000, pollIntervalMs: 500,
      run: async (_args, ctx) => {
        const input = await ctx.requestInput({ note: {} });
        const note = input['note'];
        const text = note && typeof note === 'object' && 'text' in note ? (note as { text: unknown }).text : note;
        return { note: text };
      },
    },
    {
      name: 'note_rerun', description: 'Asks for a note, then reruns checks.', schema: z.object({ owner: z.string(), repo: z.string(), ref: z.string() }).strict(),
      scopes: ['checks:write'], sideEffect: true, server: tasks, ttlMs: () => 180_000, pollIntervalMs: 500,
      run: async (args, ctx) => {
        await ctx.requestInput({ note: {} });
        return executeRerunChecks(githubConfig, args, ctx as TaskEffectContext);
      },
    },
    {
      name: 'linger', description: 'Stays working.', schema: z.object({}).strict(), scopes: ['checks:read'], sideEffect: false, server: tasks,
      ttlMs: () => 60_000, pollIntervalMs: 500,
      run: () => new Promise(() => {}),
    },
  ];
}

void main().catch((error: unknown) => {
  writeSync(2, `${error instanceof Error ? error.message : 'ERROR'}\n`);
  process.exitCode = 1;
});
