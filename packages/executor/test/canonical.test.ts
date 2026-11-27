import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { argsSha256, canonicalJson } from '../src/canonicalJson.js';
import { parseJsonValue } from './parseJson.js';

interface CanonFile {
  seed: number;
  cases: { raw: string; canonical: string; sha256: string }[];
}

function nesting(s: string): number {
  let depth = 0;
  let max = 0;
  let inStr = false;
  let esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') { depth += 1; if (depth > max) max = depth; }
    else if (ch === '}' || ch === ']') depth -= 1;
  }
  return max;
}

test('canonicalJson keeps encoding/json exponent signs for JavaScript numbers', () => {
  expect(canonicalJson(1e21)).toBe('1e+21');
  expect(canonicalJson(-1e21)).toBe('-1e+21');
  expect(canonicalJson(1.5e21)).toBe('1.5e+21');
  expect(canonicalJson(1e22)).toBe('1e+22');
  expect(canonicalJson(JSON.parse('{"n":1e+21}'))).toBe('{"n":1e+21}');
  expect(canonicalJson(1e-7)).toBe('1e-7');
  expect(canonicalJson(-1e-7)).toBe('-1e-7');
  expect(canonicalJson(1e-10)).toBe('1e-10');
  expect(canonicalJson(5e-324)).toBe('5e-324');
  expect(canonicalJson(1e-6)).toBe('0.000001');
  expect(canonicalJson(1e20)).toBe('100000000000000000000');
});

test('canonicalJson matches all Go goldens byte for byte', () => {
  const file = fileURLToPath(new URL('../testdata/canonical.json', import.meta.url));
  const doc = JSON.parse(readFileSync(file, 'utf8')) as CanonFile;
  expect(doc.seed).toBe(0xB03C0A11);
  expect(doc.cases).toHaveLength(200);
  const canonicals = doc.cases.map((c) => c.canonical).join('\n');
  const raws = doc.cases.map((c) => c.raw).join('\n');
  expect(canonicals).toContain('\\u003c');
  expect(canonicals).toContain('\\u003e');
  expect(canonicals).toContain('\\u0026');
  expect([...raws].some((ch) => (ch.codePointAt(0) ?? 0) > 127)).toBe(true);
  expect(canonicals).toMatch(/[0-9]{16,}/);
  expect(doc.cases.some((c) => nesting(c.canonical) >= 8)).toBe(true);
  for (const row of doc.cases) {
    const value = parseJsonValue(row.raw);
    expect(canonicalJson(value)).toBe(row.canonical);
    expect(argsSha256(value)).toBe(row.sha256);
  }
});
