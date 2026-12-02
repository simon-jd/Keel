// Differential test for the compaction tail change: fixtures/tail-golden.json holds, per case, the sha256 of what context
// preparation (compact and reset) and compact() produced on the code before the change. Generate it on that code with
// HOLDFAST_WRITE_TAIL_GOLDEN=<path>; without the variable the test only compares.
//
// Comparison by the oracle's class: A, A0, B, D (and below the trigger) must equal the fixture, D after removing its one
// unfit record and every other class with no unfit record at all; C, C', E must differ from it (the code before the
// change sent a request that could not fit there) and are checked by their own properties in compact-tail.test.ts.
import { readFileSync, writeFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { goldenCases, oracle, runGolden, runHash, UNCHANGED, UNFIT_MEDIA, yieldToLoop, type GoldenCase, type Klass } from './compact-tail-cases.js';

const FIXTURE = new URL('./fixtures/tail-golden.json', import.meta.url);
const WRITE = process.env.HOLDFAST_WRITE_TAIL_GOLDEN;
const CASES = goldenCases();

test('golden case labels are unique', () => {
  expect(new Set(CASES.map(item => item.label)).size).toBe(CASES.length);
});

if (WRITE) {
  test('write the golden fixture from the code before the tail change', async () => {
    const out: Record<string, string> = {};
    for (const item of CASES) {
      out[item.label] = (await runGolden(item)).hash;
      await yieldToLoop();
    }
    writeFileSync(WRITE, `${JSON.stringify(out, null, 1)}\n`);
  }, 900_000);
} else {
  const golden = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, string>;

  test('the fixture covers exactly the golden cases', () => {
    expect(Object.keys(golden).sort()).toEqual(CASES.map(item => item.label).sort());
  });

  // G7 (the seeded random shapes) is compared case by case, with the same rules, by the random property test in
  // compact-tail.test.ts, which also checks each class's own properties; it is not run a second time here.
  const families = [...new Set(CASES.map(item => item.family))].filter(family => family !== 'G7');
  for (const family of families) {
    test(`golden family ${family}: unchanged classes equal the code before the change, changed ones differ`, async () => {
      const seen: Partial<Record<Klass, number>> = {};
      for (const item of CASES.filter(entry => entry.family === family)) {
        await compare(item, seen);
        await yieldToLoop();
      }
      // Every family is in the classes it was built for (asserted per case in compare); the tally documents the mix.
      console.log(`golden ${family}: ${JSON.stringify(seen)}`);
    }, 900_000);
  }

  async function compare(item: GoldenCase, seen: Partial<Record<Klass, number>>): Promise<void> {
    const expected = golden[item.label];
    expect(expected, item.label).toMatch(/^[0-9a-f]{64}$/);
    const { hash, run } = await runGolden(item);
    if (!run) {
      expect(hash, `${item.label}: compact() keeps six and is unchanged`).toBe(expected);
      return;
    }
    if (item.kind === 'reset') {
      expect(run.store.puts.filter(put => put.media === UNFIT_MEDIA), item.label).toHaveLength(0);
      expect(hash, `${item.label}: reset is unchanged`).toBe(expected);
      return;
    }
    const verdict = oracle(item.shape, { messages: run.sink.offloadedMessages, plan: run.sink.plan, progress: run.sink.progress });
    seen[verdict.klass] = (seen[verdict.klass] ?? 0) + 1;
    expect(item.expect, `${item.label}: oracle class ${verdict.klass}`).toContain(verdict.klass);
    const unfit = run.store.puts.filter(put => put.media === UNFIT_MEDIA).length;
    if (verdict.klass === 'D') {
      expect(unfit, `${item.label}: class D stores exactly one unfit record`).toBe(1);
      expect(runHash(run, true), `${item.label}: class D is unchanged apart from the record`).toBe(expected);
      return;
    }
    expect(unfit, `${item.label}: class ${verdict.klass} stores no unfit record`).toBe(0);
    if (UNCHANGED.has(verdict.klass)) expect(hash, `${item.label}: class ${verdict.klass} is byte-identical`).toBe(expected);
    else expect(hash, `${item.label}: class ${verdict.klass} must differ from the code before the change`).not.toBe(expected);
  }
}
