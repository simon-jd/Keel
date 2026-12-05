// Minimal Snowflake SQL API client (POST /api/v2/statements) for the real-account checks: query history, metering and
// suspending the warehouse. Authenticates with the same programmatic access token as the MCP server; the token never
// appears in an error message.
export interface SqlTarget { account: string; role: string; warehouse: string; database: string; schema: string; token: () => Promise<string> }

export function accountHost(account: string): string {
  const host = account.trim().toLowerCase().replaceAll('_', '-');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) throw new Error('SNOWFLAKE_ACCOUNT_INVALID');
  return `https://${host}.snowflakecomputing.com`;
}

export async function sqlRows(target: SqlTarget, statement: string, signal?: AbortSignal): Promise<string[][]> {
  const response = await fetch(`${accountHost(target.account)}/api/v2/statements?requestId=${crypto.randomUUID()}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${await target.token()}`,
      'X-Snowflake-Authorization-Token-Type': 'PROGRAMMATIC_ACCESS_TOKEN',
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ statement, timeout: 120, role: target.role, warehouse: target.warehouse, database: target.database, schema: target.schema }),
    signal: signal ?? AbortSignal.timeout(150_000),
  });
  const body = await response.json().catch(() => ({})) as { data?: string[][]; code?: string; message?: string };
  if (!response.ok || !Array.isArray(body.data)) throw new Error(`SNOWFLAKE_SQL_FAILED ${response.status} ${String(body.code ?? '')} ${String(body.message ?? '').slice(0, 200)}`);
  return body.data;
}

/** Distinct Cortex Agent runs in a window: every agent run tags its queries `cortex-agent-<uuid>` (one at least). */
export async function agentRunTags(target: SqlTarget, fromIso: string, toIso: string): Promise<string[]> {
  for (const t of [fromIso, toIso]) if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(t)) throw new Error('TIME_INVALID');
  const rows = await sqlRows(target, `SELECT DISTINCT QUERY_TAG FROM TABLE(${target.database}.INFORMATION_SCHEMA.QUERY_HISTORY(
      END_TIME_RANGE_START => '${fromIso}'::TIMESTAMP_LTZ, RESULT_LIMIT => 10000))
    WHERE QUERY_TAG LIKE 'cortex-agent-%' AND START_TIME >= '${fromIso}'::TIMESTAMP_LTZ AND START_TIME <= '${toIso}'::TIMESTAMP_LTZ
    ORDER BY 1`);
  return rows.map(row => String(row[0]));
}
