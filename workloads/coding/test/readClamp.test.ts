import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { loadAgentDefinitions } from 'agents/definitions';
import { FakeExecutor } from 'executor/fake';
import type { ModelClient, ToolCall } from 'models/types';
import { DEFAULT_SAMPLING } from 'runtime/profiles';
import { createFinishReviewer, reviewerSettings } from '../reviewer.js';
import { parseAblationProfile } from '../study/ablation.js';
import { binding, call, database, scripted } from './support.js';

const text = 'alpha\nbeta\ngamma';
const total = text.split('\n').length;
const fileSha = createHash('sha256').update(text).digest('hex');
const huge = 9007199254740991;
const path = 'note.txt';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

const READ_DESCRIPTION = 'Read an inclusive line range and the SHA-256 of the whole file. '
  + 'Both start_line and end_line are optional; omitting them reads the whole file. '
  + 'An end_line past the last line is clamped to the last line. '
  + 'The result\'s end_line and total_lines show whether the read is partial.';

const READ_PARAMETERS = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    start_line: { type: 'integer', exclusiveMinimum: 0, maximum: huge },
    end_line: { type: 'integer', exclusiveMinimum: 0, maximum: huge },
  },
  required: ['path'],
  additionalProperties: false,
};

let db: Awaited<ReturnType<typeof database>>;
beforeAll(async () => { db = await database(); }, 120000);
afterAll(async () => { await db?.close(); });

function served(args: { start_line?: number; end_line?: number }, reportBounds: boolean) {
  const lines = text.split('\n');
  const start = args.start_line ?? 1;
  const end = args.end_line === undefined ? lines.length : Math.min(args.end_line, lines.length);
  const content = lines.slice(start - 1, end).join('\n');
  return {
    path, start_line: start, content, sha256: fileSha,
    ...(reportBounds ? { end_line: end, total_lines: lines.length } : {}),
  };
}

function executor(reportBounds: boolean) {
  return new FakeExecutor({ execute(req) {
    if (req.toolKind === 'hash_files') {
      return { files: (req.args as { paths: string[] }).paths.map(name => ({ path: name, sha256: fileSha })) };
    }
    if (req.toolKind === 'read_file') return served(req.args as { start_line?: number; end_line?: number }, reportBounds);
    throw Error('unexpected ' + req.toolKind);
  } });
}

function shown(messages: { toolCallId?: string; content: string }[], id: string) {
  return JSON.parse(messages.find(message => message.toolCallId === id)!.content) as Record<string, unknown>;
}

test('the model receives end_line and total_lines for a clamped read, and that read anchors like end_line = total_lines', async () => {
  const b = binding();
  const host = scripted(db, executor(true), b, [[
    call('clamped', 'read_file', { path, start_line: 1, end_line: huge }),
    call('exact', 'read_file', { path, start_line: 1, end_line: total }),
    call('partial', 'read_file', { path, start_line: 2, end_line: huge }),
    call('partial-exact', 'read_file', { path, start_line: 2, end_line: total }),
  ]]);
  const readTool = host.workload.tools.find(tool => tool.name === 'read_file');
  expect(readTool?.definition.description).toBe(READ_DESCRIPTION);
  expect(readTool?.definition.parameters).toEqual(READ_PARAMETERS);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const messages = host.seen[1]!.messages;
  for (const id of ['clamped', 'exact']) {
    expect(shown(messages, id)).toMatchObject({ path, start_line: 1, end_line: total, total_lines: total, content: text, sha256: fileSha });
    expect(shown(messages, id).error).toBeUndefined();
  }
  const partial = 'beta\ngamma';
  for (const id of ['partial', 'partial-exact']) {
    expect(shown(messages, id)).toMatchObject({ path, start_line: 2, end_line: total, total_lines: total, content: partial, sha256: fileSha });
  }
  expect(JSON.stringify(messages)).not.toContain('EVIDENCE_UNAVAILABLE');
  const rows = await host.registry.rows(b.runId);
  const row = (id: string) => rows.find(item => item.toolCallId === id);
  const whole = `file://${b.workspaceId}/note.txt#L1-L${total}`;
  const tail = `file://${b.workspaceId}/note.txt#L2-L${total}`;
  expect(row('clamped')).toMatchObject({ resourceUri: whole, version: fileSha + ':' + sha(text), stale: false });
  expect(row('exact')).toMatchObject({ resourceUri: row('clamped')!.resourceUri, version: row('clamped')!.version, stale: false });
  expect(row('partial')).toMatchObject({ resourceUri: tail, version: fileSha + ':' + sha(partial), stale: false });
  expect(row('partial-exact')).toMatchObject({ resourceUri: row('partial')!.resourceUri, version: row('partial')!.version, stale: false });
}, 30000);

