import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { connectRunner } from 'executor/runnerClient';
import { RunnerExecutor } from 'executor/runnerExecutor';
import { sqlLeaseStore } from 'executor/leases';
import { mintGrant } from 'executor/grant';
import { loadProfile } from 'runtime/profiles';
import { AssignmentCoordinator, AssignmentReceiver, type Publication, LocalAssignmentAuthority, readJournalIdentity } from '../../../packages/executor/src/assignment.js';
import { binding, assign, call, scripted, database } from './support.js';
import { createRace, type Timing } from '../../common/race.js';

describe.skipIf(process.env.HOLDFAST_REAL_RUNNER !== '1')('write-staleness on the Go runner', () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  let db: Awaited<ReturnType<typeof database>>, dir: string;
  beforeAll(async () => {
    db = await database();
    dir = await mkdtemp(join(tmpdir(), 'hfdev-b5-1-build-'));
    await promisify(execFile)('go', ['build', '-o', join(dir, 'runner'), './cmd/holdfast-runner'], { cwd: join(root, 'runner') });
  }, 120000);
  afterAll(async () => { await db?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });

  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  type Fixture = {
    b: ReturnType<typeof binding>; local: string; path: string; baseline: string; executor: RunnerExecutor;
    allocation: Awaited<ReturnType<typeof assign>>; current(): Promise<string>; adopt(): Promise<Publication>;
    race(timing: Timing, suffix: string, targetReadOrdinal?: number): ReturnType<typeof createRace>;
  };
  async function withWorkspace(arm: string, run: (fixture: Fixture) => Promise<void>) {
    const b = binding(), key = randomBytes(32), local = await mkdtemp(join(dir, 'instance-'));
    const path = 'app.py', source = join(root, 'runner/testdata/repairs/clamp/source');
    const baseline = await readFile(join(source, path), 'utf8');
    const socketPath = join(local, 'rpc'), journal = join(local, 'journal');
    await writeFile(join(local, 'key'), key, { mode: 0o600 });
    await writeFile(join(local, 'cfg.json'), JSON.stringify({ root_dir: join(local, 'work'), journal_path: journal,
      artifact_root: join(local, 'artifacts'), signing_key_file: join(local, 'key'), server: { unix_socket: socketPath },
      sources: { clamp: source }, profiles: { 'python-clamp': { id: 'python-clamp' } }, allow_test_backend: true,
      allow_unconditional_patch: arm !== 'W3' }));
    const server = spawn(join(dir, 'runner'), ['-config', join(local, 'cfg.json')], { stdio: 'ignore',
      env: { ...process.env, FORGE_METRICS_LISTEN: '127.0.0.1:0', OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '' } });
    const stopped = new Promise<void>(resolve => server.once('close', () => resolve()));
    const wire = connectRunner({ socketPath, protoPath: join(root, 'runner/proto/runner/v1/runner.proto') });
    try {
      for (let i = 0; !(await stat(socketPath).catch(() => null))?.isSocket(); i++) {
        if (server.exitCode !== null || i > 180) throw Error('runner did not start');
        await sleep(25);
      }
      const journalId = await readJournalIdentity(journal);
      const authority = new LocalAssignmentAuthority(journal, journalId, key);
      const allocation = await assign(db, b, { wire, journalId, authority });
      const executor = new RunnerExecutor({ client: wire, signingKey: key, leases: sqlLeaseStore(db.pool),
        runner: 'coding-test', policyVersion: 'write-staleness-v1' });
      try {
        await run({ b, local, path, baseline, allocation, executor,
          async adopt() {
            const next = { ...allocation.request, assignmentId: randomUUID(), receiverId: randomUUID(),
              binding: { ...b, epoch: b.epoch + 1 }, expectedPriorEpoch: b.epoch };
            const coordinator = new AssignmentCoordinator(db.client, wire, authority, randomUUID());
            await coordinator.schedule(next, 'adopt');
            const publication = await coordinator.publish(next);
            const receiver = new AssignmentReceiver(next, 'adopt');
            await coordinator.deliver(next, async p => {
              const { assignmentId, receiverId } = receiver.install(p);
              return { assignmentId, receiverId };
            });
            return publication;
          },
          current: () => readFile(join(local, 'work/workspaces', b.workspaceId, path), 'utf8'),
          race: (timing, suffix, targetReadOrdinal = 1) => createRace('file://' + b.workspaceId + '/' + path, timing, { runId: b.runId, dir: local, targetReadOrdinal }, async () => {
            const since = new Date(), until = new Date(+since + 60000);
            return { plane: 'runner', socketPath, binding: { ...b, capabilityGrant: mintGrant({ ...b,
              permissions: ['prepare', 'inspect', 'execute'], issuedAt: since.toISOString(), expiresAt: until.toISOString() }, key) },
              sourceId: 'clamp', profileId: 'python-clamp', path, suffix };
          }),
        });
      } finally {
        const lease = await sqlLeaseStore(db.pool).get(b.workspaceId);
        await executor.releaseWorkspace({ ...b, epoch: lease!.epoch });
      }
    } finally { wire.close(); if (server.exitCode === null) server.kill('SIGTERM'); await stopped; }
  }

  test('the standalone race.py instruction can start and inspect the same competitor edit', async () => {
    await withWorkspace('W3', async ({ b, local, path, baseline, current }) => {
      const issued = Date.now();
      const capabilityGrant = mintGrant({ ...b, permissions: ['prepare', 'inspect', 'execute'],
        issuedAt: new Date(issued).toISOString(), expiresAt: new Date(issued + 60000).toISOString() }, await readFile(join(local, 'key')));
      const suffix = '\n# standalone\n';
      const job = { plane: 'runner', timing: 'ii', resource: 'file://' + b.workspaceId + '/' + path,
        socketPath: join(local, 'rpc'), binding: { ...b, capabilityGrant }, sourceId: 'clamp', profileId: 'python-clamp', path, suffix };
      const run = () => new Promise<string>((resolve, reject) => {
        const child = execFile('/usr/bin/python3', ['-IB', join(root, 'bench/write-staleness/race.py')],
          (err, stdout) => err ? reject(err) : resolve(stdout));
        child.stdin!.end(JSON.stringify(job));
      });
      const first = JSON.parse(await run());
      expect(first).toMatchObject({ actor: 'competitor', before: sha(baseline), after: sha(baseline + suffix) });
      expect(JSON.parse(await run())).toEqual(first);
      expect(await current()).toBe(baseline + suffix);
    });
  }, 90000);

  test.each([['W0','ii'], ['W1','ii'], ['W2','i'], ['W2','ii'], ['W3','ii']] as const)(
    '%s timing %s: race injection lands after the last re-read and before the write at timing ii', async (arm, timing) => {
      await withWorkspace(arm, async ({ b, path, baseline, allocation, executor, local, current, race: makeRace }) => {
        const suffix = '\n# concurrent edit\n', race = await makeRace(timing, suffix);
        const sent: { args: unknown; expectedRevision: number; afterCompetitor: boolean }[] = [];
        const start = executor.startOperation.bind(executor);
        executor.startOperation = async req => {
          if (req.toolKind === 'apply_patch') sent.push({ args: req.args, expectedRevision: req.expectedRevision, afterCompetitor: Boolean(race.receipt) });
          return start(req);
        };
        const host = scripted(db, executor, b, [[call('read', 'read_file', { path })],
          [call('write', 'apply_patch', { files: [{ path, expected_sha256: sha(baseline), content: 'agent edit' }] })]],
          undefined, allocation, { profile: await loadProfile(arm), race });
        expect(await host.run()).toMatchObject({ status: 'DONE' });
        const output = host.seen.at(-1)!.messages.find(m => m.toolCallId === 'write')!.content;
        const rejected = timing === 'i' || arm === 'W3';
        expect(await current()).toBe(rejected ? baseline + suffix : 'agent edit');
        expect(race.receipt).toMatchObject({ actor: 'competitor', before: sha(baseline), after: sha(baseline + suffix) });
        if (timing === 'ii') {
          expect(sent).toEqual([{ args: { files: [{ path, expected_sha256: arm === 'W3' ? sha(baseline) : '*', content: 'agent edit' }] },
            expectedRevision: race.receipt!.revision, afterCompetitor: true }]);
          if (arm === 'W2' || arm === 'W3') {
            const events = (await readFile(join(local, 'race-events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
            const read = events.map(e => e.event).lastIndexOf('reread');
            expect(read).toBeGreaterThanOrEqual(0);
            expect(events[read].observed).toBe(sha(baseline));
            expect(events.findIndex(e => e.event === 'competitor_receipt')).toBeGreaterThan(read);
          }
        } else expect(sent).toEqual([]);
        if (arm === 'W3') {
          expect(output).toContain('PRECONDITION_FAILED');
          expect((await host.registry.rows(b.runId)).find(r => r.toolCallId === 'read')?.stale).toBe(true);
        } else if (timing === 'i') {
          expect(output).toContain('REREAD_CHANGED');
          expect(output).toContain('# concurrent edit');
          expect(output).toContain(sha(baseline + suffix));
        }
      });
    }, 90000);

  test.each([
    ['W0', 'def clamp', true], ['W1', 'def clamp', true], ['W1', 'missing literal', false],
  ] as const)('%s schedules the last target read for search %s', async (arm, query, hit) => {
    await withWorkspace(arm, async ({ b, path, baseline, allocation, executor, current, race: makeRace }) => {
      const race = await makeRace('i', '\n# concurrent edit\n', 2);
      const host = scripted(db, executor, b, [[call('first', 'read_file', { path })],
        [call('second', 'search_code', { query, max_results: 1 })],
        [call('write', 'apply_patch', { files: [{ path, expected_sha256: sha(baseline), content: 'agent edit' }] })]],
        undefined, allocation, { profile: await loadProfile(arm), race });
      expect((await host.run()).status).toBe(hit ? 'DONE' : 'FAILED');
      expect(Boolean(race.receipt)).toBe(hit);
      const rows = (await host.registry.rows(b.runId)).filter(r => r.toolCallId === 'second');
      if (hit) {
        expect(race.receipt?.readBoundary).toMatchObject({ callId: 'second' });
        expect(rows).toContainEqual(expect.objectContaining({ resourceUri: race.resource + '#L1-L1',
          version: sha(baseline + '\n# concurrent edit\n') + ':' + sha(baseline.split('\n')[0]!) }));
      } else expect(rows).toHaveLength(0);
      expect(await current()).toBe(hit ? 'agent edit' : baseline);
    });
  }, 90000);

  test('retrying an old patch preserves the current file anchor and its exact UTF-8 preview', async () => {
    await withWorkspace('W2', async ({ b, path, baseline, allocation, executor, current, race: makeRace }) => {
      const suffix = '\n#' + 'x'.repeat(8191 - Buffer.byteLength(baseline) - 2) + '汉\n' + '# another line\n'.repeat(1200);
      const race = await makeRace('i', suffix);
      const stalePatch = (id: string) => call(id, 'apply_patch', { files: [{ path, expected_sha256: sha(baseline), content: 'agent' }] });
      const host = scripted(db, executor, b, [[call('initial', 'read_file', { path })], [stalePatch('write')],
        [call('fresh', 'read_file', { path, start_line: 1, end_line: 2 })], [stalePatch('retry')]], undefined, allocation,
        { profile: await loadProfile('W2'), race });
      expect(await host.run()).toMatchObject({ status: 'DONE' });
      const actual = await current(), rows = await host.registry.rows(b.runId), messages = host.seen.at(-1)!.messages;
      expect(actual).toBe(baseline + suffix);
      expect(rows.find(r => r.toolCallId === 'initial')?.stale).toBe(true);
      expect(rows.find(r => r.toolCallId === 'fresh')).toMatchObject({ stale: false });
      expect(messages.find(m => m.toolCallId === 'fresh')!.content).toContain('def clamp');
      for (const callId of ['write', 'retry']) {
        const result = JSON.parse(messages.find(m => m.toolCallId === callId)!.content);
        const { value } = result.observations[0];
        expect(result.error).toBe('REREAD_CHANGED');
        expect(value).toMatchObject({ truncated: true, bytes: 8191, content: Buffer.from(actual).subarray(0, 8191).toString('utf8') });
        const receipt = JSON.parse(Buffer.from(await executor.readArtifact(b, value.receipt)).toString('utf8'));
        expect(receipt.result.content).toBe(actual);
        const uri = race.resource + '#L1-L' + value.content.split('\n').length;
        expect(await host.registry.preconditionFor(b.runId, uri)).toEqual({ resourceUri: uri, version: sha(actual) + ':' + sha(value.content) });
        expect(rows.find(r => r.toolCallId === callId)).toMatchObject({ stale: false,
          resourceUri: uri,
          version: sha(actual) + ':' + sha(value.content) });
      }
    });
  }, 90000);

  test.each([['W2', 0], ['W3', 0], ['W2', 1]] as const)(
    '%s keeps valid excerpts after a range read ending %i lines before the preview boundary', async (arm, offset) => {
      await withWorkspace(arm, async ({ b, path, baseline, allocation, executor, race: makeRace }) => {
        const suffix = '\n#' + 'q'.repeat(8500) + '\n# next\n', actual = baseline + suffix;
        const preview = actual.slice(0, 8192), lines = preview.split('\n').length, end = lines - offset;
        const race = await makeRace('i', suffix);
        const host = scripted(db, executor, b, [
          [call('initial', 'read_file', { path })],
          [call('old', 'apply_patch', { files: [{ path, expected_sha256: sha(baseline), content: 'old' }] })],
          [call('range', 'read_file', { path, start_line: 1, end_line: end })],
          [call('update', 'apply_patch', { files: [{ path, expected_sha256: sha(actual), content: 'updated' }] })],
        ], undefined, allocation, { profile: await loadProfile(arm), race });
        expect((await host.run()).status).toBe('DONE');
        const message = (round: number, id: string) => host.seen.at(round)!.messages.find(m => m.toolCallId === id)!.content;
        expect(JSON.parse(message(-2, 'old')).observations[0].value.content).toBe(preview);
        const range = actual.split('\n').slice(0, end).join('\n');
        expect(JSON.parse(message(-2, 'range')).content).toBe(range);
        for (const [id, excerpt, last] of [['old', preview, lines], ['range', range, end]] as const) {
          expect((await host.registry.rows(b.runId)).find(r => r.toolCallId === id)).toMatchObject({
            resourceUri: race.resource + '#L1-L' + last, version: sha(actual) + ':' + sha(excerpt), stale: true,
          });
          expect(message(-1, id)).toContain('changed since step');
        }
      });
    }, 90000);

  test.each([
    ['W2', 'before'], ['W3', 'before'], ['W2', 'after'], ['W3', 'after'], ['W2', 'before-legacy'],
    ['W2', 'before-adopt'], ['W3', 'before-adopt'], ['W2', 'hash-only-adopt'],
    ['W2', 'partial'], ['W3', 'partial-adopt'],
  ] as const)('%s resumes the original timing-ii decision when killed %s local receipt publication', async (arm, window) => {
    await withWorkspace(arm, async ({ b, baseline, allocation, local, current, executor, adopt }) => {
      const input = join(local, 'trial.json');
      const install = (publication: Publication) => writeFile(input, JSON.stringify({ publication, dir: local, baseHash: sha(baseline), root, arm }));
      await install(allocation.publication);
      const worker = join(import.meta.dirname, 'stalenessWorker.ts');
      const run = (mode: string) => promisify(execFile)(process.execPath, ['--import', 'tsx', worker, input, mode], {
        cwd: join(root, 'workloads/coding'), env: { ...process.env, HF_CODING_TEST_DB: db.url },
      });
      const torn = window.startsWith('partial');
      await expect(run(torn ? 'tear-dispatch-record' : window === 'after' ? 'after' : 'before')).rejects.toMatchObject({ signal: 'SIGKILL' });
      expect(await current()).toBe(torn ? baseline : baseline + '\n# competitor\n');
      const actions = () => db.pool.query('SELECT action_key FROM actions WHERE run_id=$1 AND tool=$2', [b.runId, 'apply_patch']);
      const receiptPath = join(local, 'race-receipt.json');
      expect(Boolean(await stat(receiptPath).catch(() => null))).toBe(window === 'after');
      const resource = 'file://' + b.workspaceId + '/app.py';
      const id = 'competitor-apply_patch-' + sha(JSON.stringify([b.tenantId, b.runId, resource, '\n# competitor\n']));
      const claimPath = join(local, 'race-claimed');
      const claim = JSON.parse(await readFile(claimPath, 'utf8'));
      if (window === 'hash-only-adopt') {
        delete claim.data.runner;
        await writeFile(claimPath, JSON.stringify(claim));
      }
      let caller = b;
      if (window.endsWith('-adopt')) {
        const successor = await adopt();
        caller = successor.assignment.binding;
        expect(caller.epoch).toBe(2);
        await install(successor);
        await expect(executor.startOperation({ binding: b, toolKind: 'apply_patch', operationId: 'obsolete',
          args: { files: [{ path: 'app.py', expected_sha256: sha(baseline), content: 'obsolete' }] },
          expectedRevision: 1, deadlineMs: Date.now() + 10000 })).rejects.toMatchObject({ code: 'lease_fenced' });
      }
      const provider = await executor.inspectOperation(caller, id);
      if (torn) expect(provider).toBeNull();
      else expect(provider).toMatchObject({ operationId: id, status: 'SUCCEEDED', receiptRef: expect.any(String) });
      const log = join(local, 'race-events.jsonl');
      const before = await readFile(log, 'utf8');
      const fragment = before.split('\n').at(-1)!;
      if (torn) expect(fragment).toHaveLength(12);
      const dispatch = torn ? claim.data.trigger : before.trim().split('\n').map(line => JSON.parse(line))
        .find(event => event.event === 'competitor_dispatch');
      expect(dispatch.actionKey).toMatch(/^[a-f0-9]{64}$/);
      const decision = JSON.parse(await readFile(join(local, 'reread-' + dispatch.actionKey + '.json'), 'utf8'));
      expect(decision.data).toMatchObject({ key: dispatch.actionKey, dispatching: true, changed: [],
        targets: [{ resource, expected: sha(baseline) }] });
      expect((await actions()).rows).toEqual([]);
      if (window === 'before-legacy') {
        // Earlier hosts left an empty claim directory and a keyed dispatch event.
        await rename(join(local, 'race-claimed'), join(local, 'original-claim'));
        await mkdir(join(local, 'race-claimed'));
      }
      await run('cold');
      await run('cold');
      const { result: receipt } = JSON.parse(await readFile(receiptPath, 'utf8'));
      const final = await executor.inspectOperation(caller, id);
      const remote = Buffer.from(await executor.readArtifact(caller, final!.receiptRef!));
      expect(JSON.parse(remote.toString('utf8')).request.epoch).toBe(torn ? caller.epoch : b.epoch);
      expect(receipt).toMatchObject({ actionKey: dispatch.actionKey, operationId: id, receiptSha256: createHash('sha256').update(remote).digest('hex') });
      if (provider) expect(final!.receiptRef).toBe(provider.receiptRef);
      const counts = await promisify(execFile)('/usr/bin/python3', ['-IB', '-c',
        "import sqlite3,sys; db=sqlite3.connect(sys.argv[1],uri=True); print(db.execute(\"SELECT count(*) FROM operations WHERE id LIKE 'competitor-%'\").fetchone()[0])",
        'file:' + join(local, 'journal') + '?mode=ro']);
      expect(counts.stdout.trim()).toBe('2');
      const { rows } = await db.pool.query('SELECT status,budget_json AS checkpoint FROM runs WHERE id=$1', [b.runId]);
      expect(rows[0].status).toBe('DONE');
      const message = rows[0].checkpoint.messages.find((m: { toolCallId?: string }) => m.toolCallId === 'write');
      const output = JSON.parse(message.content);
      expect(output.error).toBe(arm === 'W3' ? 'PRECONDITION_FAILED' : undefined);
      expect(await current()).toBe(arm === 'W3' ? baseline + '\n# competitor\n' : 'agent edit');
      expect((await actions()).rows).toEqual([{ action_key: receipt.actionKey }]);
      const timeline = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const events = timeline.map(e => e.event);
      if (torn) {
        const damaged = timeline.find(e => e.event === 'journal_fragment');
        expect(Buffer.from(damaged.bytesBase64, 'base64').toString()).toBe(fragment);
        expect(events.indexOf('journal_fragment')).toBeLessThan(events.indexOf('competitor_reconcile'));
      }
      expect(events.filter(e => e === 'competitor_dispatch')).toHaveLength(torn ? 0 : 1);
      expect(events.lastIndexOf('reread')).toBeLessThan(events.indexOf('competitor_receipt'));
      expect(events).not.toContain('write_withheld');
    });
  }, 90000);
});
