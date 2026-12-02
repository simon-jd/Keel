import { readFileSync } from 'node:fs';
import type { ServerConfig } from 'mcp-common/clientPool';

type Spec = { command: string; args: string[]; env: string[] };
const spec = (JSON.parse(readFileSync(new URL('./servers.json', import.meta.url), 'utf8')) as { lakebridge: Spec }).lakebridge;
export type LbEnv = { LB_BRIDGE_URL: string; LB_DATASET_ID: string; LB_AGENT_TOKEN: string };

/** The MCP child gets exactly the three LakeBridge variables, PYTHONDONTWRITEBYTECODE, the caller's process tag and an
 * optional test mark (the SDK adds HOME, LOGNAME, PATH, SHELL, TERM, USER). No human token, no DSN. It exits on stdin EOF. */
export function childEnv(env: LbEnv, extra?: { mark?: string }): Record<string, string> {
  const out: Record<string, string> = { PYTHONDONTWRITEBYTECODE: '1' };
  for (const name of spec.env) {
    const value = env[name as keyof LbEnv];
    if (typeof value !== 'string' || value === '') throw new Error('LAKEBRIDGE_ENV_MISSING');
    out[name] = value;
  }
  const tag = process.env['HOLDFAST_PROC_TAG'];
  if (tag) out['HOLDFAST_PROC_TAG'] = tag;
  if (extra?.mark) out['HOLDFAST_LB_MCP_MARK'] = extra.mark;
  return out;
}

export function dataServer(root: string, env: LbEnv, extra?: { mark?: string }): ServerConfig {
  return { name: 'lakebridge', transport: { kind: 'stdio', command: `${root.replace(/\/+$/, '')}/${spec.command}`, args: [...spec.args], env: childEnv(env, extra) } };
}