test('a read result without end_line keeps the old range rule', async () => {
  const b = binding();
  const host = scripted(db, executor(false), b, [[
    call('whole', 'read_file', { path }),
    call('ranged', 'read_file', { path, start_line: 1, end_line: 2 }),
    call('over', 'read_file', { path, start_line: 1, end_line: huge }),
  ]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const messages = host.seen[1]!.messages;
  expect(shown(messages, 'whole')).toMatchObject({ path, start_line: 1, content: text, sha256: fileSha });
  expect(shown(messages, 'whole').end_line).toBeUndefined();
  expect(shown(messages, 'ranged')).toMatchObject({ content: 'alpha\nbeta' });
  expect(shown(messages, 'over')).toEqual({ error: 'EVIDENCE_UNAVAILABLE' });
  const rows = await host.registry.rows(b.runId);
  const row = (id: string) => rows.find(item => item.toolCallId === id);
  expect(row('whole')).toMatchObject({ resourceUri: `file://${b.workspaceId}/note.txt#L1-L${total}`, version: fileSha + ':' + sha(text), stale: false });
  expect(row('ranged')).toMatchObject({ resourceUri: `file://${b.workspaceId}/note.txt#L1-L2`, version: fileSha + ':' + sha('alpha\nbeta'), stale: false });
  expect(row('over')).toBeUndefined();
}, 30000);

test('the reviewer read_file description states clamping and its model receives the clamped bounds', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const agentsDir = fileURLToPath(new URL('../agents/', import.meta.url));
  const e3 = parseAblationProfile(await readFile(root + 'bench/coding/profiles/E3.json'), 'E3.json');
  const definition = (await loadAgentDefinitions(agentsDir)).find(item => item.name === 'reviewer')!;
  const settings = reviewerSettings(e3.reviewer, {
    name: definition.name, tools: definition.tools, systemPrompt: definition.systemPrompt,
    sha256: createHash('sha256').update(await readFile(agentsDir + 'reviewer.md')).digest('hex'),
  });
  const seen: { tools: { name: string; description?: string; parameters: unknown }[] | undefined; messages: { role: string; toolCallId?: string; content: string }[] }[] = [];
  const model: ModelClient = { async *stream(request) {
    const turn = seen.length === 0
      ? { toolCalls: [call('r1', 'read_file', { path: 'limiter.py', end_line: huge }) as ToolCall] }
      : { text: 'no defect' };
    seen.push({ tools: request.tools, messages: request.messages });
    yield { ...turn, usage: { input: 3, output: 2 } };
  } };
  const reviewer = createFinishReviewer({
    settings, model, sampling: DEFAULT_SAMPLING, modelName: 'local', runId: 'run', task: 'Fix the quota boundary.',
  });
  const body = 'x = 1\n';
  const lines = body.split('\n');
  const digest = sha(body);
  const b = binding();
  const executor = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'get_diff') return { diff: 'D1' };
    if (req.toolKind === 'read_file') {
      return { path: 'limiter.py', start_line: 1, end_line: lines.length, total_lines: lines.length, content: body, sha256: digest };
    }
    if (req.toolKind === 'verify') return { exit_code: 0 };
    return { exit_code: 0 };
  } });
  const host = scripted(db, executor, b, [[call('submit', 'finish', {})]], undefined, undefined, undefined, undefined, reviewer);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const readTool = seen[0]!.tools?.find(tool => tool.name === 'read_file');
  expect(readTool?.description).toBe(READ_DESCRIPTION);
  expect(readTool?.parameters).toEqual({
    type: 'object',
    properties: {
      path: { type: 'string' },
      start_line: { type: 'integer', minimum: 1 },
      end_line: { type: 'integer', minimum: 1 },
    },
    required: ['path'],
    additionalProperties: false,
  });
  expect(shown(seen[1]!.messages, 'r1')).toEqual({
    path: 'limiter.py', start_line: 1, end_line: lines.length, total_lines: lines.length, content: body, sha256: digest,
  });
}, 30000);

