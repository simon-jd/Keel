import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { approvalRoundBound, mapOutcome, settleApprovals, type ApprovalState } from '../study/approvalLoop.js';

const root = fileURLToPath(new URL('../../..', import.meta.url));

function needsApproval(): ApprovalState {
  return { status: 'NEEDS_APPROVAL', errorCode: 'APPROVAL_REQUIRED' };
}

function reply(status: number, body: string, drained?: { n: number }): { status: number; text: () => Promise<string> } {
  let used = false;
  return {
    status,
    async text() {
      if (used) throw new Error('response body read twice');
      used = true;
      if (drained) drained.n += 1;
      return body;
    },
  };
}

test('a 409 resume stays in the same approval round until a later state leaves NEEDS_APPROVAL', async () => {
  const drained = { n: 0 };
  let resumes = 0;
  let rounds = 0;
  const sleeps: number[] = [];
  // Two 409s and the following 200 are one round. The checkpoint is still waiting,
  // so the loop continues; the next 200 leaves NEEDS_APPROVAL and the loop ends.
  const plan = [409, 409, 200, 200];
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 2,
    maxBusyMs: 120_000,
    now: () => 0,
    sigterm: () => false,
    sleep: async ms => { sleeps.push(ms); },
    beforeResume: () => { rounds += 1; },
    resume: async () => {
      const status = plan[resumes];
      resumes += 1;
      if (status === undefined) throw new Error('resume past the script');
      if (status === 409) return reply(409, '{"error":"RUN_BUSY"}', drained);
      return reply(200, '');
    },
    readState: async () => resumes < plan.length ? needsApproval() : { status: 'DONE' },
  });
  expect(rounds).toBe(2);
  expect(resumes).toBe(4);
  expect(drained.n).toBe(2);
  expect(sleeps).toEqual([500, 500]);
  expect(result).toEqual({ status: 'DONE' });
});

test('a 409 re-read that is no longer NEEDS_APPROVAL ends the loop', async () => {
  let resumes = 0;
  let rounds = 0;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 5,
    now: () => 0,
    sigterm: () => false,
    sleep: async () => undefined,
    beforeResume: () => { rounds += 1; },
    resume: async () => {
      resumes += 1;
      if (resumes > 1) throw new Error('resumed after the run left approval');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    readState: async () => ({ status: 'DONE' }),
  });
  expect(rounds).toBe(1);
  expect(resumes).toBe(1);
  expect(result).toEqual({ status: 'DONE' });
});

test('409 responses longer than the busy bound throw RUN_BUSY', async () => {
  let t = 0;
  let resumes = 0;
  const drained = { n: 0 };
  const sleeps: number[] = [];
  const run = settleApprovals({
    state: needsApproval(),
    bound: 10_000,
    maxBusyMs: 120_000,
    now: () => t,
    sigterm: () => false,
    sleep: async ms => {
      sleeps.push(ms);
      t += ms;
    },
    resume: async () => {
      resumes += 1;
      if (resumes > 300) throw new Error('did not stop at the busy bound');
      return reply(409, '{"error":"RUN_BUSY"}', drained);
    },
    readState: async () => needsApproval(),
  });
  await expect(run).rejects.toThrow(/^resume failed: 409 RUN_BUSY for 120 s$/);
  expect(t).toBe(120_000);
  expect(sleeps).toHaveLength(240);
  expect(sleeps.every(ms => ms === 500)).toBe(true);
  expect(resumes).toBe(240);
  expect(drained.n).toBe(240);
});

test('a successful resume resets the consecutive 409 wait', async () => {
  let t = 0;
  let resumes = 0;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 10,
    maxBusyMs: 1_500,
    now: () => t,
    sigterm: () => false,
    sleep: async ms => { t += ms; },
    resume: async () => {
      resumes += 1;
      const status = resumes === 3 || resumes === 6 ? 200 : 409;
      return reply(status, status === 409 ? '{"error":"RUN_BUSY"}' : '');
    },
    readState: async () => resumes >= 6 ? { status: 'DONE' } : needsApproval(),
  });
  expect(result).toEqual({ status: 'DONE' });
  expect(resumes).toBe(6);
  expect(t).toBe(2_000);
});

test('a non-409 resume error still throws', async () => {
  let resumes = 0;
  const run = settleApprovals({
    state: needsApproval(),
    bound: 5,
    sigterm: () => false,
    sleep: async () => { throw new Error('slept on a non-409 error'); },
    resume: async () => {
      resumes += 1;
      return reply(503, '{"error":"UNAVAILABLE"}');
    },
    readState: async () => { throw new Error('read after a failed resume'); },
  });
  await expect(run).rejects.toThrow('resume failed: 503 {"error":"UNAVAILABLE"}');
  expect(resumes).toBe(1);
});

