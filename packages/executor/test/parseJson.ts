import { JsonNumber } from '../src/canonicalJson.js';

// Number-preserving JSON parser. JSON.parse would round integers past 2^53.
export function parseJsonValue(text: string): unknown {
  let i = 0;
  const s = text;

  function peek(): string {
    return i < s.length ? s[i]! : '';
  }
  function skip(): void {
    while (peek() === ' ' || peek() === '\n' || peek() === '\r' || peek() === '\t') i += 1;
  }
  function expect(lit: string): void {
    if (s.slice(i, i + lit.length) !== lit) throw new Error(`expected ${lit} at ${i}`);
    i += lit.length;
  }
  function parseValue(): unknown {
    skip();
    const c = peek();
    if (c === '{') return parseObject();
    if (c === '[') return parseArray();
    if (c === '"') return parseString();
    if (c === 't') { expect('true'); return true; }
    if (c === 'f') { expect('false'); return false; }
    if (c === 'n') { expect('null'); return null; }
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber();
    throw new Error(`bad json at ${i}`);
  }
  function parseObject(): Record<string, unknown> {
    i += 1;
    skip();
    const obj: Record<string, unknown> = {};
    if (peek() === '}') { i += 1; return obj; }
    for (;;) {
      skip();
      if (peek() !== '"') throw new Error('object key');
      const key = parseString();
      skip();
      if (peek() !== ':') throw new Error('colon');
      i += 1;
      obj[key] = parseValue();
      skip();
      if (peek() === ',') { i += 1; continue; }
      if (peek() === '}') { i += 1; return obj; }
      throw new Error('object');
    }
  }
  function parseArray(): unknown[] {
    i += 1;
    skip();
    const items: unknown[] = [];
    if (peek() === ']') { i += 1; return items; }
    for (;;) {
      items.push(parseValue());
      skip();
      if (peek() === ',') { i += 1; continue; }
      if (peek() === ']') { i += 1; return items; }
      throw new Error('array');
    }
  }
  function parseString(): string {
    i += 1;
    let out = '';
    for (;;) {
      if (i >= s.length) throw new Error('unterminated string');
      const c = s[i]!;
      if (c === '"') { i += 1; return out; }
      if (c === '\\') {
        i += 1;
        const e = s[i++];
        if (e === '"' || e === '\\' || e === '/') out += e;
        else if (e === 'b') out += '\b';
        else if (e === 'f') out += '\f';
        else if (e === 'n') out += '\n';
        else if (e === 'r') out += '\r';
        else if (e === 't') out += '\t';
        else if (e === 'u') {
          const hex = s.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('bad unicode escape');
          i += 4;
          const cp = Number.parseInt(hex, 16);
          if (cp >= 0xD800 && cp <= 0xDBFF && s[i] === '\\' && s[i + 1] === 'u') {
            const hex2 = s.slice(i + 2, i + 6);
            const cp2 = Number.parseInt(hex2, 16);
            if (cp2 >= 0xDC00 && cp2 <= 0xDFFF) {
              i += 6;
              out += String.fromCodePoint(((cp - 0xD800) << 10) + (cp2 - 0xDC00) + 0x10000);
              continue;
            }
          }
          out += String.fromCharCode(cp);
        } else throw new Error('bad escape');
      } else {
        out += c;
        i += 1;
      }
    }
  }
  function parseNumber(): JsonNumber {
    const start = i;
    if (peek() === '-') i += 1;
    if (peek() === '0') i += 1;
    else if (peek() >= '1' && peek() <= '9') { while (peek() >= '0' && peek() <= '9') i += 1; }
    else throw new Error('bad number');
    if (peek() === '.') {
      i += 1;
      if (!(peek() >= '0' && peek() <= '9')) throw new Error('bad fraction');
      while (peek() >= '0' && peek() <= '9') i += 1;
    }
    if (peek() === 'e' || peek() === 'E') {
      i += 1;
      if (peek() === '+' || peek() === '-') i += 1;
      if (!(peek() >= '0' && peek() <= '9')) throw new Error('bad exponent');
      while (peek() >= '0' && peek() <= '9') i += 1;
    }
    return new JsonNumber(s.slice(start, i));
  }

  const value = parseValue();
  skip();
  if (i !== s.length) throw new Error('trailing json');
  return value;
}
