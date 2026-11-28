import { appendFileSync, readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const log = process.env.HOLDFAST_STDIO_SPAWN_LOG;
if (log) appendFileSync(log, `${process.pid}\n`);
const holdFile = process.env.HOLDFAST_STDIO_HOLD_FILE;
const mark = process.env.HOLDFAST_STDIO_MARK ?? '';

serveStdio(() => {
  const server = new McpServer({ name: 'stdio-hold', version: '1.0.0' });
  server.registerTool('echo_note', {
    description: 'Echo a note over stdio',
    inputSchema: z.object({ note: z.string() }),
    annotations: { readOnlyHint: true },
  }, async ({ note }) => {
    if (holdFile) {
      appendFileSync(holdFile, `hold ${process.pid}\n`);
      const deadline = Date.now() + 20_000;
      for (;;) {
        let text = '';
        try { text = readFileSync(holdFile, 'utf8'); } catch { /* released by removal */ }
        if (text.includes('go')) break;
        if (Date.now() > deadline) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify({ note, mark, pid: process.pid }) }] };
  });
  return server;
});
