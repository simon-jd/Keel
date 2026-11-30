import { createHash } from 'node:crypto';
import { request as http } from 'node:http';
import { readFileSync } from 'node:fs';
import type { SubmitRequest } from '../reconcileTypes.js';
import { ExecutorError } from '../fake.js';
import type { WorkspaceBinding } from '../types.js';

export interface Cell {
  point: number;
  trial: number;
  case: string | null;
  kernel: boolean;
  profile: 'C0' | 'C1';
  cut: string;
  run_id: string;
  tenant: string;
  runner_run: string;
  workspace: string;
  receiver: string;
  assignment: string;
  operation_id: string;
  nonce: string;
  tool_args: { record: string };
}
export interface Configuration {
  cell: Cell;
  serve: string;
  readSocket: string;
  sourceDigest: string;
  journal: string;
  deploy: string;
  directory: string;
}
export function configuration(): Configuration {
  const filename = process.env.HF_MATRIX_TRIAL;
  if (!filename) throw Error('missing trial registration');
  return JSON.parse(readFileSync(filename, 'utf8')) as Configuration;
}
export const policyVersion = 'cross-plane-faults/v1';
export const token = '__HOLDFAST_ATTEMPT_ID__';
export const binding = (cell: Cell): WorkspaceBinding =>
  ({ tenantId: cell.tenant, runId: cell.runner_run, workspaceId: cell.workspace, epoch: 1 });
export const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export function intent(c: Cell): SubmitRequest {
  if (!/^[a-f0-9]{64}$/.test(c.nonce)) throw Error('invalid trial rendezvous');
  const script = [
    'import os,time,pathlib',
    'op=' + JSON.stringify(token),
    'with open("effect.txt","a",encoding="ascii") as f:',
    ' f.write(op+"\\n"); f.flush(); os.fsync(f.fileno())',
  ];
  if (c.point === 4) {
    script.push(
      'nonce=' + JSON.stringify(c.nonce), 'root=pathlib.Path("/tmp")', 'ready=root/("ready-"+nonce)',
      'tmp=root/("pending-"+nonce)',
      'with tmp.open("w") as f:', ' f.write(nonce+" "+op); f.flush(); os.fsync(f.fileno())',
      'tmp.replace(ready)', 'release=root/("release-"+nonce)', 'end=time.monotonic()+110',
      'while time.monotonic()<end:', ' if release.exists() and release.read_text()==nonce+" "+op: break',
      ' time.sleep(.05)', 'else: raise TimeoutError("held command was not released")');
  } else
    script.push('time.sleep(3)');
  const request: SubmitRequest = {
    runId: c.run_id,
    actionKey: c.operation_id,
    binding: binding(c),
    toolKind: 'run_command',
    operationIdToken: token,
    args: { command: ['python', '-I', '-B', '-c', script.join('\n')] },
    expectedRevision: 1,
    timeoutMs: 120_000
  };
  if (c.kernel)
    request.toolBinding = {
      tool: 'record_effect',
      argsHash: sha(JSON.stringify(c.tool_args)),
      adapterVersion: '1'
    };
  return request;
}

export function call<T>(socket: string, bearer: string, method: string, args: unknown = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = http(
      {
        socketPath: socket,
        path: '/' + method,
        method: 'POST',
        agent: false,
        headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }
      },
      async res => {
        try {
          const chunks: Buffer[] = [];
          for await (const chunk of res) chunks.push(Buffer.from(chunk));
          const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode !== 200)
            throw new ExecutorError(
              value.code ?? 'runner_unavailable', 'matrix control: ' + (value.code ?? 'unavailable'));
          resolve(value as T);
        } catch (error) {
          reject(error);
        }
      });
    req.setTimeout(130_000, () => req.destroy(new Error('matrix control timeout')));
    req.on('error', reject);
    req.end(JSON.stringify(args));
  });
}
