import { expect, test } from 'vitest';
import { z } from 'zod';
import { defineTool } from '../src/tools.js';

const schema = z.object({}).strict();

test('defineTool passes the description to the model', () => {
  const run = async () => undefined;
  expect(defineTool({name:'t', description:'d', schema, sideEffect:false, run}).definition).toEqual({name:'t', description:'d', parameters: expect.any(Object)});
});
