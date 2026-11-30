import { readFile } from 'node:fs/promises';
import { scopedExplainReader } from '../explain.js';
import { serveExplain } from '../explainHost.js';

async function main() {
  const {
    HOLDFAST_DATABASE_URL: url,
    HOLDFAST_EXPLAIN_TENANT: tenant,
    HOLDFAST_TOKEN_FILE: file,
    HOLDFAST_EXPLAIN_SOCKET: socket,
    HOLDFAST_EXPLAIN_RUN: run
  } = process.env;
  if (
    process.argv.length !== 2 || !url || !tenant?.trim() || !file || !socket ||
    (run !== undefined && !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(run)))
    throw Error('invalid deployment binding');
  const token = (await readFile(file, 'utf8')).trim();
  const reader = scopedExplainReader(url, tenant, run);
  const close = await serveExplain(socket, [{ token, deps: { reader } }]);
  const stopped = new Promise<void>(resolve => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  process.stdout.write('ready\n');
  await stopped;
  await close();
}
main().catch(() => {
  process.stderr.write('{"code":"explain_reader_unavailable"}\n');
  process.exitCode = 1;
});