test('shortcut: unbounded whole-file reads that carry bounds perform one runner read each', async () => {
  const b = binding();
  const reads: { start_line?: number; end_line?: number }[] = [];
  const exec = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'hash_files') {
      return { files: (req.args as { paths: string[] }).paths.map(name => ({ path: name, sha256: fileSha })) };
    }
    if (req.toolKind === 'read_file') {
      const args = req.args as { start_line?: number; end_line?: number };
      reads.push({
        ...(args.start_line === undefined ? {} : { start_line: args.start_line }),
        ...(args.end_line === undefined ? {} : { end_line: args.end_line }),
      });
      return served(args, true);
    }
    throw Error('unexpected ' + req.toolKind);
  } });
  const host = scripted(db, exec, b, [[
    call('bare', 'read_file', { path }),
    call('from-start', 'read_file', { path, start_line: 1 }),
  ]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  expect(reads).toEqual([{}, { start_line: 1 }]);
  const messages = host.seen[1]!.messages;
  expect(JSON.stringify(messages)).not.toContain('EVIDENCE_UNAVAILABLE');
  for (const id of ['bare', 'from-start']) {
    expect(shown(messages, id)).toMatchObject({ path, start_line: 1, end_line: total, total_lines: total, content: text, sha256: fileSha });
    expect(shown(messages, id).error).toBeUndefined();
  }
  const rows = await host.registry.rows(b.runId);
  const row = (id: string) => rows.find(item => item.toolCallId === id);
  const whole = `file://${b.workspaceId}/note.txt#L1-L${total}`;
  const version = fileSha + ':' + sha(text);
  expect(row('bare')).toMatchObject({ resourceUri: whole, version, stale: false });
  expect(row('from-start')).toMatchObject({ resourceUri: whole, version, stale: false });
}, 30000);

test('shortcut: whole-file bounds that disagree with the content are EVIDENCE_UNAVAILABLE', async () => {
  const b = binding();
  const exec = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'hash_files') {
      return { files: (req.args as { paths: string[] }).paths.map(name => ({ path: name, sha256: fileSha })) };
    }
    if (req.toolKind === 'read_file') {
      const args = req.args as { start_line?: number; end_line?: number };
      const base = served(args, true);
      if (args.start_line === 1) return { ...base, end_line: total - 1 };
      return { ...base, total_lines: total + 1 };
    }
    throw Error('unexpected ' + req.toolKind);
  } });
  const host = scripted(db, exec, b, [[
    call('bad-total', 'read_file', { path }),
    call('bad-end', 'read_file', { path, start_line: 1 }),
  ]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const messages = host.seen[1]!.messages;
  expect(shown(messages, 'bad-total')).toEqual({ error: 'EVIDENCE_UNAVAILABLE' });
  expect(shown(messages, 'bad-end')).toEqual({ error: 'EVIDENCE_UNAVAILABLE' });
  const rows = await host.registry.rows(b.runId);
  expect(rows.find(item => item.toolCallId === 'bad-total')).toBeUndefined();
  expect(rows.find(item => item.toolCallId === 'bad-end')).toBeUndefined();
}, 30000);

