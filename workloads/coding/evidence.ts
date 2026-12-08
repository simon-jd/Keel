import { createHash } from 'node:crypto';
import type { HoldfastEvidenceRegistry } from 'context/evidence';
import { fitsJsonb } from 'executor/canonicalJson';
import type { Operation } from 'executor/types';
import { hash } from 'runtime/actions';
import type { EvidenceNote } from 'runtime/evidenceChannel';
import { z } from 'zod';

export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const relativePath = z.string().min(1).refine(path => !/[\\\0]/.test(path) &&
  path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part !== '.git' && !part.startsWith('.forge-')),
  'expected a relative workspace file');
const fileRead = z.object({
  path: relativePath, start_line: z.number().int().positive(), content: z.string(), sha256: digest,
  end_line: z.number().int().positive().optional(), total_lines: z.number().int().positive().optional(),
});
const match = z.object({ path: relativePath, line: z.number().int().positive(), text: z.string() });
const hashResult = z.object({ files: z.array(z.union([
  z.object({ path: relativePath, sha256: digest, missing: z.literal(false).optional() }),
  z.object({ path: relativePath, sha256: z.literal(''), missing: z.literal(true) }),
])) });

type HashFiles = (paths: string[], signal: AbortSignal) => Promise<Operation>;
type FileReader = (path: string, signal: AbortSignal) => Promise<Operation>;
type Capture = Pick<EvidenceNote, 'runId' | 'seq' | 'tool' | 'toolCallId'>;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
type Reason = 'own_write' | 'precondition_failed';
type Anchor = { path: string; start: number; end: number; sha256: string; excerpt: string };

function searchPreview(line: string) {
  const bytes = Buffer.from(line);
  if (bytes.length <= 4096) return line;
  // encoding/json replaces each invalid byte of a split UTF-8 rune separately.
  let end = 4096;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8') + '\ufffd'.repeat(4096 - end);
}

