import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from 'pg';
import { AssignmentCoordinator, AssignmentReceiver, LocalAssignmentAuthority, readJournalIdentity, type AssignmentRequest, type WorkspaceOwner, type Publication } from '../assignment.js';
import { argsSha256, canonicalJson } from '../canonicalJson.js';
import { readClaim } from '../claims.js';
import { createInspectOperation, scopedExplainReader } from '../explain.js';
import { serveExplain } from '../explainHost.js';
import { ExecutorError } from '../fake.js';
import { materializeArgs } from '../reconcileTypes.js';
import { connectRunner, type RunnerClient } from '../runnerClient.js';
import { RunnerExecutor } from '../runnerExecutor.js';
import { SupervisorLease, assignedLeaseStore } from '../supervisor.js';
import { withClient } from '../sessionSchema.js';
import type { Operation, OperationRequest } from '../types.js';
import { binding, intent, policyVersion, sha, type Configuration } from './matrixCommon.js';

const check = (ok: unknown, msg: string) => {
  if (!ok) throw new ExecutorError('forbidden', msg);
};
const matches = (header: string, token: string) => {
  const a = Buffer.from(header), b = Buffer.from('Bearer ' + token);
  return a.length === b.length && timingSafeEqual(a, b);
};
export async function supervise(cfg: Configuration) {
  const { cell } = cfg, b = binding(cell), url = process.env.HF_MATRIX_PG!, admin = process.env.HF_MATRIX_ADMIN!,
    worker = process.env.HF_MATRIX_WORKER!, readToken = process.env.HF_MATRIX_READER!;
  check(
    [admin, worker, readToken].every(x => x?.length >= 32) &&
    new Set([admin, worker, readToken]).size === 3,
    'missing private principals');
  const deployment = JSON.parse(await readFile(join(cfg.deploy, 'var/local/runner.json'), 'utf8'));
  check(deployment.docker_host === 'unix:///run/user/1000/holdfast-runner-docker.sock', 'wrong Docker daemon');
  check(await readJournalIdentity(deployment.journal_path) === cfg.journal, 'journal enrollment changed');
  const signer = await readFile(deployment.signing_key_file);
  const raw = connectRunner({
    socketPath: deployment.server.unix_socket,
    protoPath: fileURLToPath(new URL('../../../../runner/proto/runner/v1/runner.proto', import.meta.url)),
    deadlineMs: 5000
  });
  const trace = (event: string, detail: unknown) => appendFileSync(
    join(cfg.directory, 'transport.jsonl'),
    JSON.stringify({ event, detail, ns: process.hrtime.bigint().toString() }) + '\n',
    { mode: 0o600, flush: true });
  const client: RunnerClient = {
    ...raw,
    async startOperation(r) {
      trace('start', {
        operationId: r.operationId,
        canonicalArgs: Buffer.from(r.canonicalArgsJson).toString(),
        argsSha256: r.argsSha256,
        expectedRevision: r.expectedRevision,
        deadlineMs: r.deadline.getTime()
      });
      const reply = await raw.startOperation(r);
      trace('start_reply', { operationId: r.operationId, status: reply.status });
      return reply;
    },
    async inspectOperation(bind, id) {
      const found = await raw.inspectOperation(bind, id);
      trace('inspect_reply', { operationId: id, status: found.status });
      return found;
    }
  };
  const db = new Client({ connectionString: url });
  await db.connect();
  const leader = await SupervisorLease.acquire(url, 'local', cfg.journal);
  const authority = new LocalAssignmentAuthority(deployment.journal_path, cfg.journal, signer);
  const coordinator = new AssignmentCoordinator(db, client, authority, cell.receiver, leader);
  const assignment: AssignmentRequest = {
    assignmentId: cell.assignment,
    receiverId: cell.receiver,
    binding: b,
    runner: 'local',
    journalId: cfg.journal,
    sourceId: 'clamp',
    profileId: 'python-clamp',
    sourceDigest: cfg.sourceDigest,
    expectedPriorEpoch: null
  };
  const receiver = new AssignmentReceiver(assignment, 'prepare');
  let owner: WorkspaceOwner | undefined, publication: Publication | undefined, first = true;
  const withExecutor = async<T>(work: (executor: RunnerExecutor) => Promise<T>) => {
    if (!owner) throw new ExecutorError('lease_fenced', 'no active assignment');
    const pinned = owner;
    return withClient(url, conn => work(new RunnerExecutor({
      client,
      signingKey: signer,
      policyVersion,
      runner: 'local',
      leases: assignedLeaseStore(conn, pinned, leader)
    })));
  };
  const inspect = async (id: string) => withExecutor(ex => ex.inspectOperation(b, id));
  const terminal = async (op: Operation) => {
    const end = Date.now() + 120_000;
    while (['PREPARED', 'RUNNING'].includes(op.status)) {
      if (Date.now() > end) throw Error('observation deadline');
      await sleep(100);
      const observed = await inspect(op.operationId);
      if (!observed) throw Error('runner lost an admitted observation');
      op = observed;
    }
    return op;
  };
  const hasId = (id: unknown) => typeof id === 'string' &&
    [cell.operation_id, cell.operation_id + '-a2', cell.operation_id + '-a3'].includes(id);
  const methods: Record<string, (v: Record<string, unknown>) => Promise<unknown>> = {
    async prepare() {
      await coordinator.schedule(assignment, 'prepare');
      await coordinator.deliver(assignment, async p => {
        publication = p;
        owner = receiver.install(p);
        return { assignmentId: owner.assignmentId, receiverId: owner.receiverId };
      });
      return publication;
    },
    async binding() {
      check(owner && publication, 'receiver not ready');
      return publication;
    },
    async start(v) {
      const r = v as unknown as OperationRequest;
      check(
        hasId(r.operationId) && canonicalJson(r.binding) === canonicalJson(b) && r.toolKind === 'run_command',
        'unbound send');
      const claim = await withClient(url, conn => readClaim(conn, cell.operation_id));
      const a = claim?.result_json.attempts.at(-1);
      check(
        a && a.phase === 'calling' && a.sends > 0 && a.operationId === r.operationId &&
        a.deadlineMs === r.deadlineMs && a.expectedRevision === r.expectedRevision &&
        canonicalJson(r.args) ===
        canonicalJson(materializeArgs(claim!.result_json.original, r.operationId)) &&
        canonicalJson(claim!.result_json.original.args) === canonicalJson(intent(cell).args),
        'no matching durable permit');
      if (first && cell.case === 'lost-request') {
        first = false;
        trace('dropped_start', {
          operationId: r.operationId,
          canonicalArgs: canonicalJson(r.args),
          argsSha256: argsSha256(r.args),
          expectedRevision: r.expectedRevision,
          deadlineMs: r.deadlineMs
        });
        throw new ExecutorError('runner_start_uncertain', 'dropped request');
      }
      const op = await withExecutor(ex => ex.startOperation(r));
      if (first && cell.case === 'lost-reply') {
        first = false;
        await terminal(op);
        throw new ExecutorError('runner_start_uncertain', 'dropped reply');
      }
      return op;
    },
    async inspect(v) {
      check(hasId(v.id), 'unbound inspect');
      return inspect(String(v.id));
    },
    async cancel(v) {
      check(hasId(v.id), 'unbound cancel');
      return withExecutor(ex => ex.cancelOperation(b, String(v.id)));
    },
    async effect(v) {
      const revision = Number(v.revision);
      check(Number.isSafeInteger(revision) && revision > 0, 'invalid diagnostic revision');
      const run = async (toolKind: 'read_file' | 'hash_files', args: unknown) => {
        const r: OperationRequest = {
          binding: b,
          operationId: sha(cell.operation_id + ':' + toolKind + ':' + revision),
          expectedRevision: revision,
          deadlineMs: Date.now() + 30_000,
          toolKind,
          args
        };
        return terminal(await withExecutor(ex => ex.startOperation(r)));
      };
      const hashed = await run('hash_files', { paths: ['effect.txt'] });
      const files = (hashed.result as { files?: { path: string; missing?: boolean; sha256?: string }[] })?.files;
      check(
        hashed.status === 'SUCCEEDED' && files?.length === 1 && files[0]?.path === 'effect.txt',
        'effect hash unavailable');
      if (files![0]!.missing === true) return [];
      const read = await run('read_file', { path: 'effect.txt' });
      const info = read.result as {
        content: string;
        sha256: string
      };
      check(
        read.status === 'SUCCEEDED' && typeof info.content === 'string' && sha(info.content) === info.sha256 &&
        info.sha256 === files![0]!.sha256 && info.content.endsWith('\n'),
        'effect read was not verified');
      return info.content.slice(0, -1).split('\n');
    },
    async release() {
      await withExecutor(ex => ex.releaseWorkspace(b));
      return { released: true };
    }
  };
  const stopExplain = await serveExplain(
    cfg.readSocket, [{
      token: readToken,
      deps: {
        reader: scopedExplainReader(url, cell.tenant, cell.run_id),
        inspectOperation: async (bind, id, until) => {
          if (!owner) throw Error('no inspector');
          return createInspectOperation({ client, owner, signingKey: signer })(bind, id, until);
        }
      }
    }]);
  const server = createServer(async (req, res) => {
    try {
      const route = req.url?.slice(1) ?? '', auth = req.headers.authorization ?? '',
        isAdmin = matches(auth, admin);
      check(
        req.method === 'POST' && Object.hasOwn(methods, route) &&
        (isAdmin || matches(auth, worker) && ['binding', 'start', 'inspect', 'cancel'].includes(route)),
        'denied');
      let data = '';
      for await (const chunk of req) {
        data += String(chunk);
        check(data.length < 256 * 1024, 'request too large');
      }
      const out = await methods[route]!(JSON.parse(data));
      res.end(JSON.stringify(out));
    } catch (error) {
      res.statusCode = 409;
      // Private logs identify the failure without including a request or credential.
      trace('control_error', {
        method: req.url,
        reason: error instanceof ExecutorError ? error.code : 'internal',
        message: error instanceof Error ? error.message.slice(0, 150) : 'error'
      });
      res.end(JSON.stringify({ code: error instanceof ExecutorError ? error.code : 'internal' }));
    }
  });
  await new Promise<void>((ok, no) => {
    server.once('error', no);
    server.listen(cfg.serve, ok);
  });
  await chmod(cfg.serve, 0o600);
  process.stdout.write('ready\n');
  await new Promise<void>(resolve => {
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
  });
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  await stopExplain();
  raw.close();
  await db.end();
  await leader.close();
}
