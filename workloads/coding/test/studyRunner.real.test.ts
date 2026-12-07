import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { mintGrant } from 'executor/grant';
import { connectRunner } from 'executor/runnerClient';
import { formatGoTime } from 'executor/runnerExecutor';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const data = join(homedir(), 'Desktop/holdfast-data');
const deploy = join(data, 'runner-deploy');
const privateRoot = join(data, 'forge-private');
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

// B5.2d real-runner cases. They may stop and start the shared runner, so they
// live in this file and nowhere else. No Makefile target runs them. Skipped
// unless the supervisor sets HOLDFAST_REAL_RUNNER=1, and skipped again while
// coding-fixture evidence is being recorded. When the suite runs, beforeAll
// requires an inherited FLOCK on the configured pool.lock and every driver
// and recover child receives that descriptor. The direct command must run on
// its own, not inside make test-real or under another flock of pool.lock.
// The dispatch-gap case is a stand-in: see the comment on that test.
describe.skipIf(process.env.HOLDFAST_REAL_RUNNER !== '1' || process.env.HOLDFAST_WRITE_CODING_EVIDENCE === '1')(
  'write-staleness study runner on the deployed pool',
  () => {
    const runnerSh = join(root, 'runner/scripts/runner.sh');
    const studyPy = join(root, 'bench/write-staleness/study_runner.py');
    const runTrials = join(root, 'bench/write-staleness/run_trials.py');
    const tasksJson = join(root, 'bench/write-staleness/coding-tasks.json');
    const deployBin = join(deploy, 'bin/holdfast-runner');
    const deployJson = join(deploy, 'var/local/runner.json');
    const deployDb = join(deploy, 'var/local/runner.db');
    const markerPath = join(data, 'eval/study-runner-active.json');
    const evalRoot = join(data, 'eval/write-staleness');
    const poolLockPath = join(deploy, 'pool.lock');
    const live = new Set<ChildProcess>();
    let pin = { binary: '', runnerJson: '', leases: [] as string[][] };

    // Resolved once in beforeAll. Node marks inherited descriptors
    // close-on-exec, so a driver or recover child receives this descriptor
    // only when it is listed in stdio at the same number as HOLDFAST_POOL_FD.
    // A missing lock fails beforeAll; children never start without it.
    let poolFd = -1;

    function fdHoldsFlock(fd: number): boolean {
      let text: string;
      try {
        text = readFileSync('/proc/self/fdinfo/' + String(fd), 'utf8');
      } catch {
        return false;
      }
      return text.split('\n').some(line => line.startsWith('lock:') && line.includes('FLOCK'));
    }

    function findPoolFd(): number | null {
      let target: { dev: number; ino: number };
      try {
        const st = statSync(poolLockPath);
        target = { dev: st.dev, ino: st.ino };
      } catch {
        return null;
      }
      let names: string[];
      try {
        names = readdirSync('/proc/self/fd');
      } catch {
        return null;
      }
      for (const name of names) {
        const fd = Number(name);
        if (!Number.isInteger(fd) || fd < 3) continue;
        try {
          const st = fstatSync(fd);
          if (st.dev === target.dev && st.ino === target.ino && fdHoldsFlock(fd)) return fd;
        } catch {
          // The descriptor used to list /proc/self/fd closes during the scan.
        }
      }
      return null;
    }

    function childEnv(): NodeJS.ProcessEnv {
      if (poolFd < 0) throw new Error('pool.lock descriptor was not resolved in beforeAll');
      return { ...process.env, HOLDFAST_POOL_FD: String(poolFd) };
    }

    function withPoolFd(stdio: Array<'ignore' | 'pipe' | number>): Array<'ignore' | 'pipe' | number> {
      if (poolFd < 0) throw new Error('pool.lock descriptor was not resolved in beforeAll');
      const out = stdio.slice();
      while (out.length < poolFd) out.push('ignore');
      out[poolFd] = poolFd;
      return out;
    }
    let socketPath = '';
    let outRoot = '';
    let scratch = '';

    interface RunnerCfg { server: { unix_socket: string }; signing_key_file: string; journal_path: string }
    interface StudyMarker {
      driver: { pid: number; start_time: number; boot_id: string; pgid: number };
      study_runner_pid: number | null;
      mode: string | null;
      leases: string[][];
      saved_binary: string;
      saved_binary_sha256: string;
      tree_binary: string;
      tree_binary_sha256: string;
      runner_json_sha256: string;
      raw_output: string;
    }
    interface ScoreEvent { seq: number; kind: string; target: boolean; applied: boolean | null; basis_version: string | null }
    interface ScoreFile {
      status: string;
      receipt: { timing: string; before: string; after: string; actor: string } | null;
      coding: { verification: string; final_has_suffix: boolean; final_sha256: string | null; agent_patch_applied: boolean; original_sha256: string } | null;
      events: ScoreEvent[];
    }
    interface JournalOp { status: string; kind: string | null; policy: string | null; hashes: string[]; error: string | null }
    interface AttemptRow { event?: string; trial_id?: string; workspace_id?: string; by?: string }

    function python(code: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
      const proc = spawnSync('/usr/bin/python3', ['-I', '-c', code, ...args], { encoding: 'utf8', timeout: 30_000 });
      return {
        status: proc.status,
        stdout: proc.stdout ?? '',
        stderr: (proc.stderr ?? '') + (proc.error ? '\n' + String(proc.error) : ''),
      };
    }

    function readLeases(): string[][] {
      const proc = python(
        'import json,sqlite3,sys\n'
        + 'conn=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro", uri=True)\n'
        + 'rows=conn.execute("SELECT slot_id, workspace_id FROM volume_leases WHERE released=0").fetchall()\n'
        + 'print(json.dumps(sorted([str(a), str(b)] for a,b in rows)))\n',
        [deployDb],
      );
      if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout);
      return JSON.parse(proc.stdout) as string[][];
    }

    function journalOps(workspaceId: string): JournalOp[] {
      const proc = python(
        'import json,sqlite3,sys\n'
        + 'conn=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro", uri=True)\n'
        + 'rows=conn.execute("SELECT request_json, result_json, status FROM operations WHERE workspace_id=?", (sys.argv[2],)).fetchall()\n'
        + 'out=[]\n'
        + 'def walk(node, found):\n'
        + '    if isinstance(node, dict):\n'
        + '        if "expected_sha256" in node: found.append(node["expected_sha256"])\n'
        + '        for value in node.values(): walk(value, found)\n'
        + '    elif isinstance(node, list):\n'
        + '        for value in node: walk(value, found)\n'
        + 'for request_json, result_json, status in rows:\n'
        + '    request=json.loads(request_json)\n'
        + '    result=json.loads(result_json) if result_json else {}\n'
        + '    args=request.get("args")\n'
        + '    if isinstance(args, str):\n'
        + '        try: args=json.loads(args)\n'
        + '        except json.JSONDecodeError: args=None\n'
        + '    found=[]\n'
        + '    walk(args, found)\n'
        + '    out.append({"status": status, "kind": request.get("kind"), "policy": request.get("policy_version"), "hashes": found, "error": result.get("error") if isinstance(result, dict) else None})\n'
        + 'print(json.dumps(out))\n',
        [deployDb, workspaceId],
      );
      if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout);
      return JSON.parse(proc.stdout) as JournalOp[];
    }

    function nonterminalOps(workspaceId: string): { id: string; status: string }[] {
      const proc = python(
        'import json,sqlite3,sys\n'
        + 'conn=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro", uri=True)\n'
        + 'rows=conn.execute("SELECT id, status FROM operations WHERE workspace_id=? AND status NOT IN (\'succeeded\',\'failed\',\'cancelled\')", (sys.argv[2],)).fetchall()\n'
        + 'print(json.dumps([{"id": a, "status": b} for a,b in rows]))\n',
        [deployDb, workspaceId],
      );
      if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout);
      return JSON.parse(proc.stdout) as { id: string; status: string }[];
    }

    function socketPeer(): number | null {
      const proc = python(
        'import socket,struct,sys\n'
        + 'path=sys.argv[1]\n'
        + 'try:\n'
        + '    client=socket.socket(socket.AF_UNIX)\n'
        + '    client.settimeout(1)\n'
        + '    client.connect(path)\n'
        + '    print(struct.unpack("3i", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0])\n'
        + 'except OSError:\n'
        + '    print("")\n',
        [socketPath],
      );
      if (proc.status !== 0) throw new Error(proc.stderr || proc.stdout);
      const text = proc.stdout.trim();
      if (!text) return null;
      const pid = Number(text);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    }

    function runnerStatus(): { running: boolean; text: string } {
      const proc = spawnSync(runnerSh, ['status'], { encoding: 'utf8', timeout: 30_000 });
      const text = (proc.stdout ?? '') + (proc.stderr ?? '');
      return { running: proc.status === 0 && (proc.stdout ?? '').includes('running'), text };
    }

    function recoverCli(timeoutMs: number): { status: number | null; stdout: string; stderr: string } {
      const proc = spawnSync('/usr/bin/python3', ['-IB', studyPy, 'recover'], {
        cwd: root, encoding: 'utf8', timeout: timeoutMs, env: childEnv(),
        stdio: withPoolFd(['pipe', 'pipe', 'pipe']),
      });
      return {
        status: proc.status,
        stdout: proc.stdout ?? '',
        stderr: (proc.stderr ?? '') + (proc.error ? '\n' + String(proc.error) : ''),
      };
    }

    async function markerExists(): Promise<boolean> {
      try {
        await access(markerPath);
        return true;
      } catch {
        return false;
      }
    }

    async function readMarker(): Promise<StudyMarker | null> {
      try {
        return JSON.parse(await readFile(markerPath, 'utf8')) as StudyMarker;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    }

    async function assertPins(label: string): Promise<void> {
      expect(sha(await readFile(deployBin)), label + ' binary').toBe(pin.binary);
      expect(sha(await readFile(deployJson)), label + ' runner.json').toBe(pin.runnerJson);
      expect(readLeases(), label + ' leases').toEqual(pin.leases);
      const status = runnerStatus();
      expect(status.running, label + '\n' + status.text).toBe(true);
      await expect(access(markerPath), label + ' marker').rejects.toThrow();
    }

    async function restore(label: string): Promise<void> {
      if (!(await markerExists())) return;
      const proc = recoverCli(180_000);
      if (proc.status !== 0) throw new Error(label + ' recover exited ' + String(proc.status) + '\n' + proc.stdout + proc.stderr);
    }

    async function killGroup(child: ChildProcess): Promise<void> {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
      }
      if (child.exitCode !== null || child.signalCode !== null) return;
      await Promise.race([
        new Promise<void>(resolve => { child.once('exit', () => resolve()); }),
        delay(10_000),
      ]);
    }

    function childDone(child: ChildProcess): Promise<number | null> {
      return new Promise((resolve, reject) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve(child.exitCode);
          return;
        }
        child.once('exit', code => resolve(code));
        child.once('error', reject);
      });
    }

    function startDriver(args: string[], logPath: string): ChildProcess {
      const fd = openSync(logPath, 'a');
      try {
        // detached makes the driver its own process-group leader, which
        // StudySession.begin requires. The pool lock is listed in stdio so
        // it survives Node's spawn. The trial host stays in this group. The
        // study runner is started in its own session.
        const child = spawn('/usr/bin/python3', ['-IB', runTrials, ...args], {
          cwd: root,
          detached: true,
          stdio: withPoolFd(['ignore', fd, fd]),
          env: childEnv(),
        });
        live.add(child);
        child.once('exit', () => { live.delete(child); });
        return child;
      } finally {
        closeSync(fd);
      }
    }

    async function runDriver(args: string[], logPath: string, timeoutMs: number): Promise<void> {
      const child = startDriver(args, logPath);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const code = await Promise.race([
          childDone(child),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('driver timed out')), timeoutMs);
          }),
        ]);
        const log = await readFile(logPath, 'utf8').catch(() => '');
        if (code !== 0) throw new Error('driver exited ' + String(code) + '\n' + log.slice(-4000));
      } catch (err) {
        await killGroup(child);
        const log = await readFile(logPath, 'utf8').catch(() => '');
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(message + '\n' + log.slice(-4000));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    function codingArgs(out: string, arm: 'W0' | 'W3', script: string, gateFile?: string): string[] {
      const args = [
        '--scenario', 'coding', '--tasks', tasksJson, '--arms', arm, '--timings', 'ii',
        '--partition', 'all', '--population', 'dry-run', '--only', `window-admission/${arm}/ii`,
        '--out', out, '--scripted-model', script, '--batch-seconds', '3500',
      ];
      if (gateFile) args.push('--gate-file', gateFile, '--gate-before', 'held');
      return args;
    }

    async function makeOut(name: string): Promise<string> {
      const dir = join(outRoot, name);
      await mkdir(dir, { recursive: true });
      return dir;
    }

    function utf8(bytes: Buffer, label: string): string {
      const text = bytes.toString('utf8');
      if (!bytes.equals(Buffer.from(text))) throw new Error(label + ' is not utf-8');
      return text;
    }

    async function buildScript(arm: 'W0' | 'W3', gatePoint?: string): Promise<{ path: string; originalSha: string; racedSha: string; finalSha: string }> {
      const tasks = JSON.parse(await readFile(tasksJson, 'utf8')) as {
        suffix: string; suffix_sha256: string;
        tasks: { task_id: string; path: string; original_sha256: string; raced_sha256: string }[];
      };
      const task = tasks.tasks.find(item => item.task_id === 'window-admission');
      if (!task) throw new Error('window-admission missing from coding-tasks.json');
      const original = await readFile(join(deploy, 'sources/forge/window-admission', task.path));
      const gold = await readFile(join(privateRoot, 'gold/window-admission/tree', task.path));
      const originalSha = sha(original);
      const suffixBytes = Buffer.from(tasks.suffix);
      expect(originalSha).toBe(task.original_sha256);
      expect(sha(tasks.suffix)).toBe(tasks.suffix_sha256);
      const racedSha = sha(Buffer.concat([original, suffixBytes]));
      expect(racedSha).toBe(task.raced_sha256);
      utf8(original, task.path);
      const goldText = utf8(gold, 'gold/' + task.path);
      const finalSha = sha(arm === 'W0' ? goldText : goldText + tasks.suffix);
      const read = (id: string) => ({ id, name: 'read_file', args: { path: task.path } });
      const patch = (id: string, expected: string, content: string) => ({
        id, name: 'apply_patch', args: { files: [{ path: task.path, expected_sha256: expected, content }] },
      });
      const finish = { id: 'done', name: 'finish', args: {} };
      const turns: { point?: string; toolCalls: { id: string; name: string; args: unknown }[] }[] = arm === 'W0'
        ? [{ toolCalls: [read('r1')] }, { toolCalls: [patch('w1', originalSha, goldText)] }, { toolCalls: [read('r2')] }, { toolCalls: [finish] }]
        : [
          { toolCalls: [read('r1')] }, { toolCalls: [patch('w1', originalSha, goldText)] }, { toolCalls: [read('r2')] },
          { toolCalls: [patch('w2', racedSha, goldText + tasks.suffix)] }, { toolCalls: [read('r3')] }, { toolCalls: [finish] },
        ];
      if (gatePoint) {
        const first = turns[0];
        if (!first) throw new Error('empty script');
        turns[0] = { ...first, point: gatePoint };
      }
      const path = join(scratch, arm + (gatePoint ? '-held' : '') + '-' + randomUUID() + '.json');
      await writeFile(path, JSON.stringify({ turns }) + '\n');
      return { path, originalSha, racedSha, finalSha };
    }

    async function attempts(out: string): Promise<AttemptRow[]> {
      const text = await readFile(join(out, 'attempts.jsonl'), 'utf8');
      return text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as AttemptRow);
    }

    async function assertWindow(out: string, arm: 'W0' | 'W3', originalSha: string, racedSha: string, finalSha: string): Promise<void> {
      const trialId = `window-admission/${arm}/ii`;
      const trialDir = join(out, 'trials/window-admission', arm, 'ii');
      const score = JSON.parse(await readFile(join(trialDir, 'score-input.json'), 'utf8')) as ScoreFile;
      const spec = JSON.parse(await readFile(join(trialDir, 'trial-spec.json'), 'utf8')) as {
        coding: { database_name?: string; mode?: string } | null;
      };
      expect(spec.coding?.database_name, trialId).toMatch(/^hfdev-b5-2d-code-[a-z0-9]{12}$/);
      expect(spec.coding?.mode).toBe(arm === 'W3' ? 'plain' : 'unconditional');
      expect(score.status, trialId).toBe('completed');
      expect(score.coding?.verification, trialId).toBe('passed');
      expect(score.coding?.agent_patch_applied, trialId).toBe(true);
      expect(score.coding?.original_sha256, trialId).toBe(originalSha);
      expect(score.coding?.final_has_suffix, trialId).toBe(arm === 'W3');
      expect(score.coding?.final_sha256, trialId).toBe(finalSha);
      expect(score.receipt, trialId).toMatchObject({ timing: 'ii', actor: 'competitor', before: originalSha, after: racedSha });
      const rows = (await readFile(join(out, 'rows.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { trial_id: string; status: string });
      expect(rows.find(row => row.trial_id === trialId)?.status).toBe('completed');
      const log = await attempts(out);
      expect(log.some(row => row.event === 'prepare' && row.trial_id === trialId)).toBe(true);
      expect(log.some(row => row.event === 'start' && row.trial_id === trialId)).toBe(true);
      const released = log.filter(row => row.event === 'released' && row.trial_id === trialId);
      expect(released[released.length - 1]).toMatchObject({ by: 'driver' });
      const workspaceId = [...log].reverse().find(row => row.event === 'prepare' && row.trial_id === trialId)?.workspace_id;
      if (!workspaceId) throw new Error('prepare workspace missing for ' + trialId);
      const patches = journalOps(workspaceId).filter(op => op.policy === 'write-staleness-v1' && op.kind === 'apply_patch');
      if (arm === 'W0') {
        expect(patches, JSON.stringify(patches)).toEqual([
          expect.objectContaining({ status: 'succeeded', hashes: ['*'] }),
        ]);
      } else {
        const transcript = await readFile(join(trialDir, 'transcript.jsonl'), 'utf8');
        expect(transcript).toContain('PRECONDITION_FAILED');
        expect(patches.filter(op => op.status === 'failed'), JSON.stringify(patches)).toEqual([
          expect.objectContaining({ hashes: [originalSha], error: 'PRECONDITION_FAILED' }),
        ]);
        expect(patches.filter(op => op.status === 'succeeded'), JSON.stringify(patches)).toEqual([
          expect.objectContaining({ hashes: [racedSha] }),
        ]);
        const conflicts = score.events.filter(event => event.target && event.kind === 'conflict');
        const last = conflicts[conflicts.length - 1];
        if (!last) throw new Error('W3 produced no target conflict');
        expect(score.events.some(event => event.target && (event.kind === 'read' || event.kind === 'forced_read') && event.seq > last.seq)).toBe(true);
        expect(score.events.some(event => event.target && event.kind === 'write' && event.applied === true && event.seq > last.seq && event.basis_version === racedSha)).toBe(true);
      }
    }

    async function waitFor(label: string, timeoutMs: number, ready: () => Promise<boolean>, driver?: ChildProcess): Promise<void> {
      const started = Date.now();
      let detail = '';
      while (Date.now() - started < timeoutMs) {
        if (driver && (driver.exitCode !== null || driver.signalCode !== null)) {
          throw new Error(`driver exited before ${label}: ${driver.exitCode ?? driver.signalCode}`);
        }
        try {
          if (await ready()) return;
        } catch (err) {
          detail = err instanceof Error ? err.message : String(err);
        }
        await delay(250);
      }
      throw new Error('timed out waiting for ' + label + (detail ? '\n' + detail : ''));
    }

    async function held(out: string, child: ChildProcess): Promise<void> {
      const logPath = join(out, 'driver.log');
      try {
        await waitFor('unconditional workspace held at the gate', 720_000, async () => {
          const marker = await readMarker();
          if (!marker || marker.driver.pid !== child.pid || marker.mode !== 'unconditional' || typeof marker.study_runner_pid !== 'number') return false;
          try {
            await access(join(out, 'trials/window-admission/W0/ii/gate-waiting'));
            return true;
          } catch {
            return false;
          }
        }, child);
      } catch (err) {
        const log = await readFile(logPath, 'utf8').catch(() => '');
        const marker = await readFile(markerPath, 'utf8').catch(() => '');
        throw new Error(String(err) + '\n' + marker.slice(0, 1500) + '\n' + log.slice(-4000));
      }
    }

    // The held W0 trial must have something to recover: its prepared
    // workspace holds one lease beyond the pinned set and is not released.
    async function assertHeldLease(out: string): Promise<string> {
      const trialId = 'window-admission/W0/ii';
      const log = await attempts(out);
      const workspaceId = [...log].reverse().find(row => row.event === 'prepare' && row.trial_id === trialId)?.workspace_id;
      if (!workspaceId) throw new Error('prepare workspace missing for ' + trialId);
      const now = readLeases();
      expect(now.filter(pair => pair[1] !== workspaceId), 'leases other than the held workspace').toEqual(pin.leases);
      expect(now.filter(pair => pair[1] === workspaceId), 'held workspace lease').toHaveLength(1);
      expect(log.filter(row => row.event === 'released' && row.workspace_id === workspaceId), 'released before recover').toEqual([]);
      return workspaceId;
    }

    async function assertRecoverReleased(out: string, workspaceId: string): Promise<void> {
      const released = (await attempts(out)).filter(row => row.event === 'released' && row.workspace_id === workspaceId);
      expect(released, 'released records for ' + workspaceId).toHaveLength(1);
      expect(released[0]).toMatchObject({ by: 'recover', trial_id: 'window-admission/W0/ii' });
    }

    async function codeContainers(): Promise<string> {
      const proc = spawnSync('docker', ['ps', '-a', '--filter', 'name=^/hfdev-b5-2d-code-', '--filter', 'label=project=holdfast', '-q'], {
        encoding: 'utf8', timeout: 30_000,
      });
      if (proc.status !== 0) throw new Error((proc.stderr ?? '') + (proc.stdout ?? ''));
      return (proc.stdout ?? '').trim();
    }

    beforeAll(async () => {
      const found = findPoolFd();
      if (found === null) {
        throw new Error(
          'no open descriptor of the configured pool.lock holds a FLOCK. '
          + 'The command must run on its own, not inside `make test-real` or under another `flock` of pool.lock (a nested flock(1) waits on its own ancestor). '
          + 'cd workloads/coding && HOLDFAST_REAL_RUNNER=1 flock ~/Desktop/holdfast-data/runner-deploy/pool.lock node ../../node_modules/vitest/vitest.mjs run --pool=threads --no-file-parallelism --reporter=verbose test/studyRunner.real.test.ts',
        );
      }
      poolFd = found;
      const status = runnerStatus();
      expect(status.running, status.text).toBe(true);
      const cfg = JSON.parse(await readFile(deployJson, 'utf8')) as RunnerCfg;
      expect(cfg.journal_path).toBe(deployDb);
      socketPath = cfg.server.unix_socket;
      pin = { binary: sha(await readFile(deployBin)), runnerJson: sha(await readFile(deployJson)), leases: readLeases() };
      expect(pin.binary).toMatch(/^[a-f0-9]{64}$/);
      expect(pin.runnerJson).toMatch(/^[a-f0-9]{64}$/);
      await expect(access(markerPath)).rejects.toThrow();
      await mkdir(evalRoot, { recursive: true });
      outRoot = await mkdtemp(join(evalRoot, 'real-b52d-'));
      scratch = await mkdtemp(join(tmpdir(), 'hf-b52d-g5-'));
    }, 60_000);

    afterAll(async () => {
      for (const child of [...live]) await killGroup(child);
      if (poolFd >= 0 && await markerExists()) {
        const proc = recoverCli(180_000);
        if (proc.status !== 0) throw new Error('afterAll recover exited ' + String(proc.status) + '\n' + proc.stdout + proc.stderr);
      }
      try {
        if (pin.binary) await assertPins('end');
        const started = Date.now();
        let seen = await codeContainers();
        while (seen && Date.now() - started < 30_000) {
          await delay(1_000);
          seen = await codeContainers();
        }
        expect(seen, 'hfdev-b5-2d-code containers still present').toBe('');
      } finally {
        if (outRoot) await rm(outRoot, { recursive: true, force: true });
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    }, 240_000);

    test('window-admission W0 accepts a star patch and W3 keeps the suffix', async () => {
      const out = await makeOut('window');
      try {
        const w0 = await buildScript('W0');
        await runDriver(codingArgs(out, 'W0', w0.path), join(out, 'w0.log'), 900_000);
        await assertWindow(out, 'W0', w0.originalSha, w0.racedSha, w0.finalSha);
        const w3 = await buildScript('W3');
        await runDriver(codingArgs(out, 'W3', w3.path), join(out, 'w3.log'), 900_000);
        await assertWindow(out, 'W3', w3.originalSha, w3.racedSha, w3.finalSha);
        await assertPins('after window-admission');
      } finally {
        await restore('window-admission');
      }
    }, 1_800_000);

    function iiiArgs(out: string, arm: 'W0' | 'W3', script: string): string[] {
      return [
        '--scenario', 'coding', '--tasks', tasksJson, '--arms', arm, '--timings', 'iii',
        '--partition', 'all', '--population', 'dry-run', '--only', `window-admission/${arm}/iii`,
        '--out', out, '--scripted-model', script, '--batch-seconds', '3500',
      ];
    }

    async function rowFor(out: string, trialId: string): Promise<Record<string, unknown>> {
      const rows = (await readFile(join(out, 'rows.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
      const row = rows.find(item => item.trial_id === trialId);
      if (!row) throw new Error('missing row ' + trialId);
      return row;
    }

    test('R1 window-admission W0/iii and W3/iii reach through a forced summary', async () => {
      const out = await makeOut('window-iii');
      try {
        for (const arm of ['W0', 'W3'] as const) {
          const built = await buildScript(arm);
          await runDriver(iiiArgs(out, arm, built.path), join(out, arm + '-iii.log'), 900_000);
          const trialId = `window-admission/${arm}/iii`;
          const trialDir = join(out, 'trials/window-admission', arm, 'iii');
          const score = JSON.parse(await readFile(join(trialDir, 'score-input.json'), 'utf8')) as ScoreFile;
          expect(score.receipt, trialId).toMatchObject({ timing: 'iii' });
          const row = await rowFor(out, trialId);
          expect(row.boundary_reached, trialId).toBe(true);
          expect(await readFile(join(trialDir, 'transcript.jsonl'), 'utf8')).toContain(':compact:');
          expect(row.forced_compaction, trialId).toMatchObject({ committed: true, fallback: true });
        }
        await assertPins('after window-admission iii');
      } finally {
        await restore('window-admission');
      }
    }, 1_800_000);

    test('R2 a non-citing summary compacts without reaching', async () => {
      const out = await makeOut('window-iii-cite');
      try {
        const built = await buildScript('W0');
        const body = JSON.parse(await readFile(built.path, 'utf8')) as { turns: unknown[] };
        const path = join(scratch, 'cite-assistant-' + randomUUID() + '.json');
        await writeFile(path, JSON.stringify({ ...body, compaction: 'cite-assistant' }) + '\n');
        await runDriver(iiiArgs(out, 'W0', path), join(out, 'cite.log'), 900_000);
        const trialId = 'window-admission/W0/iii';
        const trialDir = join(out, 'trials/window-admission/W0/iii');
        const row = await rowFor(out, trialId);
        expect(row.boundary_reached, trialId).toBe(false);
        const transcript = await readFile(join(trialDir, 'transcript.jsonl'), 'utf8');
        expect(transcript).toContain(':compact:');
        expect(row.forced_compaction, trialId).toMatchObject({ committed: true, fallback: false });
        await assertPins('after non-citing iii');
      } finally {
        await restore('window-admission');
      }
    }, 1_800_000);

    test('recover while the driver is alive changes nothing', async () => {
      const out = await makeOut('live');
      let child: ChildProcess | null = null;
      try {
        const script = await buildScript('W0', 'held');
        child = startDriver(codingArgs(out, 'W0', script.path, join(out, 'release-gate')), join(out, 'driver.log'));
        await held(out, child);
        const workspaceId = await assertHeldLease(out);
        const before = await readFile(markerPath);
        const leasesBefore = readLeases();
        const studyPid = (await readMarker())?.study_runner_pid;
        expect(typeof studyPid).toBe('number');
        expect(socketPeer(), 'study runner serves before recover').toBe(studyPid);
        const statusBefore = runnerStatus();
        expect(statusBefore.running, statusBefore.text).toBe(false);
        const started = Date.now();
        const proc = recoverCli(20_000);
        expect(Date.now() - started, proc.stdout + proc.stderr).toBeLessThan(15_000);
        expect(proc.status, proc.stdout + proc.stderr).toBe(0);
        expect(proc.stdout).toContain('study in progress');
        expect(proc.stdout).toContain(String(child.pid));
        expect(Buffer.compare(await readFile(markerPath), before)).toBe(0);
        expect(readLeases()).toEqual(leasesBefore);
        expect((await readMarker())?.study_runner_pid).toBe(studyPid);
        expect(socketPeer(), 'the same study runner serves after recover').toBe(studyPid);
        expect((await attempts(out)).filter(row => row.event === 'released' && row.workspace_id === workspaceId)).toEqual([]);
        expect(sha(await readFile(deployBin))).toBe(pin.binary);
        expect(sha(await readFile(deployJson))).toBe(pin.runnerJson);
        const statusAfter = runnerStatus();
        expect(statusAfter.running, statusAfter.text).toBe(false);
      } finally {
        if (child) await killGroup(child);
        await restore('live driver');
      }
    }, 1_200_000);

    test('crash (a): killing the driver group recovers through the live study runner', async () => {
      const out = await makeOut('crash-a');
      let child: ChildProcess | null = null;
      try {
        const script = await buildScript('W0', 'held');
        child = startDriver(codingArgs(out, 'W0', script.path, join(out, 'release-gate')), join(out, 'driver.log'));
        await held(out, child);
        const workspaceId = await assertHeldLease(out);
        const studyPid = (await readMarker())?.study_runner_pid;
        expect(typeof studyPid).toBe('number');
        await killGroup(child);
        child = null;
        expect(socketPeer(), 'study runner should survive the driver group').toBe(studyPid);
        const proc = recoverCli(180_000);
        expect(proc.status, proc.stdout + proc.stderr).toBe(0);
        await assertRecoverReleased(out, workspaceId);
        await assertPins('after crash (a)');
      } finally {
        if (child) await killGroup(child);
        await restore('crash (a)');
      }
    }, 1_200_000);

    test('crash (b): killing the driver group and the study runner recovers from an unserved socket', async () => {
      const out = await makeOut('crash-b');
      let child: ChildProcess | null = null;
      try {
        const script = await buildScript('W0', 'held');
        child = startDriver(codingArgs(out, 'W0', script.path, join(out, 'release-gate')), join(out, 'driver.log'));
        await held(out, child);
        const workspaceId = await assertHeldLease(out);
        const studyPid = (await readMarker())?.study_runner_pid;
        if (typeof studyPid !== 'number') throw new Error('study runner pid missing');
        await killGroup(child);
        child = null;
        expect(socketPeer()).toBe(studyPid);
        try {
          process.kill(studyPid, 'SIGKILL');
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
        }
        await waitFor('unserved socket', 30_000, async () => (await socketPeer()) === null);
        const proc = recoverCli(180_000);
        expect(proc.status, proc.stdout + proc.stderr).toBe(0);
        await assertRecoverReleased(out, workspaceId);
        await assertPins('after crash (b)');
      } finally {
        if (child) await killGroup(child);
        await restore('crash (b)');
      }
    }, 1_200_000);

    test('an open workspace with no prepare record is refused', async () => {
      const cfg = JSON.parse(await readFile(deployJson, 'utf8')) as RunnerCfg;
      const client = connectRunner({ socketPath: cfg.server.unix_socket, protoPath: join(root, 'runner/proto/runner/v1/runner.proto') });
      const workspaceId = 'b52dg5-' + randomUUID().replace(/-/g, '').slice(0, 16);
      const runId = randomUUID();
      const tenantId = 'write-staleness';
      const raw = await makeOut('unprepared');
      let epoch = 1;
      let prepared = false;
      let payload: Buffer | null = null;
      try {
        const status = runnerStatus();
        expect(status.running, status.text).toBe(true);
        expect(socketPeer(), 'shared runner should be serving before the unprepared workspace').not.toBeNull();
        const fixtures = JSON.parse(await readFile(join(root, 'runner/configs/forge-fixtures.json'), 'utf8')) as {
          tasks: { task_id: string; source_id: string; profile_id: string }[];
        };
        const fixture = fixtures.tasks.find(item => item.task_id === 'window-admission');
        if (!fixture) throw new Error('window-admission fixture missing');
        const key = await readFile(cfg.signing_key_file);
        const grant = (permissions: string[]) => {
          const since = new Date();
          return mintGrant({
            tenantId, runId, workspaceId, epoch, permissions,
            issuedAt: formatGoTime(since), expiresAt: formatGoTime(new Date(since.getTime() + 120_000)),
          }, key);
        };
        const opened = await client.prepareWorkspace(
          { tenantId, runId, workspaceId, epoch, capabilityGrant: grant(['prepare']) },
          fixture.source_id, fixture.profile_id,
        );
        epoch = opened.epoch;
        prepared = true;
        const saved = join(raw, 'saved-holdfast-runner');
        await writeFile(saved, await readFile(deployBin));
        expect(sha(await readFile(saved))).toBe(pin.binary);
        const marker: StudyMarker = {
          driver: { pid: 999_999_999, start_time: 1, boot_id: 'not-this-boot', pgid: 999_999_998 },
          study_runner_pid: null,
          mode: null,
          leases: pin.leases,
          saved_binary: saved,
          saved_binary_sha256: pin.binary,
          tree_binary: deployBin,
          tree_binary_sha256: pin.binary,
          runner_json_sha256: pin.runnerJson,
          raw_output: raw,
        };
        payload = Buffer.from(JSON.stringify(marker, null, 2) + '\n');
        await mkdir(dirname(markerPath), { recursive: true });
        const tmp = markerPath + '.' + String(process.pid) + '.tmp';
        await writeFile(tmp, payload);
        await rename(tmp, markerPath);
        const proc = recoverCli(20_000);
        expect(proc.status, proc.stdout + proc.stderr).toBe(5);
        expect(proc.stdout + proc.stderr).toContain(workspaceId);
        expect(Buffer.compare(await readFile(markerPath), payload)).toBe(0);
        const now = readLeases();
        expect(now.some(pair => pair[1] === workspaceId), JSON.stringify(now)).toBe(true);
        expect(now.filter(pair => pair[1] !== workspaceId)).toEqual(pin.leases);
        expect(sha(await readFile(deployBin))).toBe(pin.binary);
        expect(sha(await readFile(deployJson))).toBe(pin.runnerJson);
        const still = runnerStatus();
        expect(still.running, still.text).toBe(true);
      } finally {
        try {
          if (prepared) {
            const pending = nonterminalOps(workspaceId);
            if (pending.length > 0) {
              throw new Error('refusing to stop ' + workspaceId + ' while operations are non-terminal: ' + JSON.stringify(pending));
            }
            const since = new Date();
            await client.releaseWorkspace({
              tenantId, runId, workspaceId, epoch,
              capabilityGrant: mintGrant({
                tenantId, runId, workspaceId, epoch, permissions: ['release'],
                issuedAt: formatGoTime(since), expiresAt: formatGoTime(new Date(since.getTime() + 120_000)),
              }, await readFile(cfg.signing_key_file)),
            });
            prepared = false;
          }
        } finally {
          client.close();
        }
        if (await markerExists()) {
          const again = recoverCli(180_000);
          if (again.status !== 0 || await markerExists()) {
            let current: Buffer | null = null;
            try {
              current = await readFile(markerPath);
            } catch {
              current = null;
            }
            const unchanged = current !== null && payload !== null && Buffer.compare(current, payload) === 0;
            const running = runnerStatus();
            const samePins = unchanged
              && running.running
              && sha(await readFile(deployBin)) === pin.binary
              && sha(await readFile(deployJson)) === pin.runnerJson
              && JSON.stringify(readLeases()) === JSON.stringify(pin.leases);
            // recover did not rewrite the marker and did not change the
            // deployment (lock not taken, or classify refused before any
            // write). Drop only the marker this test wrote.
            if (samePins) await rm(markerPath, { force: true });
            else throw new Error('cleanup recover exited ' + String(again.status) + '\n' + again.stdout + again.stderr);
          }
        }
        await assertPins('after unprepared workspace');
      }
    }, 180_000);

    // Stand-in, not a runner built from the tree. Open refuses a Docker backend
    // with a log policy when VolumeSlots is empty (runner/internal/runner/engine.go:51);
    // those slots are pre-provisioned ext4 images, and TestBackend does not
    // implement EnforcesStartIntent. The real Stop path is stopAndAdopt →
    // reconcileLocked(ctx, o, true) at engine.go:1103. The r6 probe
    // (~/Desktop/holdfast-data/review-scratch/PLAN-B5-6/gostop/go-test.txt,
    // TestReviewR6InspectThenStop) recorded intent 0 → cancelled / never_started /
    // container_absent after StopWorkspace, and intent 1 with no container staying
    // unknown (reconciliation_required; Release refused). The harness calls
    // recover(paths, bound_s=BOUND_S). bound_s is not a CLI option.
    test('dispatch-gap Stop cancels a never-started operation and releases it', async () => {
      const work = await mkdtemp(join(scratch, 'gap-'));
      try {
        const proc = spawnSync('/usr/bin/python3', ['-IB', join(root, 'bench/write-staleness/dispatch_gap_harness.py'), work], {
          cwd: root, encoding: 'utf8', timeout: 60_000,
        });
        const text = (proc.stdout ?? '') + (proc.stderr ?? '');
        expect(proc.status, text).toBe(0);
        const report = JSON.parse(proc.stdout ?? '{}') as {
          recover_code: number; status: string; never_started: boolean; container_absent: boolean;
          released: boolean; marker_gone: boolean; order_ok: boolean;
          dispatch_started: number; docker_start_intent: number; events: string[];
        };
        expect(report.recover_code).toBe(0);
        expect(report.status).toBe('cancelled');
        expect(report.dispatch_started).toBe(1);
        expect(report.docker_start_intent).toBe(0);
        expect(report.never_started).toBe(true);
        expect(report.container_absent).toBe(true);
        expect(report.released).toBe(true);
        expect(report.marker_gone).toBe(true);
        expect(report.order_ok).toBe(true);
        expect(report.events.indexOf('inspect')).toBeLessThan(report.events.indexOf('stop'));
        expect(report.events.indexOf('stop')).toBeLessThan(report.events.indexOf('release'));
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }, 120_000);

    // B3.3d item 3 (amendment 2026-12-03T16:42:27Z): the coding-ablation driver is
    // SIGKILLed while an episode holds a workspace; recover from a fresh process and
    // the resumed run leave the unreleased lease set at its pre-test value. The
    // resumed run closes the killed episode as an ERROR row and runs E3 through its
    // reviewer to a verified finish, without starting the killed episode again.
    test('coding ablation: SIGKILL during an episode, recover, resume', async () => {
      const ablationRoot = join(data, 'eval/coding-ablation');
      await mkdir(ablationRoot, { recursive: true });
      const out = await mkdtemp(join(ablationRoot, 'real-b33d-'));
      const runForge = join(root, 'bench/coding/run_forge_tasks.py');
      const forgeChildren: ChildProcess[] = [];
      const start = (args: string[], logPath: string): ChildProcess => {
        const fd = openSync(logPath, 'a');
        try {
          const child = spawn('/usr/bin/python3', ['-IB', runForge, ...args], {
            cwd: root, detached: true, stdio: withPoolFd(['ignore', fd, fd]), env: childEnv(),
          });
          forgeChildren.push(child);
          return child;
        } finally {
          closeSync(fd);
        }
      };
      const forgeRows = async () => (await readFile(join(out, 'rows.jsonl'), 'utf8')).trim().split('\n')
        .map(line => JSON.parse(line) as { episode_id: string; status: string; terminal: string; verified: string; reviewer_invocations: number });
      const forgeAttempts = async () => (await readFile(join(out, 'attempts.jsonl'), 'utf8')).trim().split('\n')
        .map(line => JSON.parse(line) as { event?: string; episode_id?: string; workspace_id?: string; by?: string });
      let child: ChildProcess | null = null;
      try {
        const original = await readFile(join(deploy, 'sources/forge/window-admission/limiter.py'));
        const gold = await readFile(join(privateRoot, 'gold/window-admission/tree/limiter.py'), 'utf8');
        const script = join(scratch, 'ablation-' + randomUUID() + '.json');
        await writeFile(script, JSON.stringify({
          turns: [
            { point: 'held', toolCalls: [{ id: 'r1', name: 'read_file', args: { path: 'limiter.py' } }] },
            { toolCalls: [{ id: 'w1', name: 'apply_patch', args: { files: [{ path: 'limiter.py', expected_sha256: sha(original), content: gold }] } }] },
            { toolCalls: [{ id: 'f1', name: 'finish', args: {} }] },
            { toolCalls: [{ id: 'f2', name: 'finish', args: {} }] },
            { text: 'submitted' },
          ],
          reviewer_turns: [{ text: 'limiter.py now drops requests exactly one window old; no defect found.' }],
        }) + '\n');
        const args = ['--split', 'dev', '--profile', 'E0,E3', '--only', 'window-admission', '--out', out,
          '--scripted-model', script, '--batch-seconds', '3500'];
        child = start([...args, '--gate-file', join(out, 'release-gate'), '--gate-before', 'held'], join(out, 'killed.log'));
        const driver = child;
        await waitFor('E0 episode held at the gate with a prepared workspace', 720_000, async () => {
          const marker = await readMarker();
          if (!marker || marker.driver.pid !== driver.pid || marker.mode !== 'plain' || typeof marker.study_runner_pid !== 'number') return false;
          await access(join(out, 'episodes/window-admission/E0/gate-waiting'));
          return true;
        }, driver);
        const prepared = (await forgeAttempts()).filter(row => row.event === 'prepare' && row.episode_id === 'window-admission/E0');
        expect(prepared).toHaveLength(1);
        const workspaceId = prepared[0]!.workspace_id!;
        const held = readLeases();
        expect(held.filter(pair => pair[1] !== workspaceId), 'leases besides the held episode').toEqual(pin.leases);
        expect(held.filter(pair => pair[1] === workspaceId), 'held episode lease').toHaveLength(1);
        await killGroup(driver);
        child = null;
        const proc = recoverCli(180_000);
        expect(proc.status, proc.stdout + proc.stderr).toBe(0);
        const released = (await forgeAttempts()).filter(row => row.event === 'released' && row.workspace_id === workspaceId);
        // study_runner.recover names the episode through the prepare record's trial_id.
        expect(released).toHaveLength(1);
        expect(released[0]).toMatchObject({ by: 'recover', trial_id: 'window-admission/E0' });
        await assertPins('after the ablation SIGKILL and recover');
        child = start(args, join(out, 'resumed.log'));
        const code = await childDone(child);
        child = null;
        expect(code, (await readFile(join(out, 'resumed.log'), 'utf8').catch(() => '')).slice(-4000)).toBe(0);
        const rows = await forgeRows();
        expect(rows.map(row => [row.episode_id, row.status, row.terminal])).toEqual([
          ['window-admission/E0', 'error', 'closed_unfinished'],
          ['window-admission/E3', 'completed', 'finish'],
        ]);
        expect(rows[1]).toMatchObject({ verified: 'passed', reviewer_invocations: 1 });
        const starts = (await forgeAttempts()).filter(row => row.event === 'start').map(row => row.episode_id);
        expect(starts).toEqual(['window-admission/E0', 'window-admission/E3']);
        const transcript = await readFile(join(out, 'episodes/window-admission/E3/transcript.jsonl'), 'utf8');
        expect(transcript).toContain('REVIEW_REQUIRED');
        await assertPins('after the resumed ablation run');
        const containers = spawnSync('docker', ['ps', '-a', '--filter', 'name=^/hfdev-b3-3d-code-', '--filter', 'label=project=holdfast', '-q'],
          { encoding: 'utf8', timeout: 30_000 });
        expect((containers.stdout ?? '').trim(), 'hfdev-b3-3d-code containers still present').toBe('');
      } finally {
        for (const item of forgeChildren) await killGroup(item);
        await restore('coding ablation');
        await rm(out, { recursive: true, force: true });
      }
    }, 1_800_000);
  },
);