test('thirty approval rounds then BUDGET_EXCEEDED settle when the bound is 180', async () => {
  let resumes = 0;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 180,
    sigterm: () => false,
    sleep: async () => { throw new Error('unexpected sleep'); },
    resume: async () => {
      resumes += 1;
      if (resumes > 40) throw new Error('approval loop did not stop');
      return reply(200, '');
    },
    readState: async () => resumes <= 30 ? needsApproval() : { status: 'BUDGET_EXCEEDED' },
  });
  expect(resumes).toBe(31);
  expect(result.status).toBe('BUDGET_EXCEEDED');
});

test('the approval bound stops at NEEDS_APPROVAL', async () => {
  let resumes = 0;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 3,
    sigterm: () => false,
    sleep: async () => { throw new Error('unexpected sleep'); },
    resume: async () => {
      resumes += 1;
      if (resumes > 3) throw new Error('bound was not respected');
      return reply(200, '');
    },
    readState: async () => needsApproval(),
  });
  expect(resumes).toBe(3);
  expect(result).toEqual(needsApproval());
});

test('SIGTERM stops the loop', async () => {
  const already = await settleApprovals({
    state: needsApproval(),
    bound: 5,
    sigterm: () => true,
    sleep: async () => { throw new Error('slept'); },
    resume: async () => { throw new Error('resumed'); },
    readState: async () => { throw new Error('read'); },
  });
  expect(already).toEqual(needsApproval());

  let resumes = 0;
  let stop = false;
  const duringWait = await settleApprovals({
    state: needsApproval(),
    bound: 30,
    sigterm: () => stop,
    sleep: async () => { stop = true; },
    resume: async () => {
      resumes += 1;
      if (resumes > 1) throw new Error('resumed after SIGTERM');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    readState: async () => { throw new Error('read after SIGTERM'); },
  });
  expect(resumes).toBe(1);
  expect(duringWait).toEqual(needsApproval());
});

test('mapOutcome keeps an unsettled approval only for APPROVAL_REQUIRED or a missing code', () => {
  const spec = { budget: { model_calls: 60 } };
  expect(mapOutcome(spec, 'NEEDS_APPROVAL', 'APPROVAL_REQUIRED', false, null)).toEqual({
    status: 'error', terminal: 'error', cause: 'approval loop did not settle', exit: 0,
  });
  expect(mapOutcome(spec, 'NEEDS_APPROVAL', undefined, false, null)).toEqual({
    status: 'error', terminal: 'error', cause: 'approval loop did not settle', exit: 0,
  });
  expect(mapOutcome(spec, 'NEEDS_APPROVAL', 'ACTION_UNKNOWN', false, null)).toEqual({
    status: 'error', terminal: 'error', cause: 'ACTION_UNKNOWN', exit: 0,
  });
  expect(mapOutcome(spec, 'DONE', undefined, false, null)).toEqual({
    status: 'completed', terminal: 'finish', cause: null, exit: 0,
  });
  expect(mapOutcome(spec, 'BUDGET_EXCEEDED', undefined, false, { used: { modelCalls: 60 } })).toEqual({
    status: 'completed', terminal: 'budget_model', cause: null, exit: 0,
  });
  expect(mapOutcome(spec, 'BUDGET_EXCEEDED', undefined, false, { used: { modelCalls: 3 } })).toEqual({
    status: 'completed', terminal: 'budget_tool', cause: null, exit: 0,
  });
  expect(mapOutcome(spec, 'FAILED', 'TOOL_DENIED', false, null)).toEqual({
    status: 'error', terminal: 'error', cause: 'TOOL_DENIED', exit: 0,
  });
  expect(mapOutcome(spec, 'NEEDS_APPROVAL', 'APPROVAL_REQUIRED', true, null)).toEqual({
    status: 'error', terminal: 'timeout', cause: 'trial host received SIGTERM', exit: 1,
  });
});

test('the coding host bounds approval rounds by the trial budget', () => {
  const source = readFileSync(join(root, 'workloads/coding/study/codingTrial.ts'), 'utf8');
  const loop = readFileSync(join(root, 'workloads/coding/study/approvalLoop.ts'), 'utf8');
  expect(source).toContain('settleApprovals(');
  expect(source).toContain('approvalRoundBound(spec.budget)');
  expect(loop).toContain('return budget.tool_calls + budget.model_calls');
  expect(source).toContain('guard.approvals.push(ask)');
  expect(source).not.toMatch(/count\s*<\s*24/);
});

test('tool_calls 2 and model_calls 1 allow exactly three resume rounds', async () => {
  let resumes = 0;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: approvalRoundBound({ tool_calls: 2, model_calls: 1 }),
    sigterm: () => false,
    sleep: async () => { throw new Error('unexpected sleep'); },
    resume: async () => {
      resumes += 1;
      if (resumes > 3) throw new Error('resumed past the budget');
      return reply(200, '');
    },
    readState: async () => needsApproval(),
  });
  expect(resumes).toBe(3);
  expect(result).toEqual(needsApproval());
});

