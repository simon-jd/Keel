import { describe, expect, test } from 'vitest';
import { rowsOutsideSession, textField } from './langfuseRows.js';

const attribute = 'holdfast.operation_id';
const id = 'op-1';

test('reads an exact attribute key', () => {
  expect(textField({ name: 'llm', metadata: { [attribute]: id } }, attribute)).toBe(id);
});

test('reads a metadata key that ends with the attribute name', () => {
  expect(textField({ metadata: { [`attributes.${attribute}`]: id } }, attribute)).toBe(id);
});

test('reads a nested attributes object', () => {
  expect(textField({ metadata: { attributes: { [attribute]: id } } }, attribute)).toBe(id);
});

test('unwraps a JSON-encoded string value on each of those shapes', () => {
  const encoded = JSON.stringify(id);
  expect(textField({ metadata: { [attribute]: encoded } }, attribute)).toBe(id);
  expect(textField({ metadata: { [`attributes.${attribute}`]: encoded } }, attribute)).toBe(id);
  expect(textField({ attributes: { [attribute]: encoded } }, attribute)).toBe(id);
});

test('keeps a top-level field ahead of a suffixed metadata key', () => {
  const row = {
    name: 'llm',
    traceId: 'abc',
    metadata: { 'scope.name': 'holdfast', 'resourceAttributes.service.name': 'coding' },
  };
  expect(textField(row, 'name')).toBe('llm');
  expect(textField(row, 'traceId')).toBe('abc');
});

describe('rowsOutsideSession', () => {
  const traceId = 'a'.repeat(32);
  const opId = 'b'.repeat(64);
  const since = Date.parse('2026-12-09T00:24:53.000Z');
  const explainInspect = (over: Record<string, unknown> = {}) => ({
    traceId: 'c'.repeat(32),
    name: 'holdfast.runner.server/InspectOperation',
    parentObservationId: null,
    startTime: '2026-12-09T00:24:53.480Z',
    metadata: { 'attributes.holdfast.operation_id': opId, 'attributes.rpc.method': 'InspectOperation' },
    ...over,
  });
  const scope = { traceId, explainIds: new Set([opId]), explainStartedAt: since };

  test('keeps nothing when every row is in the session trace', () => {
    expect(rowsOutsideSession([{ traceId, name: 'llm' }, { traceId, name: 'tool' }], scope)).toEqual([]);
  });

  test('accepts the root InspectOperation spans of the post-session explain call', () => {
    expect(rowsOutsideSession([{ traceId, name: 'llm' }, explainInspect()], scope)).toEqual([]);
  });

  test('reports any other span in a foreign trace', () => {
    const leaked = { traceId: 'd'.repeat(32), name: 'llm', startTime: '2026-12-09T00:24:52.000Z', metadata: { [`attributes.holdfast.operation_id`]: opId } };
    expect(rowsOutsideSession([leaked], scope)).toEqual([leaked]);
  });

  test('reports an inspect span that started before explain, has a parent, or names another operation', () => {
    const early = explainInspect({ startTime: '2026-12-09T00:24:52.999Z' });
    const child = explainInspect({ parentObservationId: '9d4414ec79a2b7b2' });
    const other = explainInspect({ metadata: { 'attributes.holdfast.operation_id': 'e'.repeat(64) } });
    expect(rowsOutsideSession([early, child, other], scope)).toEqual([early, child, other]);
  });

  test('reports a row without a trace id', () => {
    const row = { name: 'tool' };
    expect(rowsOutsideSession([row], scope)).toEqual([row]);
  });
});