// Use the same UTF-8 boundary for display and for authenticating a stored
// observation on cold recovery. Its URI always uses the ordinary line range.
export function rereadPreview(bytes: Buffer) {
  let end = Math.min(bytes.length, 8192);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

export class CodingEvidence {
  private readonly prefix: string;
  private readonly verified = new Set<string>();
  constructor(private readonly registry: HoldfastEvidenceRegistry, private readonly runId: string, workspaceId: string,
    private readonly hashFiles: HashFiles, private readonly readFile: FileReader) {
    this.prefix = 'file://' + workspaceId + '/';
  }
  private resource(path: string) {
    return this.prefix + path.split('/').map(encodeURIComponent).join('/');
  }
  private uri(anchor: Anchor) {
    return this.resource(anchor.path) + '#L' + anchor.start + '-L' + anchor.end;
  }
  private async hashes(paths: string[], signal: AbortSignal) {
    const op = await this.hashFiles(paths, signal);
    if (op.status !== 'SUCCEEDED') throw Error('hash_files failed during evidence refresh');
    const { files } = hashResult.parse(op.result);
    if (files.length !== paths.length || files.some((f, i) => f.path !== paths[i]))
      throw Error('hash_files returned an incomplete or reordered batch');
    return new Map(files.map(f => [f.path, f.missing ? null : f.sha256]));
  }

  // read_file without a range returns every byte of a UTF-8 source file.
  // Hash the full response before using it to authenticate any line or preview.
  private async fullFile(path: string, signal: AbortSignal, snapshot?: string) {
    const op = await this.readFile(path, signal);
    if (op.status !== 'SUCCEEDED' || (snapshot !== undefined && op.afterSha256 !== snapshot)) return null;
    const parsed = fileRead.safeParse(op.result);
    if (!parsed.success) return null;
    const file = parsed.data;
    return file.path === path && file.start_line === 1 && sha(file.content) === file.sha256 ? file : null;
  }

  private async readAnchor(args: unknown, op: Operation, signal: AbortSignal): Promise<Anchor[] | null> {
    const parsed = fileRead.safeParse(op.result);
    if (!parsed.success) return null;
    const r = parsed.data;
    const requested = z.object({ path: relativePath, start_line: z.number().optional(), end_line: z.number().optional() }).parse(args);
    const start = requested.start_line ?? 1;
    if (r.path !== requested.path || r.start_line !== start) return null;
    // A read from line 1 with no requested end is the whole file when the
    // response digest matches, whether or not end_line and total_lines are
    // present. Each of those fields, when present, must equal the line count
    // of the content; otherwise the read is not anchored. The anchor end is
    // that line count.
    if (start === 1 && requested.end_line === undefined && sha(r.content) === r.sha256) {
      const end = r.content.split('\n').length;
      if ((r.end_line !== undefined && r.end_line !== end) ||
        (r.total_lines !== undefined && r.total_lines !== end)) return null;
      return [{ path: r.path, start, end, sha256: r.sha256, excerpt: r.content }];
    }
    const snapshot = digest.safeParse(op.afterSha256);
    if (!snapshot.success) return null;
    const file = await this.fullFile(r.path, signal, snapshot.data);
    if (!file || file.sha256 !== r.sha256) return null;
    const lines = file.content.split('\n');
    // end_line on the result is the last line returned, after defaulting and
    // clamping. A result that omits it still uses the requested bound. A
    // reported end past the requested end does not match that request.
    const end = r.end_line ?? requested.end_line ?? lines.length;
    if (r.total_lines !== undefined && r.total_lines !== lines.length) return null;
    if (requested.end_line !== undefined && r.end_line !== undefined && r.end_line > requested.end_line) return null;
    if (start > end || end > lines.length || lines.slice(start - 1, end).join('\n') !== r.content) return null;
    return [{ path: r.path, start, end, sha256: file.sha256, excerpt: r.content }];
  }

  private async searchAnchors(args: unknown, op: Operation, signal: AbortSignal, target?: string) {
    const { query } = z.object({ query: z.string().min(1) }).parse(args);
    const response = z.object({ matches: z.array(z.unknown()).max(200), truncated: z.boolean().optional() }).safeParse(op.result);
    const snapshot = digest.safeParse(op.afterSha256);
    if (!response.success || !snapshot.success) return { anchors: [], result: { error: 'EVIDENCE_UNAVAILABLE' } };
    const { matches, truncated } = response.data;
    const anchors: Anchor[] = [];
    const hits = matches.map(m => match.safeParse(m));
    const paths = new Set(hits.flatMap(hit => hit.success ? [hit.data.path] : []));
    const verified = new Set<z.infer<typeof match>>();
    for (const path of paths) {
      if (target && this.resource(path) !== target) continue;
      const file = await this.fullFile(path, signal, snapshot.data);
      if (!file) continue;
      const lines = file.content.split('\n');
      for (const hit of hits) {
        if (!hit.success || hit.data.path !== path) continue;
        const m = hit.data, excerpt = lines[m.line - 1];
        // Go's ScanLines strips CR, then search clips the preview to 4096 bytes.
        const line = excerpt?.replace(/\r$/, '');
        if (excerpt === undefined || line === undefined || !fitsJsonb(m.text) || !line.includes(query) || searchPreview(line) !== m.text) continue;
        verified.add(m);
        anchors.push({ path, start: m.line, end: m.line, excerpt, sha256: file.sha256 });
      }
    }
    const visible: z.infer<typeof match>[] = [];
    const unavailable: { path?: string; line?: number; index?: number; error: string }[] = [];
    for (const [index, hit] of hits.entries()) {
      if (hit.success && verified.has(hit.data)) visible.push(hit.data);
      else {
        const location = hit.success ? { path: hit.data.path, line: hit.data.line } : { index };
        unavailable.push({ ...location, error: 'EVIDENCE_UNAVAILABLE' });
      }
    }
    return { anchors, result: { matches: visible, ...(truncated === undefined ? {} : { truncated }),
      ...(unavailable.length ? { unavailable } : {}) } };
  }

  async searchReadsTarget(resource: string, args: unknown, op: Operation, signal: AbortSignal) {
    if (op.status !== 'SUCCEEDED') return false;
    const { anchors } = await this.searchAnchors(args, op, signal, resource);
    return anchors.length > 0;
  }

  async capture(scope: Capture, args: unknown, op: Operation, signal: AbortSignal): Promise<unknown> {
    let anchors: Anchor[] | null, result = op.result;
    if (scope.tool === 'read_file') {
      anchors = await this.readAnchor(args, op, signal);
      if (anchors && !fitsJsonb(result)) {
        const file = fileRead.parse(result);
        result = { ...file, content: file.content.replaceAll('\0', '\\0'),
          content_base64: Buffer.from(file.content).toString('base64') };
      }
    }
    else ({ anchors, result } = await this.searchAnchors(args, op, signal));
    if (!anchors) return { error: 'EVIDENCE_UNAVAILABLE' };
    if (!anchors.length) return result;
    const rows = await this.active();
    await this.invalidate(rows, new Map(anchors.map(a => [a.path, a.sha256])), 'own_write');
    const items = anchors.map(a => ({ resourceUri: this.uri(a), version: a.sha256 + ':' + sha(a.excerpt) }));
    // A clipped preview and a full range can share a URI and a file
    // digest while authenticating different bytes of the same last line.
    for (const { resourceUri, version } of items) this.verified.add(resourceUri + '\0' + version);
    await this.registry.sink({ ...scope, contentHash: hash(result), writes: [], items });
    return result;
  }

  // The registry loads the latest evidence event for an ID. A PostTool display
  // change updates only the message binding, in the tool step's transaction.
  async presentationEvents(runId: string, seq: number, callId: string, content: string) {
    if (runId !== this.runId) throw Error('unexpected coding presentation');
    const rows = await this.registry.rows(runId);
    const contentHash = sha(content);
    return rows.filter(r => r.capturedSeq === seq && r.toolCallId === callId && r.resourceUri.startsWith(this.prefix) && r.contentHash !== contentHash)
      .map(({ stale: _stale, ...row }) => ({ type: 'evidence', payload: { ...row, contentHash } }));
  }

  private async active() {
    const rows = await this.registry.rows(this.runId);
    return rows.filter(row => !row.stale && row.resourceUri.startsWith(this.prefix)).map(row => {
      const suffix = row.resourceUri.slice(this.prefix.length);
      const match = /^(.*)#L([1-9]\d*)-L([1-9]\d*)(?:;bytes=0-(\d+))?$/.exec(suffix);
      if (!match) throw Error('malformed coding evidence URI');
      return { uri: row.resourceUri, path: relativePath.parse(decodeURIComponent(match[1]!)),
        start: Number(match[2]), end: Number(match[3]), prefixBytes: match[4] === undefined ? undefined : Number(match[4]) + 1, version: row.version, sha256: row.version.split(':')[0]! };
    });
  }
  private async invalidate(rows: Awaited<ReturnType<CodingEvidence['active']>>, hashes: Map<string, string | null>, reason: Reason) {
    const stale = rows.filter(r => hashes.has(r.path) && hashes.get(r.path) !== r.sha256);
    for (const uri of new Set(stale.map(r => r.uri))) await this.registry.markStale(this.runId, uri, reason);
  }
  private async refreshBatch(paths: string[], rows: Awaited<ReturnType<CodingEvidence['active']>>, signal: AbortSignal, reason: Reason) {
    const hashes = await this.hashes(paths, signal);
    await this.invalidate(rows, hashes, reason);
    // A cold instance can encounter anchors written by an older producer.
    // Verify their excerpt once before relying on hash-only refreshes.
    const unchecked = rows.filter(r => hashes.get(r.path) === r.sha256 && !this.verified.has(r.uri + '\0' + r.version));
    for (const path of new Set(unchecked.map(r => r.path))) {
      const file = await this.fullFile(path, signal), lines = file?.content.split('\n');
      for (const row of unchecked.filter(r => r.path === path)) {
        const lineRange = lines?.slice(row.start - 1, row.end).join('\n');
        let valid = file && lines && row.prefixBytes === undefined && row.start <= row.end && row.end <= lines.length &&
          lineRange !== undefined && file.sha256 + ':' + sha(lineRange) === row.version;
        if (!valid && file && row.start === 1) {
          const bytes = Buffer.from(file.content);
          const preview = rereadPreview(bytes);
          const text = preview.toString('utf8');
          // Also accept legacy anchors that included their prefix length in
          // the URI, provided the bytes and both digests are authentic.
          valid = preview.length < bytes.length && (row.prefixBytes === undefined || row.prefixBytes === preview.length) &&
            text.split('\n').length === row.end && file.sha256 + ':' + sha(text) === row.version;
        }
        if (valid) this.verified.add(row.uri + '\0' + row.version);
        else await this.registry.markStale(this.runId, row.uri, reason);
      }
    }
  }
  async retire() {
    for (const uri of new Set((await this.active()).map(row => row.uri)))
      await this.registry.markStale(this.runId, uri, 'precondition_failed');
  }
  async refresh(signal: AbortSignal, reason: Reason = 'own_write') {
    const rows = await this.active();
    const paths = [...new Set(rows.map(r => r.path))];
    // Bound the UTF-8 JSON request as well as the runner's maximum path count.
    let batch: string[] = [], bytes = 0;
    for (const path of paths) {
      const size = Buffer.byteLength(JSON.stringify(path)) + 1;
      if (batch.length && (bytes + size > 200_000 || batch.length >= 1000)) {
        await this.refreshBatch(batch, rows, signal, reason);
        batch = [];
        bytes = 0;
      }
      batch.push(path); bytes += size;
    }
    if (batch.length) await this.refreshBatch(batch, rows, signal, reason);
  }
  async conflicting(edits: { path: string; expected_sha256: string }[], signal: AbortSignal, refresh: boolean) {
    const actual = await this.hashes([...new Set(edits.map(f => f.path))], signal);
    if (refresh) await this.invalidate(await this.active(), actual, 'precondition_failed');
    return edits.filter(f => (actual.get(f.path) ?? 'absent') !== f.expected_sha256).map(f => f.path);
  }
}
