import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from 'vitest';
import { GenericContainer, Wait } from 'testcontainers';
import protobuf from 'protobufjs';
import YAML from 'yaml';

const wire = protobuf.parse(readFileSync(new URL('./fixtures/otlp.proto', import.meta.url), 'utf8')).root.lookupType('ExportTraceServiceRequest');
const op = 'abcDEF_012-ok';

// Break: a span without an operation id (a text-only model call, a failed tool call) must reach Langfuse, never be
// filtered out, so the real test's every-span check can fail.
test('trace collector keeps the four categories, including spans without an operation id', async () => {
  const config = YAML.parse(readFileSync(new URL('../../../infra/otel-collector.trace.yaml', import.meta.url), 'utf8'));
  const received: Buffer[] = [];
  const server = createServer(async (request, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    received.push(Buffer.concat(chunks));
    reply.writeHead(200, { 'Content-Type': 'application/x-protobuf' });
    reply.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture bind failed');
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const ingress = probe.address();
  if (!ingress || typeof ingress === 'string') throw new Error('fixture port unavailable');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  config.receivers.otlp.protocols = { http: { endpoint: `127.0.0.1:${ingress.port}` } };
  config.exporters['otlphttp/langfuse'].endpoint = `http://127.0.0.1:${address.port}/api/public/otel`;
  config.exporters['otlphttp/langfuse'].compression = 'none';
  const span = (spanId: string, name: string, attributes: { key: string; value: object }[], extra: Record<string, unknown> = {}) => ({
    traceId: 'a'.repeat(32), spanId, name, kind: 1, startTimeUnixNano: '1000000000', endTimeUnixNano: '2000000000',
    attributes, ...extra,
  });
  const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
  const raw = { resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [
    { scope: { name: 'holdfast' }, spans: [
      span('b'.repeat(16), 'llm', [attr('holdfast.operation_id', op), attr('prompt', 'secret-token')]),
      span('c'.repeat(16), 'tool', [attr('holdfast.operation_id', op)]),
      span('d'.repeat(16), 'verify', [attr('holdfast.operation_id', op), attr('holdfast.session_id', '11111111-1111-1111-1111-111111111111')]),
      span('e'.repeat(16), 'llm', [attr('holdfast.cost_usd', '')]),
      span('a'.repeat(16), 'llm', [attr('holdfast.call_id', '11111111-1111-1111-1111-111111111111:10')]),
      span('0'.repeat(16), 'tool', [attr('holdfast.operation_id', 'bad id')]),
      span('f'.repeat(16), 'retrieval', [attr('holdfast.operation_id', op)]),
    ] },
    { scope: { name: 'holdfast/runner/internal/telemetry' }, spans: [
      span('1'.repeat(16), 'holdfast.runner.operation', [attr('holdfast.operation_id', op), attr('holdfast.tool_kind', 'verify'), attr('rpc.method', 'StartOperation')]),
      span('2'.repeat(16), 'holdfast.runner.server/StartOperation', [attr('holdfast.operation_id', op), attr('rpc.method', 'StartOperation')]),
      span('3'.repeat(16), 'holdfast.runner.server/InspectOperation', [attr('holdfast.operation_id', op)]),
      span('4'.repeat(16), 'holdfast.runner.operation', []),
    ] },
    { scope: { name: 'foreign' }, spans: [span('5'.repeat(16), 'llm', [attr('holdfast.operation_id', op)])] },
  ] }] };
  let collector: Awaited<ReturnType<GenericContainer['start']>> | undefined;
  try {
    collector = await new GenericContainer('otel/opentelemetry-collector-contrib:0.160.0')
      .withNetworkMode('host').withLabels({ 'com.holdfast.project': 'holdfast', 'com.holdfast.owner': 'codex-holdfast', purpose: 'tracing-protocol-tests' })
      .withResourcesQuota({ memory: 256 * 1024 * 1024, cpu: 1 })
      .withEnvironment({ LANGFUSE_OTLP_AUTH_BASE64: Buffer.from('fixture-public:fixture-secret').toString('base64') })
      .withCopyContentToContainer([{ content: YAML.stringify(config), target: '/tmp/holdfast-otel.yaml' }])
      .withCommand(['--config=/tmp/holdfast-otel.yaml']).withWaitStrategy(Wait.forLogMessage('Everything is ready. Begin running and processing data.')).start();
    const accepted = await fetch(`http://127.0.0.1:${ingress.port}/v1/traces`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(raw) });
    expect(accepted.status).toBe(200);
    await expect.poll(() => received.length, { timeout: 3000 }).toBe(1);
    const decoded = wire.toObject(wire.decode(received[0]!), { defaults: true, longs: Number, bytes: String });
    const names = decoded.resourceSpans.flatMap((resource: { scopeSpans: { spans: { name: string; attributes: { key: string }[] }[] }[] }) => resource.scopeSpans.flatMap(scope => scope.spans.map(span => span.name))).sort();
    expect(names).toEqual([
      'holdfast.runner.operation',
      'holdfast.runner.operation',
      'holdfast.runner.server/InspectOperation',
      'holdfast.runner.server/StartOperation',
      'llm',
      'llm',
      'tool',
      'verify',
    ]);
    expect(JSON.stringify(decoded)).toContain('11111111-1111-1111-1111-111111111111:10');
    const flat = JSON.stringify(decoded);
    expect(flat).not.toMatch(/secret-token|prompt/);
    expect(flat).toContain(op);
    expect(flat).toContain('holdfast.session_id');
    expect(flat).toContain('rpc.method');
  } finally {
    await collector?.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
