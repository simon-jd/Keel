import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Pass-through proxy between the MCP child and the real Bridge: per-route counters, the recorded request sequence,
 * and the §9.1 switches the real stack supports (replyWindow, dropPost, ttl), only where a test sets them. */
export type ProxyFaults = { replyWindow?: { gets: number }; dropPost?: boolean; ttl?: number };
export type ProxyRecord = { method: string; path: string; route: string; body: unknown; status: number };
const WITHHELD = JSON.stringify({ error: { code: 'UNAVAILABLE', message: 'injected: reply withheld' } });

export function routeOf(method: string, path: string): string {
  if (method === 'GET' && path.startsWith('/refresh-jobs/by-key/')) return 'GET /refresh-jobs/by-key';
  if (method === 'GET' && path.startsWith('/refresh-jobs/')) return 'GET /refresh-jobs/:id';
  if (method === 'POST' && /^\/refresh-plans\/[^/]+\/approvals$/.test(path)) return 'POST /approvals';
  if (method === 'GET' && path.startsWith('/comparisons/')) return 'GET /comparisons/:id';
  return `${method} ${path.replace(/^\/(releases|runs|consumers)\/.*$/, '/$1')}`;
}

export class BridgeProxy {
  url = '';
  readonly faults: ProxyFaults = {};
  readonly received: Record<string, number> = {};
  readonly forwarded: Record<string, number> = {};
  readonly records: ProxyRecord[] = [];
  private server: Server | undefined;
  private windowGets = 0;
  constructor(private readonly target: string) {}

  async start(): Promise<void> {
    this.server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server!.close(() => resolve()));
  }
  closeWindow(): void { delete this.faults.replyWindow; this.windowGets = 0; }
  reset(): void { for (const key of Object.keys(this.received)) delete this.received[key]; for (const key of Object.keys(this.forwarded)) delete this.forwarded[key]; this.records.length = 0; }
  count(route: string): number { return this.forwarded[route] ?? 0; }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://proxy');
    const route = routeOf(method, url.pathname);
    let raw = Buffer.concat(chunks);
    let body: unknown = null;
    if (raw.length) { try { body = JSON.parse(raw.toString()); } catch { body = raw.toString(); } }
    this.received[route] = (this.received[route] ?? 0) + 1;
    const send = (status: number, payload: string | Buffer, type = 'application/json') => {
      this.records.push({ method, path: url.pathname, route, body, status });
      res.writeHead(status, { 'content-type': type }); res.end(payload);
    };
    const isPost = route === 'POST /refresh-jobs';
    if (isPost && this.faults.dropPost) { delete this.faults.dropPost; send(503, WITHHELD); return; }
    if (route === 'GET /refresh-jobs/by-key' && (this.windowGets > 0 || this.windowGets === -1)) {
      if (this.windowGets > 0) this.windowGets--;
      send(503, WITHHELD); return;
    }
    if (route === 'POST /refresh-plans' && this.faults.ttl !== undefined && body && typeof body === 'object') {
      body = { ...(body as Record<string, unknown>), ttl_seconds: this.faults.ttl };
      raw = Buffer.from(JSON.stringify(body));
    }
    const headers: Record<string, string> = {};
    if (req.headers.authorization) headers['authorization'] = req.headers.authorization;
    if (raw.length) headers['content-type'] = 'application/json';
    let status = 502; let payload: Buffer = Buffer.from('');
    let type = 'application/json';
    try {
      const reply = await fetch(new URL(url.pathname + url.search, this.target), { method, headers, ...(raw.length ? { body: raw } : {}), redirect: 'manual' });
      status = reply.status; payload = Buffer.from(await reply.arrayBuffer()); type = reply.headers.get('content-type') ?? type;
      this.forwarded[route] = (this.forwarded[route] ?? 0) + 1;
    } catch { res.destroy(); return; }
    if (isPost && this.faults.replyWindow) {
      const gets = this.faults.replyWindow.gets;
      this.windowGets = gets === Infinity ? -1 : gets;
      delete this.faults.replyWindow;
      send(503, WITHHELD); return;
    }
    send(status, payload, type);
  }
}
