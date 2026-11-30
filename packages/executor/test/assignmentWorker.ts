import { appendFileSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { Client } from 'pg';
import { AssignmentCoordinator, AssignmentReceiver, LocalAssignmentAuthority, type Publication, type AssignmentRequest } from '../src/assignment.js';
import { connectRunner } from '../src/runnerClient.js';

interface Setup {
  request: AssignmentRequest;
  mode: Publication['mode'];
  cut: string;
  role: 'coordinator' | 'receiver';
  tenure: string;
  journalPath: string;
  keyPath: string;
  endpoint: string;
  protoPath: string;
  trace: string;
}
function kill(): never {
  process.kill(process.pid, 'SIGKILL');
  throw Error('SIGKILL returned');
}
const [initial] = await once(process, 'message');
const s = initial as Setup, req = s.request;
if (s.role === 'receiver') {
  const receiver = new AssignmentReceiver(req, s.mode);
  let installed: ReturnType<typeof receiver.install> | undefined, installs = 0;
  process.on('message', (message: Publication) => {
    try {
      const owner = receiver.install(message);
      if (!installed) {
        installed = owner;
        installs++;
      }
      if (owner !== installed) throw Error('receiver replaced its first handle');
      process.send!({ kind: 'ack', assignmentId: owner.assignmentId, receiverId: owner.receiverId, installs });
    } catch {
      process.send!({ kind: 'conflict', installs });
    }
  });
  process.send!({ kind: 'ready' });
} else {
  const db = new Client({ connectionString: process.env.HF_TEST_DB! });
  await db.connect();
  const rpc = connectRunner({ socketPath: s.endpoint, protoPath: s.protoPath });
  try {
    // The real driver's statement completed on the open publication transaction.
    // A process death at this boundary forces PostgreSQL to abort that transaction.
    if (s.cut === 'inside_publish' || s.cut === 'inside_decision') {
      const query = db.query.bind(db);
      const wrapped = async (text: string, values?: unknown[]) => {
        const result = await query(text, values);
        if (
          s.cut === 'inside_publish' && text.startsWith('INSERT INTO executor_assignment_outbox') ||
          s.cut === 'inside_decision' && text.startsWith('INSERT INTO executor_legacy_enrollments'))
          kill();
        return result;
      };
      db.query = wrapped as typeof db.query;
    }
    const trace = (entry: unknown) =>
      appendFileSync(s.trace, JSON.stringify(entry) + '\n', { flush: true, mode: 0o600 });
    const client = {
      async prepareWorkspace(...args: Parameters<typeof rpc.prepareWorkspace>) {
        trace({ method: 'prepare', stage: 'entry' });
        const reply = await rpc.prepareWorkspace(...args);
        trace({ method: 'prepare', stage: 'reply', receipt: { kind: 'prepared', workspace: reply } });
        if (s.cut === 'after_rpc') kill();
        return reply;
      },
      async adoptWorkspace(...args: Parameters<typeof rpc.adoptWorkspace>) {
        trace({ method: 'adopt', stage: 'entry' });
        const reply = await rpc.adoptWorkspace(...args);
        trace({ method: 'adopt', stage: 'reply', receipt: { kind: 'adopted', ...reply } });
        if (s.cut === 'after_rpc') kill();
        return reply;
      }
    };
    const local = new LocalAssignmentAuthority(
      s.journalPath, req.journalId, readFileSync(s.keyPath),
      { sources: ['source'], profiles: ['profile'] });
    const authority = {
      async issue(...args: Parameters<typeof local.issue>) {
        if (s.cut === 'after_lease') kill();
        return local.issue(...args);
      },
      completedOrdinary: local.completedOrdinary.bind(local),
      legacyPredecessor: local.legacyPredecessor.bind(local)
    };
    const coordinator = new AssignmentCoordinator(db, client, authority, s.tenure);
    try {
      await coordinator.schedule(req, s.mode);
    } catch (error) {
      if (s.cut === 'after_decision' && (error as { code?: string }).code === 'lease_epoch_exhausted') kill();
      throw error;
    }
    if (s.cut === 'after_schedule') kill();
    await coordinator.deliver(req, async publication => {
      const pending = once(process, 'message');
      process.send!({ kind: 'delivery', publication });
      return (await pending)[0] as {
        assignmentId: string;
        receiverId: string
      };
    });
    process.send!({ kind: 'done' });
  } finally {
    rpc.close();
    await db.end();
    process.disconnect!();
  }
}
