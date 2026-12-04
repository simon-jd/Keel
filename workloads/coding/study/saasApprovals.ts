import { setTimeout as delay } from 'node:timers/promises';
import {
  approvalRoundBound, retryBusy, settleApprovals, type ApprovalBudget, type ResumeReply,
} from './approvalLoop.js';
import { pauseAction, type PauseAction } from './saasPolicy.js';

export interface SaasView {
  status: string;
}

export interface SaasPause {
  pause: string | null;
  action: PauseAction;
}

export type SaasDecision = 'refused' | 'unreconciled' | null;

export interface SaasApprovalHooks {
  budget: ApprovalBudget;
  sigterm: () => boolean;
  view: SaasView;
  readView: () => Promise<SaasView>;
  describePause: () => Promise<string | null>;
  resume: () => Promise<ResumeReply>;
  cancel: () => Promise<ResumeReply>;
  pauses: SaasPause[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  maxBusyMs?: number;
}

function isTerminal(status: string): boolean {
  return status === 'DONE' || status === 'FAILED' || status === 'BUDGET_EXCEEDED' || status === 'CANCELLED';
}

function clock(hooks: SaasApprovalHooks): { sleep?: (ms: number) => Promise<void>; now?: () => number; maxBusyMs?: number } {
  return {
    ...(hooks.sleep ? { sleep: hooks.sleep } : {}),
    ...(hooks.now ? { now: hooks.now } : {}),
    ...(hooks.maxBusyMs !== undefined ? { maxBusyMs: hooks.maxBusyMs } : {}),
  };
}

/**
 * SaaS pause loop. Approval resumes use settleApprovals, one round at a time,
 * bounded by approvalRoundBound. guard_ask and every other pause cancel.
 * A 409 does not consume a round and stops after the same busy ceiling.
 */
export async function settleSaasApprovals(hooks: SaasApprovalHooks): Promise<{ view: SaasView; decision: SaasDecision }> {
  let view = hooks.view;
  let decision: SaasDecision = null;
  let remaining = approvalRoundBound(hooks.budget);
  const sleep = hooks.sleep ?? delay;
  const timing = clock(hooks);
  while (!hooks.sigterm() && !isTerminal(view.status)) {
    if (view.status !== 'WAITING_APPROVAL') {
      await sleep(500);
      view = await hooks.readView();
      continue;
    }
    if (remaining <= 0) break;
    const pause = await hooks.describePause();
    const action = pauseAction(pause);
    hooks.pauses.push({ pause, action });
    if (action === 'resume') {
      let accepted = 0;
      const decided = await settleApprovals({
        state: { status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' },
        bound: 1,
        sigterm: hooks.sigterm,
        ...timing,
        resume: async () => {
          const response = await hooks.resume();
          if (response.status >= 200 && response.status < 300) accepted += 1;
          return response;
        },
        readState: async () => {
          view = await hooks.readView();
          if (view.status === 'WAITING_APPROVAL') {
            return { status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' };
          }
          return { status: view.status || 'FAILED' };
        },
      });
      remaining -= accepted;
      if (decided.status !== 'NEEDS_APPROVAL') view = await hooks.readView();
      continue;
    }
    decision = action === 'refuse' ? 'refused' : 'unreconciled';
    if (hooks.sigterm()) break;
    const cancelled = await retryBusy({
      send: hooks.cancel,
      what: 'cancel',
      sigterm: hooks.sigterm,
      ...timing,
    });
    if (cancelled.status < 200 || cancelled.status >= 300) {
      throw new Error('cancel failed: ' + cancelled.status + ' ' + await cancelled.text());
    }
    while (!hooks.sigterm()) {
      view = await hooks.readView();
      if (isTerminal(view.status)) break;
      await sleep(500);
    }
    break;
  }
  return { view, decision };
}
