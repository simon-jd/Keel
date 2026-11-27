import { expect, test } from 'vitest';
import { z } from 'zod';
import { defineTool, observeSecurity } from '../src/tools.js';
import { createGuard } from '../../guard/src/policy.js';
import type { SecurityPolicy } from '../src/types.js';

const schema = z.object({}).strict();

test('defineTool passes the description to the model', () => {
  const run = async () => undefined;
  expect(defineTool({name:'t', description:'d', schema, sideEffect:false, run}).definition).toEqual({name:'t', description:'d', parameters: expect.any(Object)});
});

test('a failing security observation fails closed instead of leaving the session untainted', async () => {
  const ids = { runId: '10000000-0000-4000-8000-000000000001', tenantId: 'tenant-a' };
  const policy = createGuard();
  const state = policy.initialize();
  expect(await observeSecurity(policy, state, ids)).toEqual({ ...state, observed: true });
  const broken: SecurityPolicy = { ...policy, observe() { throw new Error('observe failed'); } };
  await expect(observeSecurity(broken, state, ids)).rejects.toThrow('SECURITY_OBSERVE_FAILED');
});
