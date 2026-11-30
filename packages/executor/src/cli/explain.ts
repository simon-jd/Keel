import { fetchExplanation } from '../explainHost.js';
import type { ExplainId } from '../explain.js';

try {
  const [flag, value, ...rest] = process.argv.slice(2);
  if (rest.length || !value || !['--operation-id', '--session-id'].includes(flag ?? ''))
    throw new Error('usage');
  const id: ExplainId = flag === '--operation-id' ? { operationId: value } : { sessionId: value };
  const socket = process.env.HOLDFAST_EXPLAIN_SOCKET, token = process.env.HOLDFAST_EXPLAIN_TOKEN;
  if (!socket || !token) throw new Error('auth');
  const result = await fetchExplanation(socket, token, id);
  const json = JSON.parse(result.body);
  if (result.status === 200) {
    process.stdout.write(JSON.stringify(json) + '\n');
  } else {
    process.exitCode = result.status === 404 ? 2 : result.status === 409 ? 3 : 1;
    process.stderr.write(JSON.stringify(json) + '\n');
  }
} catch {
  process.exitCode = 1;
  process.stderr.write('{"code":"explain_unavailable"}\n');
}
