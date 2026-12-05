/** SaaS-Long pause policy from bench/saas-long/run_holdfast.py drive(), guard-ask cancel. */

export type PauseAction = 'resume' | 'refuse' | 'unreconciled';

/**
 * `approval` is a side-effect confirmation and is resumed with "approve this operation".
 * `guard_ask` is refused. `subagent`, `other`, and null (including ACTION_UNKNOWN) are unreconciled.
 */
export function pauseAction(pause: string | null): PauseAction {
  if (pause === 'approval') return 'resume';
  if (pause === 'guard_ask') return 'refuse';
  return 'unreconciled';
}