test('shortcut: a result end_line past the requested end_line is EVIDENCE_UNAVAILABLE', async () => {
  const b = binding();
  const exec = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'hash_files') {
      return { files: (req.args as { paths: string[] }).paths.map(name => ({ path: name, sha256: fileSha })) };
    }
    if (req.toolKind === 'read_file') {
      return { path, start_line: 1, end_line: 3, total_lines: total, content: text, sha256: fileSha };
    }
    throw Error('unexpected ' + req.toolKind);
  } });
  const host = scripted(db, exec, b, [[
    call('over-reported', 'read_file', { path, start_line: 1, end_line: 2 }),
  ]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  expect(shown(host.seen[1]!.messages, 'over-reported')).toEqual({ error: 'EVIDENCE_UNAVAILABLE' });
  const rows = await host.registry.rows(b.runId);
  expect(rows.find(item => item.toolCallId === 'over-reported')).toBeUndefined();
}, 30000);

test('ranged path: total_lines that disagree with the file are EVIDENCE_UNAVAILABLE', async () => {
  const b = binding();
  const seen = { tail: 0, clamped: 0 };
  const exec = new FakeExecutor({ execute(req) {
    if (req.toolKind === 'hash_files') {
      return { files: (req.args as { paths: string[] }).paths.map(name => ({ path: name, sha256: fileSha })) };
    }
    if (req.toolKind === 'read_file') {
      const args = req.args as { start_line?: number; end_line?: number };
      // Authenticating a ranged read re-reads the whole file with no bounds.
      if (args.start_line === undefined && args.end_line === undefined) return served(args, true);
      const base = served(args, true);
      // First call of each shape reports total_lines one past the file; the second is the control.
      if (args.start_line === 2 && args.end_line === undefined) {
        seen.tail += 1;
        return seen.tail === 1 ? { ...base, total_lines: total + 1 } : base;
      }
      if (args.start_line === 1 && args.end_line === huge) {
        seen.clamped += 1;
        return seen.clamped === 1 ? { ...base, total_lines: total + 1 } : base;
      }
      throw Error('unexpected read_file ' + JSON.stringify(args));
    }
    throw Error('unexpected ' + req.toolKind);
  } });
  // Neither request is the whole-file shortcut (start 1 or omitted, and end omitted).
  const host = scripted(db, exec, b, [[
    call('bad-tail', 'read_file', { path, start_line: 2 }),
    call('bad-clamped', 'read_file', { path, start_line: 1, end_line: huge }),
    call('good-tail', 'read_file', { path, start_line: 2 }),
    call('good-clamped', 'read_file', { path, start_line: 1, end_line: huge }),
  ]]);
  expect(await host.run()).toMatchObject({ status: 'DONE' });
  const messages = host.seen[1]!.messages;
  expect(shown(messages, 'bad-tail')).toEqual({ error: 'EVIDENCE_UNAVAILABLE' });
  expect(shown(messages, 'bad-clamped')).toEqual({ error: 'EVIDENCE_UNAVAILABLE' });
  const rows = await host.registry.rows(b.runId);
  expect(rows.find(item => item.toolCallId === 'bad-tail')).toBeUndefined();
  expect(rows.find(item => item.toolCallId === 'bad-clamped')).toBeUndefined();
  const partial = 'beta\ngamma';
  expect(shown(messages, 'good-tail')).toMatchObject({ path, start_line: 2, end_line: total, total_lines: total, content: partial, sha256: fileSha });
  expect(shown(messages, 'good-tail').error).toBeUndefined();
  expect(shown(messages, 'good-clamped')).toMatchObject({ path, start_line: 1, end_line: total, total_lines: total, content: text, sha256: fileSha });
  expect(shown(messages, 'good-clamped').error).toBeUndefined();
  const tail = `file://${b.workspaceId}/note.txt#L2-L${total}`;
  const whole = `file://${b.workspaceId}/note.txt#L1-L${total}`;
  expect(rows.find(item => item.toolCallId === 'good-tail')).toMatchObject({ resourceUri: tail, version: fileSha + ':' + sha(partial), stale: false });
  expect(rows.find(item => item.toolCallId === 'good-clamped')).toMatchObject({ resourceUri: whole, version: fileSha + ':' + sha(text), stale: false });
  expect(seen).toEqual({ tail: 2, clamped: 2 });
}, 30000);
