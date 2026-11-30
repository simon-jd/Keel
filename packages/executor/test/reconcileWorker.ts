import { readFile } from 'node:fs/promises';
import { Client } from 'pg';
import { AssignmentReceiver, type Publication } from '../src/assignment.js';
import { recoverRun, submitOperation, type SubmitRequest } from '../src/reconcile.js';
import { RunnerDouble } from './runnerDouble.js';

const input = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as {
  request: SubmitRequest;
  publication: Publication;
  cut: string;
  state: string;
};
const db = new Client({ connectionString: process.env.HF_TEST_DB! });
await db.connect();
try {
  const { request, publication, cut } = input;
  const owner = new AssignmentReceiver(publication.assignment, publication.mode).install(publication);
  const runner = new RunnerDouble(input.state);
  runner.fence = owner.binding;
  runner.admit = r => {
    if (cut === 'after_attempt_reserved' && r.operationId === request.actionKey)
      return {
        operationId: r.operationId,
        status: 'CANCELLED',
        receiptRef: 'receipt/' + r.operationId,
        afterRevision: 2,
        result: { never_started: true }
      };
    if (cut === 'before_manual_commit')
      return {
        operationId: r.operationId,
        status: 'UNKNOWN',
        error: { code: 'runner', message: 'log_capture_incomplete' }
      };
    return {
      operationId: r.operationId,
      status: 'SUCCEEDED',
      receiptRef: 'receipt/' + r.operationId,
      afterRevision: r.expectedRevision + 1,
      result: { effect: r.operationId }
    };
  };
  const deps = {
    db,
    executor: runner,
    policyVersion: 'worker-v1',
    owners: new Map([[owner.binding.workspaceId, owner]])
  };
  const result =
    process.argv[3] === 'submit' ? await submitOperation(request, deps) : await recoverRun(request.runId, deps);
  process.stdout.write(JSON.stringify(result) + '\n');
} finally {
  await db.end();
}
