import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { mintGrant, type GrantClaims } from '../src/grant.js';

interface GrantFile {
  seed: number;
  grants: { keyHex: string; claims: GrantClaims; body: string; token: string }[];
}

test('mintGrant rejects a signing key shorter than 32 bytes', () => {
  const claims: GrantClaims = {
    tenantId: 'tenant',
    runId: 'run',
    workspaceId: 'ws',
    epoch: 1,
    permissions: ['inspect'],
    issuedAt: '2026-01-02T15:35:15Z',
    expiresAt: '2026-01-02T15:36:15Z',
  };
  expect(() => mintGrant(claims, new Uint8Array(0))).toThrow(/256 bits/);
  expect(() => mintGrant(claims, new Uint8Array(31))).toThrow(/256 bits/);
  const view = new Uint8Array(64).subarray(0, 31);
  expect(view.byteLength).toBe(31);
  expect(() => mintGrant(claims, view)).toThrow(/256 bits/);
  expect(mintGrant(claims, new Uint8Array(32))).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
});

test('mintGrant matches Go tokens', () => {
  const file = fileURLToPath(new URL('../testdata/grants.json', import.meta.url));
  const doc = JSON.parse(readFileSync(file, 'utf8')) as GrantFile;
  expect(doc.seed).toBe(0xB03C0A11);
  expect(doc.grants).toHaveLength(50);
  for (const row of doc.grants) {
    const parts = row.token.split('.');
    expect(parts).toHaveLength(2);
    expect(Buffer.from(parts[0]!, 'base64url').toString('utf8')).toBe(row.body);
    expect(mintGrant(row.claims, Buffer.from(row.keyHex, 'hex'))).toBe(row.token);
  }
});
