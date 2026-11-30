import { writeSync } from 'node:fs';

export type ReconcileFailpoint =
  'after_paid_reservation' | 'after_pending_commit' | 'after_attempt_reserved' | 'before_manual_commit' |
  'after_reply_before_succeeded' | 'after_tool_step_commit' | 'after_paid_handoff' | 'before_paid_close_commit';

export function reconcileFailpoint(name: ReconcileFailpoint, line?: string): void {
  if (process.env.HOLDFAST_FAILPOINT !== name) return;
  writeSync(1, JSON.stringify({ failpoint: name, pid: process.pid, observation: line }) + '\n');
  process.kill(process.pid, 'SIGKILL');
}
