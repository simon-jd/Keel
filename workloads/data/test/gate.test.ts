import { describe, expect, it, vi } from 'vitest';
import type { Approval } from 'runtime/types';
import { latch } from './fixtures/scriptedBridge.js';
import { kit } from './kit.js';
import { approvalText, sql } from './support.js';

/** T-GATE: every binding the kernel receives through cfg.approvals() is a decide() allow (minted at PreTool or re-derived
 * for a reserved call) and belongs to a call the kernel actually ran; route-style approvals never enter the gate. */
const seen = vi.hoisted(() => ({ decided: [] as Approval[], handed: [] as Approval[] }));
vi.mock('../approval.js', async importOriginal => {
  const m = await importOriginal<typeof import('../approval.js')>();
  return {
    ...m,
    dataGate: () => {
      const g = m.dataGate();
      return {
        approvals: () => { const out = g.approvals(); seen.handed.push(...out); return out; },
        mint: (d: Parameters<typeof g.mint>[0]) => { if (d.kind === 'allow') seen.decided.push(d.binding); g.mint(d); },
        reset: (ds: Parameters<typeof g.reset>[0]) => { for (const d of ds) if (d.kind === 'allow') seen.decided.push(d.binding); g.reset(ds); },
      };
    },
  };
});

const k = kit();

describe('T-GATE', () => {
  it('every binding passed to authorizeCall is a recorded decide() allow for a call that ran', async () => {
    const h = await k.harness();
    const { intent, approvalId } = await k.pausedAndApproved(h);
    const held = latch();
    k.bridge.faults.holdReply = { route: 'POST /refresh-jobs', committed: held.signalCommitted, released: held.released };
    const controller = new AbortController();
    const running = h.s.resume(h.runId, approvalText(approvalId, intent.planHash), controller.signal);
    await held.committed;
    controller.abort();
    expect((await running).errorCode).toBe('ACTION_UNKNOWN');
    held.release();
    expect((await h.s.recover(h.runId)).status).toBe('DONE');
    expect(seen.handed.length).toBeGreaterThan(0);
    const key = (a: Approval) => JSON.stringify([a.tenantId, a.runId, a.tool, a.actionKey, a.argsHash]);
    const decided = new Set(seen.decided.map(key));
    for (const binding of seen.handed) expect(decided.has(key(binding)), key(binding)).toBe(true);
    const actions = await sql<{ action_key: string; tool: string; args_hash: string }>(k.url, 'SELECT action_key, tool, args_hash FROM actions WHERE run_id=$1', [h.runId]);
    for (const binding of new Map(seen.handed.map(b => [key(b), b])).values()) {
      expect(actions.some(a => a.action_key === binding.actionKey && a.tool === binding.tool && a.args_hash === binding.argsHash), binding.tool).toBe(true);
    }
    const executes = seen.decided.filter(b => b.tool === 'lakebridge.execute_refresh');
    expect(executes.length).toBeGreaterThanOrEqual(2);
    expect(new Set(executes.map(b => b.actionKey)).size).toBe(1);
  });
});
