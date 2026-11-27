/** Private CPU benchmark host bridge. Every invocation is a fresh process; state is
 * atomically persisted before any original tool handler can execute. No argument logging. */
import { readFileSync, writeFileSync, renameSync, existsSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { dirname } from 'node:path';
import { hash } from '../../runtime/src/actions.js';
import type { Approval, SecurityState } from '../../runtime/src/types.js';
import { createHostGuard, type HostConfig } from '../../hooks/src/builtin/guard.js';
import type { ProvenanceState } from './provenance.js';
type State = { version: 1; configHash: string; security: SecurityState; seq: number; pending: Approval[]; values?: ProvenanceState };
try {
  const [configPath, statePath] = process.argv.slice(2);
  if (!configPath || !statePath) throw Error();
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as HostConfig;
  if (!config.tenantId || !config.runId || !Array.isArray(config.capabilities) || !config.tools) throw Error();
  const { approvals: _approvals, ...identity } = config;
  const configHash = hash(identity);
  const input = JSON.parse(readFileSync(0, 'utf8')) as { op: string; tool?: string; args?: unknown; result?: unknown };
  const existing = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) as State : undefined;
  if (!existing && input.op !== 'init') throw Error();
  if (existing && (existing.version !== 1 || existing.configHash !== configHash || !Number.isSafeInteger(existing.seq) || existing.seq < 0 || !Array.isArray(existing.pending))) throw Error();
  if (input.op === 'init' && existing && existing.pending.length) throw Error();
  const host = createHostGuard(config, existing ? { security: existing.security, seq: existing.seq, pending: existing.pending, ...(existing.values ? { values: existing.values } : {}) } : undefined);
  if (!host.validate()) throw Error();
  let decision = 'allow';
  let binding: Approval | undefined;
  if (input.op === 'preflight') decision = host.preflight(input.tool ?? '');
  else if (input.op === 'dispatch') {
    const out = host.dispatch(input.tool ?? '', input.args);
    decision = out.decision;
    binding = out.binding;
  } else if (input.op === 'observe') decision = host.observe(input.tool ?? '', input.args, input.result);
  else if (input.op !== 'init') throw Error();
  const snap = host.snapshot();
  const state: State = { version: 1, configHash, security: snap.security, seq: snap.seq, pending: snap.pending, ...(snap.values ? { values: snap.values } : {}) };
  const temporary = statePath + '.' + process.pid + '.tmp';
  const file = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(file, JSON.stringify(state)); fsyncSync(file); } finally { closeSync(file); }
  renameSync(temporary, statePath);
  const directory = openSync(dirname(statePath), 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
  process.stdout.write(JSON.stringify({ decision, ...(binding ? { binding } : {}) }));
} catch { process.stdout.write('{"decision":"deny","error":"HOST_GUARD_FAILED"}'); process.exitCode = 1; }
