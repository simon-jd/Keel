import { appendFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const log = process.env.HOLDFAST_STDIO_SPAWN_LOG;
if (log) appendFileSync(log, `${process.pid}\n`);
const mark = process.env.HOLDFAST_STDIO_MARK ?? '';

serveStdio(() => {
  const server = new McpServer({ name: 'stdio-fixture', version: '1.0.0' });
  server.registerTool('echo_note', {
    description: 'Echo a note over stdio',
    inputSchema: z.object({ note: z.string() }),
    annotations: { readOnlyHint: true },
  }, async ({ note }) => ({ content: [{ type: 'text', text: JSON.stringify({ note, mark }) }] }));
  return server;
});
