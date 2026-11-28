import { createHash } from 'node:crypto';
import { Client } from 'pg';
import { sliceTextTokens, textTokenCount } from './offload.js';

export const ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;

export interface ArtifactRef { sha256: string; bytes: number; tokens: number }
export interface ArtifactStore {
  put(tenantId: string, runId: string, body: Uint8Array, mediaType: string): Promise<ArtifactRef>;
  read(tenantId: string, runId: string, sha256: string, range?: { offsetTokens: number; lengthTokens: number }): Promise<string>;
}

const DENIED = 'a run of this tenant cannot read an artifact linked only to another tenant';

export class ArtifactError extends Error {
  readonly code: 'ARTIFACT_TOO_LARGE' | 'ARTIFACT_NOT_FOUND' | 'ARTIFACT_DENIED' | 'INVALID_ARTIFACT';
  constructor(code: ArtifactError['code'], message: string) {
    super(message);
    this.name = 'ArtifactError';
    this.code = code;
  }
}

function decode(body: Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(body); }
  catch { throw new ArtifactError('INVALID_ARTIFACT', 'artifact content is not valid UTF-8'); }
}

function idsOk(tenantId: string, runId: string): boolean {
  return typeof tenantId === 'string' && tenantId.length > 0 && typeof runId === 'string' && runId.length > 0;
}

async function withClient<T>(connectionString: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString });
  await client.connect();
  try { return await work(client); }
  finally { await client.end().catch(() => {}); }
}

export function createPostgresArtifactStore(connectionString: string): ArtifactStore {
  if (typeof connectionString !== 'string' || connectionString.length === 0) throw new ArtifactError('INVALID_ARTIFACT', 'artifact store is not configured');
  return {
    async put(tenantId, runId, body, mediaType) {
      if (!idsOk(tenantId, runId)) throw new ArtifactError('INVALID_ARTIFACT', 'artifact tenant and run are required');
      if (!(body instanceof Uint8Array)) throw new ArtifactError('INVALID_ARTIFACT', 'artifact body must be bytes');
      if (typeof mediaType !== 'string' || mediaType.length === 0 || mediaType.length > 256) throw new ArtifactError('INVALID_ARTIFACT', 'artifact media type is invalid');
      if (body.byteLength > ARTIFACT_MAX_BYTES) throw new ArtifactError('ARTIFACT_TOO_LARGE', 'artifact exceeds 8 MiB');
      const sha256 = createHash('sha256').update(body).digest('hex');
      const tokens = textTokenCount(decode(body));
      await withClient(connectionString, async client => {
        await client.query('BEGIN');
        try {
          await client.query(
            'INSERT INTO artifacts (sha256, size_bytes, media_type, content) VALUES ($1, $2, $3, $4) ON CONFLICT (sha256) DO NOTHING',
            [sha256, body.byteLength, mediaType, Buffer.from(body)],
          );
          await client.query(
            'INSERT INTO run_artifacts (run_id, sha256, tenant_id) VALUES ($1, $2, $3) ON CONFLICT (run_id, sha256) DO NOTHING',
            [runId, sha256, tenantId],
          );
          const linked = await client.query<{ tenant_id: string }>('SELECT tenant_id FROM run_artifacts WHERE run_id = $1 AND sha256 = $2', [runId, sha256]);
          if (linked.rows[0]?.tenant_id !== tenantId) throw new ArtifactError('ARTIFACT_DENIED', 'artifact is linked to a different tenant');
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          throw error;
        }
      });
      return { sha256, bytes: body.byteLength, tokens };
    },
    async read(tenantId, runId, sha256, range) {
      if (!idsOk(tenantId, runId) || !/^[0-9a-f]{64}$/.test(sha256)) throw new ArtifactError('ARTIFACT_NOT_FOUND', DENIED);
      if (range !== undefined && (!Number.isSafeInteger(range.offsetTokens) || range.offsetTokens < 0 || !Number.isSafeInteger(range.lengthTokens) || range.lengthTokens < 0)) {
        throw new ArtifactError('INVALID_ARTIFACT', 'artifact token range is invalid');
      }
      const row = await withClient(connectionString, async client => {
        const found = await client.query<{ content: Buffer }>(
          `SELECT a.content FROM artifacts a
           JOIN run_artifacts r ON r.sha256 = a.sha256
           WHERE r.run_id = $1 AND r.sha256 = $2 AND r.tenant_id = $3`,
          [runId, sha256, tenantId],
        );
        return found.rows[0];
      });
      if (!row) throw new ArtifactError('ARTIFACT_NOT_FOUND', DENIED);
      const text = decode(row.content);
      return range === undefined ? text : sliceTextTokens(text, range.offsetTokens, range.lengthTokens);
    },
  };
}
