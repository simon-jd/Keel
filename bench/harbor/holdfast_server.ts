import { readFileSync, writeSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRouter } from "../../packages/models/src/router.ts";
import { PostgresStore } from "../../packages/runtime/src/store.ts";
import { configureTracing } from "../../packages/tracing/src/exporter.ts";
import { createAgentApp } from "../../services/api/src/routes/agent.ts";
import { createSessionsApp } from "../../services/api/src/routes/sessions.ts";
import { createSpanSpool } from "../../services/api/src/spool.ts";

const require = createRequire(resolve(dirname(fileURLToPath(import.meta.url)), "../../services/api/package.json"));
const { serve } = require("@hono/node-server");
const { Hono } = require("hono");

function fail(message: string): never {
  writeSync(2, message + "\n");
  process.exit(1);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) fail(`${name} is required`);
  return value;
}

function localEndpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail("HOLDFAST_ANTHROPIC_ENDPOINT");
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port === "" || url.username || url.password || url.search || url.hash) {
    fail("HOLDFAST_ANTHROPIC_ENDPOINT");
  }
  return raw.endsWith("/") ? raw.slice(0, -1) : raw;
}

const endpoint = localEndpoint(required("HOLDFAST_ANTHROPIC_ENDPOINT"));
const modelName = process.env.HOLDFAST_ANTHROPIC_MODEL ?? "claude-sonnet-5-5";
const port = Number(required("HOLDFAST_API_PORT"));
if (!Number.isInteger(port) || port < 0 || port > 65535) fail("HOLDFAST_API_PORT");
const token = readFileSync(required("HOLDFAST_TOKEN_FILE"), "utf8").trim();
const spanFile = required("HOLDFAST_SPAN_FILE");
const tracing = configureTracing({ exporter: createSpanSpool(spanFile) });
const model = createRouter({
  local: {
    provider: "anthropic",
    endpoint,
    model: modelName,
    apiKey: "proxy-holds-the-key",
    pricing: { inputPerMillion: 2, outputPerMillion: 10 },
  },
});
const databaseUrl = process.env.HOLDFAST_DATABASE_URL;
const store = databaseUrl ? new PostgresStore(databaseUrl) : undefined;
const agent = createAgentApp({
  model,
  token,
  benchmarkUnknownTools: true,
  maxRequests: Number(process.env.HOLDFAST_MAX_REQUESTS ?? 1000),
  maxConcurrent: Number(process.env.HOLDFAST_MAX_CONCURRENT ?? 1),
  ...(store ? { store } : {}),
});
const root = new Hono();
if (store) {
  const sessions = createSessionsApp({ model, token, store });
  root.all("/v1/sessions", (c) => sessions.fetch(c.req.raw));
  root.all("/v1/sessions/*", (c) => sessions.fetch(c.req.raw));
}
root.all("*", (c) => agent.fetch(c.req.raw));
const server = serve({ fetch: root.fetch, hostname: "127.0.0.1", port }, (info) => {
  writeSync(1, `HOLDFAST_READY ${info.port}\n`);
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  server.close();
  try {
    await tracing.shutdown();
  } catch {
    // The spool is closed on the way out.
  }
  process.exit(0);
};
process.once("SIGTERM", () => void stop());
process.once("SIGINT", () => void stop());
