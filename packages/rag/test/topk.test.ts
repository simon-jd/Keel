import { expect, test } from 'vitest';
import { analyze, createBm25 } from '../src/bm25.js';

test('bounded selection matches exhaustive BM25 including ties and slice cutoffs', () => {
  let state = 43;
  function draw(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % n;
  }
  const words = ['credit', 'credits', 'Été', '金', 'rates', 'banks', '3.14', 'the'];
  const phrase = () => Array.from({ length: draw(13) }, () => words[draw(words.length)]).join(' ');
  const docs = Array.from({ length: 1201 }, (_, i) => ({
    id: i % 3 ? 'item-' + draw(148) : '文-' + i, text: phrase(),
  }));
  const tokens = docs.map(d => analyze(d.text));
  const avg = tokens.reduce((n, t) => n + t.length, 0) / docs.length;
  for (const { k1, b } of [{ k1: 0, b: 0 }, { k1: .9, b: .4 }, { k1: 1.2, b: 1 }]) {
    const index = createBm25(docs, { k1, b });
    for (const query of ['the', 'missing', 'credit credit', '金 rates', ...Array.from({ length: 7 }, phrase)]) {
      const terms = analyze(query).map(term => {
        const freq = tokens.map(t => t.filter(word => word === term).length);
        const df = freq.filter(Boolean).length;
        return { freq, idf: Math.log(1 + (docs.length - df + .5) / (df + .5)) };
      });
      const expected = docs.flatMap(({ id }, i) => {
        const norm = k1 * (1 - b + b * tokens[i]!.length / avg);
        let score = 0;
        for (const { freq, idf } of terms) {
          const tf = freq[i]!;
          if (tf) score += idf * tf / (tf + norm);
        }
        return score ? [{ id, score }] : [];
      }).sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
      for (const k of [NaN, -Infinity, -2, -0.5, 0, 1, 2.6, 7, 100, 1202, Infinity]) {
        expect(index.search(query, k)).toEqual(expected.slice(0, k));
      }
    }
  }
});
