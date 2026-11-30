import { createServer, request } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { chmod, lstat, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { explain, ExplainError, type ExplainId, type ExplainDeps } from './explain.js';

export interface ExplainPrincipal {
  token: string;
  deps: ExplainDeps
}
async function privateParent(path: string) {
  if (!isAbsolute(path) || await realpath(dirname(path)) !== dirname(path)) throw new ExplainError('forbidden');
  const p = await lstat(dirname(path));
  if (!p.isDirectory() || p.uid !== process.getuid!() || (p.mode & 0o077) !== 0)
    throw new ExplainError('forbidden');
}
function matches(token: string, wanted: string) {
  const a = Buffer.from(token), b = Buffer.from('Bearer ' + wanted);
  return a.length === b.length && timingSafeEqual(a, b);
}
function selector(v: unknown): ExplainId {
  if (!v || typeof v !== 'object' || Object.keys(v).length !== 1) throw new ExplainError('forbidden');
  if ('sessionId' in v && typeof v.sessionId === 'string') return { sessionId: v.sessionId };
  if ('operationId' in v && typeof v.operationId === 'string') return { operationId: v.operationId };
  throw new ExplainError('forbidden');
}
export async function serveExplain(path: string, principals: readonly ExplainPrincipal[]) {
  if (
    principals.some(p => p.token.length < 32) ||
    new Set(principals.map(p => p.token)).size !== principals.length)
    throw new ExplainError('forbidden');
  await privateParent(path);
  // An existing socket may still have a reader. Refuse to replace it.
  if (await lstat(path).then(() => true, e => {
    if (e.code === 'ENOENT') return false;
    throw e;
  }))
    throw new Error('read endpoint already exists');
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    try {
      const p = principals.find(p => matches(req.headers.authorization ?? '', p.token));
      if (!p || req.method !== 'POST' || req.url !== '/explain') throw new ExplainError('forbidden');
      let body = '';
      for await (const chunk of req) {
        body += String(chunk);
        if (Buffer.byteLength(body) > 512) throw new ExplainError('forbidden');
      }
      res.end(JSON.stringify(await explain(selector(JSON.parse(body)), p.deps)));
    } catch (error) {
      const e = error instanceof ExplainError ? error : new ExplainError('explain_invalid_state');
      res.statusCode =
        { forbidden: 403, not_found: 404, explain_unsettled: 409, explain_invalid_state: 500 }[e.code];
      res.end(JSON.stringify({ code: e.code, ...(e.actions ? { actions: e.actions } : {}) }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  await chmod(path, 0o600);
  const original = await lstat(path);
  return async () => {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    const current = await lstat(path).catch(() => undefined);
    if (current?.ino === original.ino && current.dev === original.dev) await unlink(path);
  };
}
export async function fetchExplanation(
  path: string, token: string, id: ExplainId): Promise<{ status: number; body: string }> {
  await privateParent(path);
  const original = await lstat(path);
  if (!original.isSocket() || original.uid !== process.getuid!() || (original.mode & 0o077) !== 0)
    throw new ExplainError('forbidden');
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath: path,
        method: 'POST',
        path: '/explain',
        agent: false,
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
      },
      async res => {
        try {
          const chunks: Buffer[] = [];
          for await (const c of res) chunks.push(Buffer.from(c));
          resolve({ status: res.statusCode ?? 500, body: Buffer.concat(chunks).toString() });
        } catch (error) {
          reject(error);
        }
      });
    req.setTimeout(30_000, () => req.destroy(new Error('reader timeout')));
    req.on('error', reject);
    req.on('socket', s => s.once('connect', async () => {
      try {
        const current = await lstat(path);
        if (current.dev !== original.dev || current.ino !== original.ino) throw new ExplainError('forbidden');
        req.end(JSON.stringify(id));
      } catch (error) {
        req.destroy(error instanceof Error ? error : new Error('endpoint changed'));
      }
    }));
  });
}
