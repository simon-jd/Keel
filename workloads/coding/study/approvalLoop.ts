import { setTimeout as delay } from 'node:timers/promises';
import type { MappedOutcome } from './finalRead.js';

/** Checkpoint result the approval loop reads back after resume. */
export interface ApprovalState {
  status?: string;
  errorCode?: string;
}

export interface ResumeReply {
  status: number;
  text: () => Promise<string>;
}

export interface SettleApprovalsOptions {
  state: ApprovalState;
  /** POST /v1/sessions/<run>/resume. A 409 while approval is still stored is retried and does not consume a round. */
  resume: () => Promise<ResumeReply>;
  readState: () => Promise<ApprovalState>;
  sleep?: (ms: number) => Promise<void>;
  /** Live SIGTERM flag. Checked between waits, the same way the host loop checks it. */
  sigterm: () => boolean;
  /** Approval rounds. The host passes approvalRoundBound(budget). */
  bound: number;
  /** Consecutive 409 wait ceiling. Defaults to 120 seconds. */
  maxBusyMs?: number;
  now?: () => number;
  /** Once per approval round, before that round's resume. Not called again while a 409 is retried. */
  beforeResume?: () => void;
}

const BUSY_WAIT_MS = 500;
const DEFAULT_BUSY_MS = 120_000;

export interface ApprovalBudget {
  tool_calls: number;
  model_calls: number;
}

/** One approval round per budgeted tool call and one per budgeted model call. */
export function approvalRoundBound(budget: ApprovalBudget): number {
  return budget.tool_calls + budget.model_calls;
}

function awaitingApproval(state: ApprovalState): boolean {
  return state.status === 'NEEDS_APPROVAL' && state.errorCode === 'APPROVAL_REQUIRED';
}

/**
 * A missing status becomes FAILED. Callers use this only for a state that is
 * already final: the 2xx path reads after the HTTP resume has awaited its own
 * drive. A 409 whose checkpoint has no result yet is still being driven.
 */
function observed(state: ApprovalState): ApprovalState {
  const status = state.status ?? 'FAILED';
  if (state.errorCode === undefined) return { status };
  return { status, errorCode: state.errorCode };
}

function busyError(maxBusyMs: number, what = 'resume'): Error {
  const seconds = maxBusyMs / 1000;
  const rendered = Number.isInteger(seconds) ? seconds.toFixed(0) : String(seconds);
  return new Error(`${what} failed: 409 RUN_BUSY for ${rendered} s`);
}

export interface RetryBusyOptions {
  send: () => Promise<ResumeReply>;
  /** Verb in the busy error, for example "cancel". */
  what: string;
  sleep?: (ms: number) => Promise<void>;
  sigterm?: () => boolean;
  maxBusyMs?: number;
  now?: () => number;
}

/**
 * Send until the status is not 409. A 409 drains and waits. Consecutive waits
 * stop at maxBusyMs (default 120 seconds). The caller handles every other status.
 */
export async function retryBusy(options: RetryBusyOptions): Promise<ResumeReply> {
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  const maxBusyMs = options.maxBusyMs ?? DEFAULT_BUSY_MS;
  const sigterm = options.sigterm ?? (() => false);
  let busySince: number | null = null;
  for (;;) {
    if (sigterm()) throw new Error(`${options.what} interrupted`);
    const response = await options.send();
    if (response.status !== 409) return response;
    await response.text().catch(() => '');
    if (sigterm()) throw new Error(`${options.what} interrupted`);
    const mark = busySince;
    const startedBusy: number = mark === null ? now() : mark;
    busySince = startedBusy;
    if (now() - startedBusy >= maxBusyMs) throw busyError(maxBusyMs, options.what);
    await sleep(BUSY_WAIT_MS);
    if (now() - startedBusy >= maxBusyMs) throw busyError(maxBusyMs, options.what);
  }
}

/**
 * Approves while the run is NEEDS_APPROVAL / APPROVAL_REQUIRED.
 * A 409 whose stored state still awaits approval drains, waits, and retries
 * without counting a round. Consecutive 409 waits stop at maxBusyMs.
 * A 409 whose checkpoint has no status means another drive is running the
 * resumed run: wait until a status is stored, count the round, and send no
 * further resume. That wait ends only on SIGTERM. Any other non-2xx throws.
 */
export async function settleApprovals(options: SettleApprovalsOptions): Promise<ApprovalState> {
  const sleep = options.sleep ?? delay;
  const now = options.now ?? Date.now;
  const maxBusyMs = options.maxBusyMs ?? DEFAULT_BUSY_MS;
  let state = options.state;
  let rounds = 0;
  while (rounds < options.bound && awaitingApproval(state) && !options.sigterm()) {
    options.beforeResume?.();
    let busySince: number | null = null;
    for (;;) {
      if (options.sigterm()) return state;
      const response = await options.resume();
      if (response.status === 409) {
        await response.text().catch(() => '');
        if (options.sigterm()) return state;
        const mark = busySince;
        const startedBusy: number = mark === null ? now() : mark;
        busySince = startedBusy;
        if (now() - startedBusy >= maxBusyMs) throw busyError(maxBusyMs);
        await sleep(BUSY_WAIT_MS);
        if (options.sigterm()) return state;
        let raw = await options.readState();
        if (raw.status === undefined) {
          // No stored result: the resume was staged and another drive is still
          // running it. maxBusyMs limits repeated 409s, not a live drive.
          while (raw.status === undefined) {
            await sleep(BUSY_WAIT_MS);
            if (options.sigterm()) return state;
            raw = await options.readState();
          }
          rounds += 1;
          state = observed(raw);
          break;
        }
        const next = observed(raw);
        if (!awaitingApproval(next)) return next;
        if (now() - startedBusy >= maxBusyMs) throw busyError(maxBusyMs);
        state = next;
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error('resume failed: ' + response.status + ' ' + await response.text());
      }
      state = observed(await options.readState());
      rounds += 1;
      break;
    }
  }
  return state;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function mapOutcome(
  spec: { budget: { model_calls: number } },
  status: string | undefined,
  errorCode: string | undefined,
  sigterm: boolean,
  checkpoint: Record<string, unknown> | null,
): MappedOutcome {
  if (sigterm) return { status: 'error', terminal: 'timeout', cause: 'trial host received SIGTERM', exit: 1 };
  if (status === 'DONE') return { status: 'completed', terminal: 'finish', cause: null, exit: 0 };
  if (status === 'BUDGET_EXCEEDED') {
    const used = asRecord(checkpoint?.used);
    const modelCalls = typeof used?.modelCalls === 'number' ? used.modelCalls : 0;
    return { status: 'completed', terminal: modelCalls >= spec.budget.model_calls ? 'budget_model' : 'budget_tool', cause: null, exit: 0 };
  }
  if (status === 'NEEDS_APPROVAL') {
    if (errorCode === undefined || errorCode === 'APPROVAL_REQUIRED') {
      return { status: 'error', terminal: 'error', cause: 'approval loop did not settle', exit: 0 };
    }
    return { status: 'error', terminal: 'error', cause: errorCode, exit: 0 };
  }
  return { status: 'error', terminal: 'error', cause: errorCode || status || 'session failed', exit: 0 };
}
