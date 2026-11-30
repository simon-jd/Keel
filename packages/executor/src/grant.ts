import { createHmac } from 'node:crypto';
import { goJsonString } from './canonicalJson.js';

export interface GrantClaims {
  operationId?: string;
  transferId?: string;
  journalId?: string;
  sourceId?: string;
  profileId?: string;
  baseline?: string;
  purpose?: string;
  cleanupId?: string;
  tenantId: string;
  runId: string;
  workspaceId: string;
  epoch: number;
  permissions: readonly string[];
  issuedAt: string;
  expiresAt: string;
}

// Go's time.MarshalJSON emits RFC3339Nano with trailing fractional zeros removed.
const RFC3339_NANO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

function decimal(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('epoch must be a non-negative safe integer');
  return String(n);
}

function timeText(value: string, field: string): string {
  if (!RFC3339_NANO.test(value)) throw new Error(`${field} must be RFC3339Nano`);
  return value;
}

function stringArray(values: readonly string[]): string {
  return '[' + values.map((v) => goJsonString(v)).join(',') + ']';
}

// Field order is runner.Claims. Empty purpose and cleanup_id are omitempty.
function encodeClaims(c: GrantClaims): string {
  const parts: string[] = [];
  for (const [name, value] of [
    ['operation_id', c.operationId], ['transfer_id', c.transferId], ['journal_id', c.journalId],
    ['source_id', c.sourceId], ['profile_id', c.profileId], ['baseline', c.baseline],
  ] as const) {
    if (value !== undefined && value !== '') parts.push(goJsonString(name) + ':' + goJsonString(value));
  }
  if (c.purpose !== undefined && c.purpose !== '') parts.push(goJsonString('purpose') + ':' + goJsonString(c.purpose));
  if (c.cleanupId !== undefined && c.cleanupId !== '') parts.push(goJsonString('cleanup_id') + ':' + goJsonString(c.cleanupId));
  parts.push(goJsonString('tenant_id') + ':' + goJsonString(c.tenantId));
  parts.push(goJsonString('run_id') + ':' + goJsonString(c.runId));
  parts.push(goJsonString('workspace_id') + ':' + goJsonString(c.workspaceId));
  parts.push(goJsonString('epoch') + ':' + decimal(c.epoch));
  parts.push(goJsonString('permissions') + ':' + stringArray(c.permissions));
  parts.push(goJsonString('issued_at') + ':' + goJsonString(timeText(c.issuedAt, 'issuedAt')));
  parts.push(goJsonString('expires_at') + ':' + goJsonString(timeText(c.expiresAt, 'expiresAt')));
  return '{' + parts.join(',') + '}';
}

/** b64url(JSON claims).b64url(HMAC-SHA256 of that base64 text), matching Go Signer.sign. */
export function mintGrant(c: GrantClaims, key: Uint8Array): string {
  if (key.byteLength < 32) throw new Error('signing key needs at least 256 bits');
  const body = encodeClaims(c);
  const encoded = Buffer.from(body, 'utf8').toString('base64url');
  const mac = createHmac('sha256', Buffer.from(key)).update(encoded).digest('base64url');
  return encoded + '.' + mac;
}
