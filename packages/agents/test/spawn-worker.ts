import { readFileSync } from 'node:fs';
import { SpawnPending } from '../src/spawn.js';
import { execute, type CaseConfig } from './support.js';

if (process.env.HOLDFAST_MUTATION === 'reserve-read-write') await import('./mutants/reserve-read-write.js');

const config = JSON.parse(readFileSync(process.env.CASE_CONFIG ?? '', 'utf8')) as CaseConfig;
if (process.env.TOOL_CALL_ID) config.toolCallId = process.env.TOOL_CALL_ID;
if (process.env.CASE_MODE === 'kernel-run' || process.env.CASE_MODE === 'kernel-resume' || process.env.CASE_MODE === 'direct') config.mode = process.env.CASE_MODE;
if (process.env.TEST_DATABASE_URL) config.databaseUrl = process.env.TEST_DATABASE_URL;
try {
  const result = await execute(config);
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`, () => process.exit(0));
} catch (error) {
  const pending = error instanceof SpawnPending ? error.code : undefined;
  process.stdout.write(`THROW ${JSON.stringify({ name: error instanceof Error ? error.name : 'Error', code: pending, message: error instanceof Error ? error.message : String(error) })}\n`, () => process.exit(1));
}
