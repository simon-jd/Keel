// Child process for the Snowflake SIGKILL tests (local stand-in or real account): one background run.
// stdout: "POLL <status> <n>" after every status poll, then "RESULT <json>".
import { McpClientPool } from 'mcp-common/clientPool';
import { runInBackground } from '../snowflake/backgroundRun.js';
import { patFile, snowflakeServer } from '../snowflake/server.js';

const env = process.env;
const need = (name: string): string => { const value = env[name]; if (!value) throw new Error(`missing ${name}`); return value; };

const pool = new McpClientPool();
try {
  const token = env['SF_TOKEN_FILE'] ? patFile(env['SF_TOKEN_FILE']) : async () => need('SF_TOKEN');
  await pool.connect(snowflakeServer({ url: need('SF_URL'), token }));
  const result = await runInBackground({
    url: need('SF_DB_URL'), pool, server: 'snowflake', runId: need('SF_RUN_ID'), callId: need('SF_CALL_ID'),
    agentTool: need('SF_AGENT_TOOL'), text: need('SF_TEXT'), signal: new AbortController().signal, pollMs: Number(env['SF_POLL_MS'] ?? 50),
    onPoll: (status, polls) => { process.stdout.write(`POLL ${status} ${polls}\n`); },
  });
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
} finally {
  await pool.close();
}
