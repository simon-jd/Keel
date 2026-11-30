import { createHash } from 'node:crypto';

const HEX = '0123456789abcdef';
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** Exact JSON number text. Go's encoding/json keeps json.Number bytes, including integers past 2^53. */
export class JsonNumber {
  readonly text: string;
  constructor(text: string) {
    if (!JSON_NUMBER.test(text)) throw new Error('invalid JSON number');
    this.text = text;
  }
}

/** Go encoding/json string encoding: HTML-escaped, U+2028/U+2029 escaped, other non-ASCII left as UTF-8. */
export function goJsonString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp === 0x22 || cp === 0x5c) out += '\\' + ch;
    else if (cp === 0x08) out += '\\b';
    else if (cp === 0x0c) out += '\\f';
    else if (cp === 0x0a) out += '\\n';
    else if (cp === 0x0d) out += '\\r';
    else if (cp === 0x09) out += '\\t';
    else if (cp < 0x20) out += '\\u00' + HEX[cp >> 4] + HEX[cp & 0xf];
    else if (cp === 0x3c) out += '\\u003c';
    else if (cp === 0x3e) out += '\\u003e';
    else if (cp === 0x26) out += '\\u0026';
    else if (cp === 0x2028) out += '\\u2028';
    else if (cp === 0x2029) out += '\\u2029';
    else out += ch;
  }
  return out + '"';
}

// encoding/json sorts object keys with byte-wise UTF-8 order, which differs
// from JavaScript's UTF-16 sort for supplementary characters.
function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function formatFloat(n: number): string {
  if (!Number.isFinite(n)) throw new Error('non-finite number');
  if (Object.is(n, -0)) return '-0';
  if (Number.isSafeInteger(n)) return String(n);
  const abs = Math.abs(n);
  if (abs !== 0 && (abs < 1e-6 || abs >= 1e21)) {
    // encoding/json keeps strconv's exponent sign, so 1e21 is "1e+21".
    return n.toExponential().replace(/e-0(\d)$/, 'e-$1');
  }
  return n.toString();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

function encode(v: unknown, depth: number): string {
  if (depth > 32) throw new Error('canonical JSON depth exceeds 32');
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'string') return goJsonString(v);
  if (typeof v === 'number') return formatFloat(v);
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof JsonNumber) return v.text;
  if (Array.isArray(v)) {
    const parts: string[] = [];
    for (const item of v) {
      if (item === undefined) throw new Error('canonical JSON cannot encode undefined');
      parts.push(encode(item, depth + 1));
    }
    return '[' + parts.join(',') + ']';
  }
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort(compareUtf8);
    const parts: string[] = [];
    for (const key of keys) {
      const child = v[key];
      if (child === undefined) throw new Error('canonical JSON cannot encode undefined');
      parts.push(goJsonString(key) + ':' + encode(child, depth + 1));
    }
    return '{' + parts.join(',') + '}';
  }
  throw new Error('canonical JSON cannot encode this value');
}

export function canonicalJson(v: unknown): string {
  return encode(v, 0);
}

export function argsSha256(v: unknown): string {
  return createHash('sha256').update(canonicalJson(v), 'utf8').digest('hex');
}

/** JSONB cannot store U+0000 or unpaired UTF-16 surrogates in strings or object keys. */
export function fitsJsonb(value: unknown): boolean {
  if (typeof value === 'string') return !/[\u0000\uD800-\uDFFF]/u.test(value);
  if (Array.isArray(value)) return value.every(fitsJsonb);
  if (value && typeof value === 'object')
    return Object.entries(value).every(([key, child]) => fitsJsonb(key) && fitsJsonb(child));
  return true;
}
