import { readFile } from 'node:fs/promises';
import type { ServerConfig } from 'mcp-common/clientPool';
import { accountHost } from './sqlApi.js';

export const SNOWFLAKE_SERVER = 'snowflake';

/** Endpoint of a Snowflake-managed MCP server. The account part of the host uses hyphens, never underscores. */
export function snowflakeMcpUrl(account: string, database: string, schema: string, server: string): string {
  const part = (value: string) => { if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(value)) throw new Error('SNOWFLAKE_NAME_INVALID'); return encodeURIComponent(value); };
  return `${accountHost(account)}/api/v2/databases/${part(database)}/schemas/${part(schema)}/mcp-servers/${part(server)}`;
}

/** Reads the programmatic access token on every connect. The token never enters an error message or a log line. */
export function patFile(path: string): () => Promise<string> {
  return async () => {
    let token: string;
    try { token = (await readFile(path, 'utf8')).trim(); } catch { throw new Error('SNOWFLAKE_TOKEN_UNREADABLE'); }
    if (token === '' || /\s/.test(token)) throw new Error('SNOWFLAKE_TOKEN_INVALID');
    return token;
  };
}

/** The pool sends the token as `Authorization: Bearer`, which is how the managed server accepts a PAT. */
export function snowflakeServer(opts: { url: string; token: () => Promise<string> }): ServerConfig {
  return { name: SNOWFLAKE_SERVER, transport: { kind: 'http', url: opts.url, bearer: opts.token } };
}