test('the default 409 bound is 120 seconds when maxBusyMs is omitted', async () => {
  let t = 0;
  let resumes = 0;
  const run = settleApprovals({
    state: needsApproval(),
    bound: 10_000,
    now: () => t,
    sigterm: () => false,
    sleep: async ms => { t += ms; },
    resume: async () => {
      resumes += 1;
      if (resumes > 2_000) throw new Error('did not stop at the default busy bound');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    readState: async () => needsApproval(),
  });
  await expect(run).rejects.toThrow(/^resume failed: 409 RUN_BUSY for 120 s$/);
  expect(t).toBe(120_000);
  expect(resumes).toBe(240);
});

test('U1 a 409 whose checkpoint has no status waits for the stored result', async () => {
  let resumes = 0;
  let reads = 0;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 4,
    maxBusyMs: 1_000,
    now: () => 0,
    sigterm: () => false,
    sleep: async () => undefined,
    resume: async () => {
      resumes += 1;
      if (resumes > 1) throw new Error('resumed while another drive was running');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    readState: async () => {
      reads += 1;
      if (reads <= 2) return {};
      return { status: 'DONE' };
    },
  });
  expect(result).toEqual({ status: 'DONE' });
  expect(resumes).toBe(1);
  expect(reads).toBe(3);
});

test('U2 a 409 with no stored status consumes the round', async () => {
  async function drive(bound: number): Promise<{ result: ApprovalState; resumes: number; rounds: number }> {
    let resumes = 0;
    let reads = 0;
    let rounds = 0;
    const result = await settleApprovals({
      state: needsApproval(),
      bound,
      maxBusyMs: 120_000,
      now: () => 0,
      sigterm: () => false,
      sleep: async () => undefined,
      beforeResume: () => { rounds += 1; },
      resume: async () => {
        resumes += 1;
        if (resumes === 1) return reply(409, '{"error":"RUN_BUSY"}');
        if (resumes === 2) return reply(200, '');
        throw new Error('resumed past the script');
      },
      readState: async () => {
        reads += 1;
        if (reads <= 2) return {};
        if (resumes === 1) return needsApproval();
        return { status: 'DONE' };
      },
    });
    return { result, resumes, rounds };
  }
  // The busy drive consumed the only round, so the new pause is not resumed.
  const stopped = await drive(1);
  expect(stopped.result).toEqual(needsApproval());
  expect(stopped.resumes).toBe(1);
  expect(stopped.rounds).toBe(1);
  const settled = await drive(2);
  expect(settled.rounds).toBe(2);
  expect(settled.resumes).toBe(2);
  expect(settled.result).toEqual({ status: 'DONE' });
});

test('U3 SIGTERM during a running wait returns the pre-resume approval state', async () => {
  let resumes = 0;
  let sleeps = 0;
  let stop = false;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 4,
    maxBusyMs: 120_000,
    now: () => 0,
    sigterm: () => stop,
    sleep: async () => {
      sleeps += 1;
      if (sleeps >= 2) stop = true;
    },
    resume: async () => {
      resumes += 1;
      if (resumes > 1) throw new Error('resumed after SIGTERM');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    readState: async () => ({}),
  });
  expect(resumes).toBe(1);
  expect(result).toEqual(needsApproval());
});

test('U4 a run with no stored status is waited out past the busy ceiling', async () => {
  let t = 0;
  let resumes = 0;
  let reads = 0;
  const maxBusyMs = 1_000;
  const result = await settleApprovals({
    state: needsApproval(),
    bound: 3,
    maxBusyMs,
    now: () => t,
    sigterm: () => false,
    sleep: async ms => { t += ms; },
    resume: async () => {
      resumes += 1;
      if (resumes > 1) throw new Error('resumed while the run was still being driven');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    readState: async () => {
      reads += 1;
      if (t <= maxBusyMs || reads < 6) return {};
      return { status: 'DONE' };
    },
  });
  expect(result).toEqual({ status: 'DONE' });
  expect(resumes).toBe(1);
  expect(t).toBeGreaterThan(maxBusyMs);
});

test('U5 a running wait does not spend the next round busy ceiling', async () => {
  let t = 0;
  let resumes = 0;
  let reads = 0;
  const maxBusyMs = 1_000;
  let newRoundAt: number | null = null;
  const run = settleApprovals({
    state: needsApproval(),
    bound: 5,
    maxBusyMs,
    now: () => t,
    sigterm: () => false,
    sleep: async ms => { t += ms; },
    resume: async () => {
      resumes += 1;
      if (resumes === 2) newRoundAt = t;
      if (resumes > 20) throw new Error('did not stop at the busy bound');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    readState: async () => {
      reads += 1;
      if (reads <= 4) return {};
      return needsApproval();
    },
  });
  await expect(run).rejects.toThrow(/^resume failed: 409 RUN_BUSY for 1 s$/);
  if (newRoundAt === null) throw new Error('the new pause was not resumed');
  expect(newRoundAt).toBeGreaterThan(maxBusyMs);
  expect(t - newRoundAt).toBe(maxBusyMs);
});
