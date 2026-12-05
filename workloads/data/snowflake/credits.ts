// Credit use of the B4.2 sample, read once ACCOUNT_USAGE has caught up (agents up to 1 h, metering up to 3 h).
// usage: tsx snowflake/credits.ts <snowflake-sample.json>     (writes snowflake-credits.json next to it)
// Reads HOLDFAST_SNOWFLAKE_ACCOUNT and HOLDFAST_SNOWFLAKE_PAT_FILE like the real tests.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { patFile } from './server.js';
import { sqlRows, type SqlTarget } from './sqlApi.js';

const env = process.env;
const samplePath = process.argv[2];
if (!samplePath) throw new Error('usage: credits.ts <snowflake-sample.json>');
const sample = JSON.parse(readFileSync(samplePath, 'utf8')) as { window: { start: string; end: string }; database: string; rows: unknown[] };
const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
if (!iso.test(sample.window.start) || !iso.test(sample.window.end)) throw new Error('TIME_INVALID');
const target: SqlTarget = {
  account: env['HOLDFAST_SNOWFLAKE_ACCOUNT'] ?? '', role: env['HOLDFAST_SNOWFLAKE_ROLE'] ?? 'HOLDFAST_ROLE',
  warehouse: env['HOLDFAST_SNOWFLAKE_WAREHOUSE'] ?? 'HOLDFAST_WH', database: sample.database, schema: env['HOLDFAST_SNOWFLAKE_SCHEMA'] ?? 'PUBLIC',
  token: patFile(env['HOLDFAST_SNOWFLAKE_PAT_FILE'] ?? ''),
};
/** The SQL API returns TIMESTAMP_LTZ as epoch seconds ("1796444011.465000"). */
const isoTime = (value: string | undefined): string | null => (value && /^\d+(\.\d+)?$/.test(value) ? new Date(Number(value) * 1000).toISOString() : value ?? null);
const from = `'${sample.window.start}'::TIMESTAMP_LTZ`;
const to = `'${sample.window.end}'::TIMESTAMP_LTZ`;

const agents = await sqlRows(target, `SELECT COUNT(DISTINCT REQUEST_ID), COALESCE(SUM(TOKEN_CREDITS), 0), MIN(START_TIME), MAX(END_TIME)
  FROM SNOWFLAKE.ACCOUNT_USAGE.CORTEX_AGENT_USAGE_HISTORY
  WHERE AGENT_DATABASE_NAME = '${target.database}' AND START_TIME >= ${from} AND START_TIME <= DATEADD('minute', 5, ${to})`);
// Warehouse metering is hourly: take the hours that overlap the sample window.
const warehouse = await sqlRows(target, `SELECT COALESCE(SUM(CREDITS_USED), 0), COUNT(*)
  FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY
  WHERE WAREHOUSE_NAME = '${target.warehouse}' AND END_TIME > ${from} AND START_TIME < ${to}`);
const account = await sqlRows(target, `SELECT SERVICE_TYPE, SUM(CREDITS_USED) FROM SNOWFLAKE.ACCOUNT_USAGE.METERING_HISTORY GROUP BY 1 ORDER BY 1`);
const agentTotal = await sqlRows(target, `SELECT COALESCE(SUM(TOKEN_CREDITS), 0), COUNT(DISTINCT REQUEST_ID) FROM SNOWFLAKE.ACCOUNT_USAGE.CORTEX_AGENT_USAGE_HISTORY`);
await sqlRows(target, `ALTER WAREHOUSE ${target.warehouse} SUSPEND`).catch(() => undefined);

const out = {
  what: 'Credits of the B4.2 sample window from SNOWFLAKE.ACCOUNT_USAGE',
  read_at: new Date().toISOString(),
  window: sample.window,
  questions: sample.rows.length,
  agent: { requests: Number(agents[0]?.[0] ?? 0), token_credits: Number(agents[0]?.[1] ?? 0), first_start: isoTime(agents[0]?.[2]), last_end: isoTime(agents[0]?.[3]),
    source: 'CORTEX_AGENT_USAGE_HISTORY (requests and token credits in the window, agent database filter)' },
  warehouse: { credits: Number(warehouse[0]?.[0] ?? 0), metering_hours: Number(warehouse[0]?.[1] ?? 0),
    source: 'WAREHOUSE_METERING_HISTORY (hourly rows overlapping the window; includes other statements in those hours)' },
  account_totals: { metering_by_service: account.map(([service, credits]) => ({ service, credits: Number(credits) })),
    agent_token_credits: Number(agentTotal[0]?.[0] ?? 0), agent_requests: Number(agentTotal[0]?.[1] ?? 0) },
};
writeFileSync(join(dirname(samplePath), 'snowflake-credits.json'), JSON.stringify(out, null, 2) + '\n');
process.stdout.write(JSON.stringify(out, null, 2) + '\n');
