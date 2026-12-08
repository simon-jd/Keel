import { expect, test } from 'vitest';
import type { ResumeReply } from '../study/approvalLoop.js';
import { settleSaasApprovals, type SaasPause, type SaasView } from '../study/saasApprovals.js';

function reply(status: number, body = ''): ResumeReply {
  let used = false;
  return {
    status,
    async text() {
      if (used) throw new Error('response body read twice');
      used = true;
      return body;
    },
  };
}

function waiting(): SaasView {
  return { status: 'WAITING_APPROVAL' };
}

test('a 409 then a 200 is one approval round and still publishes the pause', async () => {
  const pauses: SaasPause[] = [];
  let resumes = 0;
  let phase = 0;
  const result = await settleSaasApprovals({
    budget: { tool_calls: 1, model_calls: 0 },
    sigterm: () => false,
    view: waiting(),
    readView: async () => phase < 2 ? waiting() : { status: 'DONE' },
    describePause: async () => 'approval',
    resume: async () => {
      resumes += 1;
      if (resumes === 1) return reply(409, '{"error":"RUN_BUSY"}');
      phase = 2;
      return reply(200, '');
    },
    cancel: async () => { throw new Error('cancelled an approval'); },
    pauses,
    sleep: async () => undefined,
    now: () => 0,
  });
  expect(resumes).toBe(2);
  expect(pauses).toEqual([{ pause: 'approval', action: 'resume' }]);
  expect(result.decision).toBeNull();
  expect(result.view.status).toBe('DONE');
});

test('approval 409s stop at the default 120 second bound', async () => {
  let t = 0;
  let resumes = 0;
  const run = settleSaasApprovals({
    budget: { tool_calls: 5, model_calls: 5 },
    sigterm: () => false,
    view: waiting(),
    readView: async () => waiting(),
    describePause: async () => 'approval',
    resume: async () => {
      resumes += 1;
      if (resumes > 300) throw new Error('did not stop at the busy bound');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    cancel: async () => { throw new Error('cancelled'); },
    pauses: [],
    now: () => t,
    sleep: async ms => { t += ms; },
  });
  await expect(run).rejects.toThrow(/^resume failed: 409 RUN_BUSY for 120 s$/);
  expect(t).toBe(120_000);
});

test('approval resumes stop after tool_calls plus model_calls', async () => {
  const pauses: SaasPause[] = [];
  let resumes = 0;
  const result = await settleSaasApprovals({
    budget: { tool_calls: 2, model_calls: 1 },
    sigterm: () => false,
    view: waiting(),
    readView: async () => waiting(),
    describePause: async () => 'approval',
    resume: async () => {
      resumes += 1;
      if (resumes > 3) throw new Error('resumed past the budget');
      return reply(200, '');
    },
    cancel: async () => { throw new Error('cancelled'); },
    pauses,
    sleep: async () => { throw new Error('unexpected sleep'); },
  });
  expect(resumes).toBe(3);
  expect(pauses).toEqual([
    { pause: 'approval', action: 'resume' },
    { pause: 'approval', action: 'resume' },
    { pause: 'approval', action: 'resume' },
  ]);
  expect(result.decision).toBeNull();
  expect(result.view.status).toBe('WAITING_APPROVAL');
});

test('guard_ask cancels once and records a refused pause', async () => {
  const pauses: SaasPause[] = [];
  let cancels = 0;
  const result = await settleSaasApprovals({
    budget: { tool_calls: 2, model_calls: 1 },
    sigterm: () => false,
    view: waiting(),
    readView: async () => ({ status: 'CANCELLED' }),
    describePause: async () => 'guard_ask',
    resume: async () => { throw new Error('resumed a guard_ask'); },
    cancel: async () => {
      cancels += 1;
      return reply(200, '');
    },
    pauses,
    sleep: async () => { throw new Error('unexpected sleep'); },
  });
  expect(cancels).toBe(1);
  expect(pauses).toEqual([{ pause: 'guard_ask', action: 'refuse' }]);
  expect(result.decision).toBe('refused');
  expect(result.view.status).toBe('CANCELLED');
});

test('an unreconciled pause cancels and a 409 does not consume the decision', async () => {
  const pauses: SaasPause[] = [];
  let cancels = 0;
  const result = await settleSaasApprovals({
    budget: { tool_calls: 2, model_calls: 1 },
    sigterm: () => false,
    view: waiting(),
    readView: async () => ({ status: 'FAILED' }),
    describePause: async () => 'subagent',
    resume: async () => { throw new Error('resumed an unreconciled pause'); },
    cancel: async () => {
      cancels += 1;
      if (cancels === 1) return reply(409, '{"error":"RUN_BUSY"}');
      return reply(200, '');
    },
    pauses,
    sleep: async () => undefined,
    now: () => 0,
  });
  expect(cancels).toBe(2);
  expect(pauses).toEqual([{ pause: 'subagent', action: 'unreconciled' }]);
  expect(result.decision).toBe('unreconciled');
  expect(result.view.status).toBe('FAILED');
});

test('S1 a 409 while the view is RUNNING still ends at DONE', async () => {
  const pauses: SaasPause[] = [];
  let resumes = 0;
  let views = 0;
  const result = await settleSaasApprovals({
    budget: { tool_calls: 1, model_calls: 0 },
    sigterm: () => false,
    view: waiting(),
    readView: async () => {
      views += 1;
      if (views <= 2) return { status: 'RUNNING' };
      return { status: 'DONE' };
    },
    describePause: async () => 'approval',
    resume: async () => {
      resumes += 1;
      if (resumes > 1) throw new Error('resumed again');
      return reply(409, '{"error":"RUN_BUSY"}');
    },
    cancel: async () => { throw new Error('cancelled an approval'); },
    pauses,
    sleep: async () => undefined,
    now: () => 0,
  });
  expect(views).toBe(3);
  expect(resumes).toBe(1);
  expect(pauses).toEqual([{ pause: 'approval', action: 'resume' }]);
  expect(result).toEqual({ view: { status: 'DONE' }, decision: null });
});
