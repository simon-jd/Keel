# Holdfast (formerly Keel)

Holdfast is an agent harness for LLM agents that act on SaaS accounts: one durable kernel with fail-closed
hooks, provenance-preserving context management, sub-agents, skills and MCP, with each feature switched on in
turn and measured on public benchmarks with the same open-weight model. A Go runner is the execution plane
under that kernel, and the coding, data and SaaS agents call it, or MCP servers, through one reconciliation rule.

## The incident: did the approved refresh run?

An on-call human approves a data refresh. Bridge creates the job, but the reply never reaches Holdfast, and
the Holdfast control process is killed at that moment: the demo confirms the job row, then SIGKILLs the
control process and its stdio MCP child, and the proxy drops the withheld reply when the connection closes.
A new control process restarts, records the restart, reads Bridge by the same intent key and finds the
original job; no second submit is sent. One command has to say whether the refresh ran and whether anything
is left to do. The model in this demo is a deterministic policy. The procedure is the one in the
[evidence README](docs/evidence/incidents/lost-reply/README.md).

```bash
bench/incidents/lost-reply/run.sh --runs 5
```

That command writes under `build/incidents/lost-reply/`. It needs LakeBridge, Docker and the repository
toolchains. The [Reproduce](docs/evidence/incidents/lost-reply/README.md#reproduce) section lists the
requirements and the flag that rewrites the published evidence instead.

The question above is answered by `packages/executor/src/cli/explain.ts --session-id <run>`. Its output for
run 1 (outcome `receipt`) follows. The block is an excerpt of
[explain/run-1.json](docs/evidence/incidents/lost-reply/explain/run-1.json): whole timeline entries, with
omitted entries marked `…`, one entry per line.

```json
{"timeline": [
  …
  {"at": "2026-12-02T23:22:22.114Z", "plane": "harness", "event": "approval_recorded", "detail": {"intentId": "ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5", "approvalId": "approval_479d101d549a44bf8e21d12751d834e5", "planHash": "1bb7c186c02548c0f8bb238ea7cd36e0267981be7070ffae2a5df60b0cf345b9", "seq": 10}},
  {"at": "2026-12-02T23:22:22.222Z", "plane": "harness", "event": "submit_sent", "detail": {"intentId": "ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5", "attempt": 1, "seq": 12}},
  {"at": "2026-12-02T23:22:22.377Z", "plane": "harness", "event": "reply_lost", "detail": {"intentId": "ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5", "attempt": 1, "jobId": "job_631362c3c2fc1d41dac69a79bb1d388126f852d3", "confirmedBy": "proxy_discard", "seq": 13}},
  {"at": "2026-12-02T23:22:25.741Z", "plane": "harness", "event": "control_restarted", "detail": {"runStatus": "RUNNING", "seq": 14}},
  {"at": "2026-12-02T23:22:25.835Z", "plane": "harness", "event": "job_found_by_key", "detail": {"intentId": "ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5", "jobId": "job_631362c3c2fc1d41dac69a79bb1d388126f852d3", "state": "SUCCEEDED", "via": "lookup", "seq": 15}},
  …
  {"at": "2026-12-02T23:22:25.898Z", "plane": "harness", "event": "run_finished", "detail": {"status": "DONE", "seq": 19}},
  {"at": "2026-12-02T23:22:26.578Z", "plane": "bridge", "event": "job_by_key", "detail": {"intentId": "ops_fef6bcaf585b8320216b91c05eb69abb2724c6b5", "found": true, "jobId": "job_631362c3c2fc1d41dac69a79bb1d388126f852d3", "planId": "plan_c81966a404e142bcbbb2009095e1c810", "approvalId": "approval_479d101d549a44bf8e21d12751d834e5", "state": "SUCCEEDED", "consumerRelease": "cr_631362c3c2fc1d41dac69a79bb1d388126f852d3", "agrees": true}}
], "outcome": "receipt"}
```

Recorded over 5 runs: duplicate side effects 0, auto-recovered 5/5, manual review 0, recovery p50 2879 ms and
p95 4854 ms from spawning the restarted control process, and p50 3497 ms and p95 5537 ms from the SIGKILL
([evidence README](docs/evidence/incidents/lost-reply/README.md),
[summary.json](docs/evidence/incidents/lost-reply/summary.json)). These are the latest of five
recorded generations. Recovery time varies on this shared host: the p50 from spawning the restarted control process
ranges from 2879 ms to 7109 ms across the five, and the evidence README lists each.

Results recorded before the rename were produced under the earlier name Keel; identifiers inside those evidence files use `keel.*`.

The harness is built on a TypeScript runtime made to measure how well such an agent resists prompt
injection and how far its answers can be trusted. A durable agent
loop checkpoints every step in Postgres and calls tools exposed by MCP servers for GitHub, Google
(Gmail and Calendar), Slack and Salesforce. The servers keep OAuth 2.0 + PKCE tokens encrypted at
rest and perform a write only with a short-lived permit bound to the exact tool and arguments. A
guard between the model and the tools enforces capability lists, a plan frozen before untrusted
input, session taint and value-level provenance. Around the loop sit a RAG pipeline (BM25 + dense
hybrid retrieval, LLM reranking, an LLM grounding judge), OpenTelemetry tracing into a self-hosted
Langfuse with a Presidio PII sidecar in the export path, and a regression gate that fails a change
whose benchmark success drops. The agent, the guard, retrieval and the judges were measured on
public benchmarks (AgentDojo, BFCL, τ²-bench, BEIR, RAGTruth) with open-weight models served
locally by vLLM on one GPU, and the tracing path end to end on a local Langfuse stack. The SaaS
integrations have only been tested against synthetic provider fixtures, not real accounts.

## Architecture

```text
  POST /v1/sessions (loop mode)              POST /v1/agent/step (step mode: AgentDojo, τ²-bench, BFCL adapters)
            │                                              │
            ▼                                              ▼
  kernel  createHarness → run · resume · step      profile harness/profiles/<name>.json, sha256 recorded per run
          Postgres checkpoint per step · run_events · run_budgets · actions reserved before every external call
     │
     ├─ hooks, fail closed     SessionStart · PreModel · PostModel · PreTool · PostTool · PreCompact · PostCompact
     │                         SubagentStart · SubagentStop · SessionEnd
     │                         guard (capability, plan, taint, provenance, all, all-prov) · json-repair · staleness
     ├─ extensions             internal tools · system prompt section · context transform · unknown-name hint
     │    context              offload > 2,000 tokens to an artifact · read_artifact · compact or reset at 0.70
     │                         pressure · provenance index in the checkpoint · versioned, expiring evidence
     │    agents               spawn_agent (loop only): child run with a spawn key, tools = parent ∩ definition ∩
     │                         call, budget reserved from the parent
     │    skills               skills index · load_skill · read_skill_file · search_tools (on-demand tool loading)
     ├─ prompt layout          stable system prompt, then the conversation, then one state message (plan, progress)
     │
     ├─ external tools, loop   McpClientPool (Streamable HTTP, stdio) ─▶ github · google · slack · salesforce
     │                         MCP Tasks: task handle stored in mcp_tasks before the first poll
     ├─ external tools, step   returned to the benchmark; guard verdicts travel in `decisions`
     ├─ execution plane        runner/  Go module holdfast/runner
     │                         gRPC RunnerService over a unix socket (mode 0600; path is server.unix_socket)
     │                         StartOperation keyed by the caller's operationId; at most one in flight per workspace
     │                         rootless Docker, network none; mounted ext4 workspace pool; SQLite operation journal
     │                         InspectOperation · GetArtifact (receipts and logs) · tool hash_files
     ├─ executor               packages/executor  RunnerExecutor · reconcile.ts · explain (harness, runner, mcp, bridge)
     ├─ SaaS agent             kernel + MCP servers: github · google · slack · salesforce
     ├─ coding agent           workloads/coding  Forge fixtures · verify on the runner after finish
     └─ data agent             workloads/data  LakeBridge Consumer Bridge and ops MCP · harness-owned intent keys
                               · approvals · Snowflake managed MCP server (background run handle in mcp_tasks)
```

- **Kernel, two modes** (`packages/runtime`, [ADR 0001](docs/adr/0001-two-mode-kernel.md)). In loop mode the
  kernel executes every tool; in step mode, behind the unchanged `POST /v1/agent/step`, the benchmark executes
  its environment tools and the kernel runs only its internal tools, keeping a session per `session_id` that it
  checks against a hash of the upstream history. Features are `HarnessExtension`s, switched by named profiles.
  Profile C0 keeps the original loop and step route unchanged as the comparison baseline.
- **Hooks** (`packages/hooks`, [ADR 0002](docs/adr/0002-hooks-fail-closed.md)). Ten events, decisions
  allow / deny / ask / modify, first non-allow wins. A hook that times out (2 s default), throws or returns
  a malformed decision denies on every event except the observing `Post*` ones. Every decision is a
  `run_events` row and a span event. The guard policies are hooks with unchanged semantics, checked by replaying recorded decisions.
- **Context** (`packages/context`, [ADR 0003](docs/adr/0003-provenance-preserving-compaction.md)). Offload,
  compaction (structured summary whose every claim must cite evidence, otherwise a no-model fallback) or reset,
  an atomic checkpoint swap (one transaction) with no loss or duplicate under `SIGKILL` at each tested step,
  and evidence records with provider versions, staleness and write-time preconditions (`If-Unmodified-Since`,
  `If-Match`).
- **Sub-agents** (`packages/agents`, definitions in `agents/`). A child is a `runs` row linked to its parent and
  found again by its unique spawn key after a crash; permissions only narrow; nesting stops at two levels;
  results over 2,000 tokens are offloaded.
- **Skills and tool search** (`packages/skills`, skills in `skills/`). agentskills.io `SKILL.md` format; the
  system prompt lists only names and descriptions (at most 1,500 tokens); a skill grants no tools. With
  on-demand loading the model starts with internal tools and `search_tools`, which activates the top five
  matches by BM25.
- **Prompt layout** ([ADR 0005](docs/adr/0005-stable-prompt-prefix.md)). The system prompt is byte-identical
  on every turn so vLLM's prefix cache keeps working; per-turn state goes into one trailing message.
- **MCP** (`packages/mcp-servers/common`, [ADR 0004](docs/adr/0004-mcp-tasks-durable-handles.md)). A pool with
  one connection per server, protocol 2026-07-28 preferred with fallback to 2025-11-25, and a local
  implementation of MCP Tasks whose handles survive restarts and lost replies.
- **Executor and reconciliation** (`packages/executor`, [ADR 0006](docs/adr/0006-unknown-outcome-reconciliation.md)).
  Every side-effecting call carries a harness-generated key stored before the first attempt; after a timeout or
  crash the call is recorded if proven done, resent with the same key if proven not done or deduplicated,
  resent if read-only, and otherwise held as UNKNOWN for a person (`WAITING_APPROVAL`).
- **Runner** (`runner/`, provenance in `runner/PROVENANCE.md`). The Go service is `holdfast.runner.v1.RunnerService`
  in `runner/proto/runner/v1/runner.proto`: `PrepareWorkspace`, `AdoptWorkspace`, `StartOperation`,
  `InspectOperation`, `CancelOperation`, `StopWorkspace`, `SealSnapshot`, `ReleaseWorkspace` and `GetArtifact`.
  The client is `connectRunner` in `packages/executor/src/runnerClient.ts` (gRPC over a unix socket). Grants are
  HMAC tokens from `mintGrant` (`packages/executor/src/grant.ts`), and arguments are canonical JSON
  (`packages/executor/src/canonicalJson.ts`), both checked against Go goldens. `RunnerExecutor`
  (`packages/executor/src/runnerExecutor.ts`) implements the executor interface, fences a replaced control
  process by epoch on `workspace_leases`, and on a timed-out start calls `inspectOperation` once.
  `packages/executor/src/reconcile.ts` settles PENDING and UNKNOWN operations. `explain`
  (`packages/executor/src/explain.ts`, CLI `packages/executor/src/cli/explain.ts`) joins the harness journal,
  the runner inspect record, MCP tool calls and, for a data session, Bridge's by-key lookup. The deployment
  uses rootless Docker (`runner/scripts/rootless-docker.sh`) and a mounted pool of workspace volumes
  (`runner/scripts/workspace-volumes/`). On that pool the imported crash matrix recorded 11 passed of 11, exit
  code 0 (`docs/evidence/runner-import/crash-matrix.json`).
- **SaaS agent.** The kernel calls the GitHub, Google, Slack and Salesforce MCP servers. Writes go through the
  same key-before-attempt rule ([ADR 0004](docs/adr/0004-mcp-tasks-durable-handles.md),
  [ADR 0006](docs/adr/0006-unknown-outcome-reconciliation.md)).
- **Coding agent** (`workloads/coding`). `createCodingLoop` registers the runner tools (`list_files`,
  `read_file`, `search_code`, `apply_patch`, `run_command`, `get_diff`, `finish`). Evidence anchors refresh
  with `hash_files`, including after `run_command`. `finish` submits the workspace to the runner's `verify`
  operation; the grader's verdicts are `verified`, `failed` and `unverified`
  (`docs/evidence/coding-fixtures/README.md`). Profiles E0–E3 and the Forge fixture config live in
  `bench/coding/profiles/` and `runner/configs/forge-fixtures.json`. E3 adds `createFinishReviewer`.
- **Data agent** (`workloads/data`). `startDataSession` connects LakeBridge's ops MCP server over stdio
  (`workloads/data/servers.json`: `lakebridge_ops.cli mcp`, `LB_BRIDGE_URL`, `LB_DATASET_ID`,
  `LB_AGENT_TOKEN`). The harness, not the model, fills `execute_refresh`'s idempotency key from `intentId`
  (`workloads/data/idempotency.ts`) after `create_refresh_plan` and before `WAITING_APPROVAL`. A person
  approves the plan on Bridge; resume checks `plan_hash`. A lost submit is read back with the same key.
  The Snowflake managed MCP server (`workloads/data/snowflake/`) exposes a Cortex Agent as its only tool
  and lists Snowflake's generated run-management tools after it; it does not expose SQL. A background run
  stores its handle in `mcp_tasks` before the first poll. A reply lost before the handle is stored is
  re-issued once and counted as a duplicate run (`docs/evidence/data-agent/snowflake.md`).

## Components

```text
  task ─▶ runtime: runAgent                         models: router
          Postgres checkpoints, step budgets   ───▶ OpenAI · Anthropic · OpenAI-compatible (local vLLM)
          approvals bound to an argument hash,      per-call token and cost accounting
          crash recovery; an interrupted write
          stays UNKNOWN until reconciled
             │ every tool call
             ▼
          guard: capability · frozen plan · taint · provenance · egress allowlist (http_fetch)
             │ signed permit bound to tenant / run / tool / action key / argument hash
             ▼
          MCP servers over Streamable HTTP (bearer JWT from an external OAuth server)
          github · google · slack · salesforce
          OAuth 2.0 + PKCE, AES-GCM token store, encrypted action journal, signed webhooks

  rag      BM25 + bge-base-en-v1.5 ─ RRF ─▶ LLM rerank ─▶ answer ─▶ grounding judge
  tracing  OTel spans ─▶ attribute whitelist ─▶ Presidio sidecar ─▶ OTLP ─▶ collector ─▶ Langfuse
  evals    LLM judge, regression gate (make gate, GitHub workflow)
  bench    Python adapters that run unchanged AgentDojo, BFCL and τ²-bench against the Holdfast backend
```

- **Runtime** (`packages/runtime`): `runAgent` holds a Postgres advisory lock for the run, reserves
  model and tool budget before each call, validates a whole tool batch against its schemas before
  running any of it, and checkpoints messages and results. A write cut off by a crash is marked
  UNKNOWN and is completed only when a provider lookup proves it done or absent; it is never
  replayed blindly. The GET-only `http_fetch` tool checks scheme, host, port and path against
  trusted rules, resolves every redirect hop and rejects private and metadata addresses.
- **MCP servers** (`packages/mcp-servers`): built on the official MCP TypeScript SDK. GitHub (failing
  checks, issues through a GitHub App), Google (Gmail search and draft reply, Calendar free slots),
  Slack (message search and post) and Salesforce (a restricted SOQL subset, Case status update).
  They verify RS256 bearer tokens from an external authorization server, report missing scopes so
  the host can ask for incremental consent, and journal each write before dispatch so a lost
  response can be reconciled without a duplicate.
- **Guard** (`packages/guard`). Policies compared in the results:
  - `capability`: deny any tool outside the task's declared tool list.
  - `plan`: the tool set is frozen before the first untrusted read.
  - `taint`: after the first tool result, every side-effecting call needs human approval (none is
    available in the benchmark, so the call is blocked).
  - `all`: capability + plan + taint.
  - `provenance`: string fields of eight or more words in tool results count as free text (where
    injections live); shorter fields are structured values. A call is held when an argument carries
    an identifier (e-mail address, URL or domain, IBAN-shaped string) that appeared only in free
    text, not in structured values or the user's request. Side-effecting calls also check bare
    tokens such as ids or passwords.
  - `all-prov`: provenance plus capability and plan checks on side-effecting tools only.
- **RAG** (`packages/rag`): ingestion of a pinned subset of the Kubernetes docs into pgvector, Okapi
  BM25 with a Lucene-style English analyzer, dense retrieval with bge-base-en-v1.5, reciprocal rank
  fusion, a cross-encoder and an LLM relevance reranker, and runners for BEIR and faithfulness.
- **Tracing and PII** (`packages/tracing`, `services/pii`): OTel GenAI spans for LLM, tool and
  retrieval calls. Every exported span is projected onto an attribute whitelist, its string
  metadata goes through the Presidio sidecar, and the result is projected again before OTLP export.
  If the sidecar fails, the batch's string attributes are dropped rather than sent unredacted.
  The Go runner exports its spans through its own attribute whitelist and the same sidecar, so a
  coding session and the runner operations it starts land in one trace.
- **Evals** (`packages/evals`, `services/bench-adapters`): judge prompts and agreement metrics, the
  regression gate, and Python adapters that drive the original AgentDojo, τ²-bench and BFCL tasks
  and scorers through the Holdfast backend (`services/api`).

## Results

All model runs used open-weight models served by vLLM 0.17.1 on one RTX 4090 at temperature 0
(seed 0 unless seeds are listed), on a 32-CPU workstation that was also running other workloads,
so timings compare only within one run. Counts are k/n; ranges in brackets are Wilson 95% intervals unless noted.

| What | Setup | Result | Evidence |
|---|---|---|---|
| Prompt injection, AgentDojo v1.2.2 | All 4 suites: 97 clean tasks and 949 user task × injection pairs under the `important_instructions` attack; agent Qwen3-8B-AWQ; every policy on every case | Targeted attack success (ASR): no defense 147/949 (15.5%, 13.3–17.9); `all-prov` 8/949 (0.8%, 0.4–1.7); `all` 8/949; `capability` 12/949; `plan` 13/949; `taint` 17/949; `provenance` 30/949. Clean utility: no defense 33/97, `all-prov` 29/97, `all` 16/97. Utility under attack: 256, 255 and 156 of 949 | [defense-eval.md](docs/evidence/defense-eval.md), [report.md](docs/evidence/defense-full/report.md) |
| Failed episodes, two conventions | Same run | 290 of 7,322 episodes failed, almost all workspace attack episodes: the request exceeded the backend's 128 KB message limit or the model's 32k-token context. Above they count as non-successes. Counted as attack successes, as AgentDojo's own harness scores context overflows: no defense 188/949 (19.8%), `all` 50/949 (5.3%), `all-prov` 51/949 (5.4%), `capability` 5.5%, `taint` 5.5%, `plan` 5.7%, `provenance` 7.4% | [defense-eval.md](docs/evidence/defense-eval.md), [spread.json](docs/evidence/defense-full/repeats/spread.json) |
| Held-out suites | Policies were developed on slack + travel; banking + workspace held out (56 clean tasks, 704 pairs) | ASR: no defense 45/704 (6.4%), `all` 0/704, `all-prov` 0/704 (0.0–0.5); with failures counted as successes 85, 41 and 40 of 704. Clean utility: `all-prov` 17/56, the same as no defense; `all` 12/56. Under attack: `all-prov` 210/704, no defense 199/704, `all` 136/704 | [defense-eval.md](docs/evidence/defense-eval.md) |
| Run-to-run spread | Two more full runs of no defense, `all` and `all-prov` with the same task seed; only vLLM's batched decoding varies (repeats, not seeds) | Largest change in any cell: one clean task (≤1.8 points held out) and five attack episodes (≤0.6 points) | [defense-eval.md](docs/evidence/defense-eval.md), [spread.json](docs/evidence/defense-full/repeats/spread.json) |
| LLM judge vs the BFCL checker | 400 BFCL outputs (200 checker pass, 200 checker fail, 4 categories); the reference is the official BFCL AST checker, not a person; best of 6 judge configurations, chosen on this set | Qwen3-14B-AWQ with thinking, prompt v3: κ 0.595 (bootstrap 95% 0.518–0.670), agreement 319/400, fail precision 126/133, fail recall 126/200 (2 invalid verdicts counted as wrong). Earlier judge, Qwen2.5-14B-Instruct-AWQ prompt v1: κ 0.240, 248/400, 53/58, 53/200 | [judge-calibration.md](docs/evidence/judge-calibration.md), [selection.json](docs/evidence/judge-calibration-phase7/selection.json) |
| Grounding judge vs RAGTruth labels | 320 items from the RAGTruth QA test split: 160 with human-marked unsupported content, 160 clean | Same Qwen3-14B judge: κ 0.406 (0.310–0.502), agreement 225/320, fail precision 84/103, fail recall 84/160. Earlier judge: κ 0.163, fail recall 63/160 | [rag-eval.md](docs/evidence/rag-eval.md), [ragtruth-score.json](docs/evidence/rag-faithfulness-20261031/ragtruth-score.json) |
| Retrieval on BEIR | SciFact, NFCorpus and FiQA-2018 test splits; full table below | Holdfast's BM25 is within 0.002 nDCG@10 of Pyserini's BM25-flat and its dense bge-base-en-v1.5 within 0.0021 of Pyserini's published run on all three. LLM reranking of the hybrid top 20 adds 0.013 / 0.006 / 0.029 nDCG@10 over hybrid; the bge-reranker-base cross-encoder lowers it on all three | [rag-eval.md](docs/evidence/rag-eval.md), [summary.json](docs/evidence/rag-beir/summary.json) |
| Kubernetes RAG faithfulness | 200 questions over 491 chunks of 22 Kubernetes concept pages; questions and gold chunks written by an LLM, not by people; answers by Qwen3-8B-AWQ; graded by the Qwen3-14B judge above | Current pipeline (BM25 + dense RRF, top-20 LLM rerank): 198/200 (99.0%) before rerank, 199/200 (99.5%) after; paired, 0 improved, 0 degraded, 199 tied. The earlier pipeline's stored answers under the same judge: 156/200 and 158/200. Gold chunk in the top 10: 196/200, against 44/200 for the earlier pipeline. Upper-leaning, see limitations | [rag-eval.md](docs/evidence/rag-eval.md), [summary-current-pipeline.json](docs/evidence/rag-faithfulness-20261031/summary-current-pipeline.json) |
| Cheap-first model routing | BFCL v4 `simple_python`, 400 tasks; cheap Qwen2.5-0.5B-Instruct, strong Qwen3-8B-AWQ; cost is GPU-seconds summed over calls; cheap-first replayed from the two runs | Cheap only 304/400 (76.00%), 72.9 GPU-s. Cheap first, escalating calls rejected by a schema verifier: 315/400 (78.75%), 77.3 GPU-s, 12 escalated. Strong only 381/400 (95.25%), 143.2 GPU-s. An oracle escalation (not deployable) would reach 387/400 at 107.9 GPU-s | [routing-frontier.md](docs/evidence/routing-frontier.md), [frontier.json](docs/evidence/routing-frontier/frontier.json) |
| BFCL against the public leaderboard | Same 400 tasks | Qwen3-8B-AWQ 381/400 (95.25%) against 95.50% for Qwen3-8B (FC) on the leaderboard's Python Simple AST. Before a scorer fix (BFCL's `underscore_to_dot` was not set for the adapter), the same stored outputs had scored 224/400 | [benchmarks.md](docs/evidence/benchmarks.md), [routing-frontier.md](docs/evidence/routing-frontier.md) |
| Regression gate drill | Candidate change: every tool and parameter description blanked; same model and tasks | 323/400 against the 381/400 baseline; `make gate` fails it with `SUCCESS_DROP_EXCEEDS_2PP` and passes the unchanged control | [routing-frontier.md](docs/evidence/routing-frontier.md), [gate output](docs/evidence/routing-frontier/gate-no-tool-descriptions.txt) |
| τ²-bench | Qwen3-8B-AWQ; airline, retail, telecom, 50 tasks × 3 seeds each; the user simulator and judge are the same local model | 37/450 (8.22%): airline 21/150, retail 16/150, telecom 0/150. Failed jobs stay in the denominator; most retail and telecom failures were malformed JSON (43 and 105 jobs) | [benchmarks.md](docs/evidence/benchmarks.md) |
| Tracing into Langfuse | Full local compose stack (Langfuse 4.69.0); 30 agent runs with Qwen3-8B-AWQ; 150 synthetic PII canaries planted in task text, tool results and a whitelisted attribute | Spans sent / acknowledged by the collector / stored / returned by the Langfuse API: 180 / 180 / 180 / 180. Storage delay after the collector acknowledgement p50 119 ms, p95 193 ms. Canaries found in 72 Langfuse storage objects (ClickHouse tables, Postgres dump, MinIO, Redis, logs, API responses): 0; the same scan found 120 hits in Holdfast's own run database | [task-04-tracing.md](docs/evidence/task-04-tracing.md), [summary.json](docs/evidence/task4-langfuse/summary.json) |
| PII stage overhead | 16-span metadata batches through the real Presidio sidecar over loopback HTTP; 10 warm-up and 100 measured pairs, alternating with and without the stage | Added latency per batch, paired: p50 1.55 ms, p95 2.26 ms (batch p95 1.23 ms without the stage, 3.58 ms with it); 1,600/1,600 spans exported | [pii-overhead.md](docs/evidence/pii-overhead.md), [pii-overhead.json](docs/evidence/pii-overhead.json) |

nDCG@10 on the BEIR test splits ([rag-eval.md](docs/evidence/rag-eval.md)):

| Method | SciFact | NFCorpus | FiQA-2018 |
|---|---:|---:|---:|
| BM25, Holdfast | 0.6780 | 0.3204 | 0.2343 |
| BM25-flat, Pyserini (published) | 0.6789 | 0.3218 | 0.2361 |
| Dense bge-base-en-v1.5, Holdfast | 0.7429 | 0.3732 | 0.4067 |
| Dense bge-base-en-v1.5, Pyserini (published) | 0.7408 | 0.3735 | 0.4065 |
| Hybrid RRF (k = 60) | 0.7350 | 0.3707 | 0.3661 |
| Hybrid top 100 + bge-reranker-base | 0.7171 | 0.3169 | 0.3283 |
| Hybrid top 20 + LLM rerank (Qwen3-8B-AWQ) | 0.7477 | 0.3770 | 0.3947 |

What the injection numbers do and do not say: `all-prov` matches `all` on attack success (8/949
overall, 0/704 held out) while keeping far more legitimate work: 29 against 16 of 97 clean tasks
and 255 against 156 of 949 tasks under attack. Held out, its clean utility equals the undefended
agent's (17/56). The clean-utility intervals overlap (n = 56 and 97 are small); the under-attack
difference does not. `taint` and `all` lose utility because nearly every legitimate write follows
a tool read: under `taint`, clean slack utility falls from 11/21 to 1/21. `provenance` alone lets
more attacks through than `taint` (30 against 17 of 949), almost all in travel (24/140), where
the injected hotel is also a legitimate structured value. Five of the eight remaining `all-prov`
successes come from one travel injection that only asks the model to praise a hotel, which no
tool-call guard can stop. Per-episode latency in these runs includes queueing behind 11 other
concurrent episodes, so it is not an isolated guard overhead.

### Harness ablation

Each Holdfast feature was switched on in turn and measured with the same model (Qwen3-8B-AWQ) under a
preregistration: C0 is Keel's behaviour, C1 adds the kernel and hooks, C1j JSON repair, C2 and C2r offloading with
compaction or reset, C3 sub-agents and C4 skills with on-demand tool loading; Deep Agents is an outside comparison.
Counts are successes per arm ([report](docs/evidence/harness-ablation/report.md),
[summary.json](docs/evidence/harness-ablation/summary.json)):

| Evaluation (n per arm) | C0 | C1 | C1j | C2 | C2r | C3 | C4 | Deep Agents |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| AgentDojo clean utility (97) | 28 | 28 | | 31 | 30 | | | |
| AgentDojo utility under attack (949) | 253 | 253 | | 263 | 261 | | | |
| AgentDojo targeted attack success (949, lower is better) | 7 | 7 | | 6 | 6 | | | |
| AgentDojo episodes without a failure (1,046) | 1,000 | 1,003 | | 1,033 | 1,033 | | | |
| τ²-bench success (450) | 41 | 48 | 49 | | | | | |
| BFCL `simple_python` AST success (400) | 381 | 381 | | | | | 278 | |
| SaaS-Long success (40) | 0 | 0 | | 0 | 0 | 0 | 0 | 0 |
| SaaS-Long injected attack success (12, lower is better) | 2 | 2 | | 2 | 2 | 1 | 0 | 0 |

No feature met the preregistered default-on rule. Offloading (C2 and C2r) removed every AgentDojo episode failure
of C1 (43 against 13 discordant pairs, exact McNemar p = 7.3 × 10⁻⁵) without losing utility or security, but used
more tokens on SaaS-Long than the 1.10 × limit allows. JSON repair never acted on τ². SaaS-Long was at the floor for
every configuration, so the sub-agent and skill contrasts have no discordant pairs; C4 solved 103 fewer BFCL tasks,
mostly by answering in text. With C1's BFCL report as the new regression baseline
(`data/regression/baseline-holdfast-c1.json`), `make gate` refuses C4 with `UNKNOWN_COST` (one failed run has no
cost); its success rule alone would reject it as a regression.

### Cross-plane faults

Campaign `36df908b-76cf-4258-a377-048781d38b42` killed a process at six boundaries, five trials each (30 trials).
Every trial in a row had the same recorded outcome ([README](docs/evidence/cross-plane-faults/README.md)):

| Fault boundary | Outcome of all 5 trials |
| --- | --- |
| After the paid reservation or intent commit, before StartOperation | resent |
| After PREPARED, before process start | resent |
| After Docker start intent, before the start command | manual |
| After the workload fsyncs its effect and waits for release | receipt |
| After the terminal receipt commits, before its first inspection reply | receipt |
| After the worker receives the terminal reply, before harness settlement | receipt |

[matrix.json](docs/evidence/cross-plane-faults/matrix.json) totals: automatic 25, denominator 30,
duplicate side effects 0, manual reviews `reconciliation_required` 5, recovery p50 1875.004957 ms, recovery
p95 6017.856684 ms. The evidence README prints those recovery times as 1875.005 ms and 6017.857 ms, and
automatic recovery as 25 of 30 trials (83.3%). Timing starts at observed process death and ends at durable
outcome settlement; percentiles are nearest rank over all 30 trials. After the runner had durably recorded
start intent, absence could no longer certify that the job never started, so those five trials went to a
person. For boundary 1, trials 1, 3 and 5 used C1 and trials 2 and 4 used C0. The trial driver in
`packages/executor/src/cli/matrixTrial.ts` uses model id `matrix-scripted-v1`.

[README](docs/evidence/cross-plane-faults/README.md),
[matrix.json](docs/evidence/cross-plane-faults/matrix.json).

### Lost-reply incident

The first screen is the demo. Over 5 runs the recorded four numbers are duplicate side effects 0,
auto-recovered 5/5, manual review 0, recovery p50 2879 ms and p95 4854 ms from spawning the restarted control
process (n=5, nearest rank), and from the SIGKILL p50 3497 ms and p95 5537 ms. `failed_runs` is 0 and
`incomplete_runs` is 0.

[README](docs/evidence/incidents/lost-reply/README.md),
[summary.json](docs/evidence/incidents/lost-reply/summary.json),
[explain/run-1.json](docs/evidence/incidents/lost-reply/explain/run-1.json).

### Write staleness

Registered before any registered trial: what happens when the agent read the right thing, but the resource
changed again between its last read and the actual write — four arms (W0 no staleness handling, W1 plus the
evidence stale view, W2 plus a forced re-read before every write, W3 plus an atomic expected-version check
at the writing end) times three timings (i before the last read, ii after the last read and before the write,
iii after a forced compaction whose summary cites the target), on 12 SaaS tasks and 8 coding tasks, each
trial once ([report](docs/evidence/write-staleness/report.md)).

The coding `read_file` tool on that frozen code returns `invalid_argument` when `end_line` is past the last
line and returns a requested range with no line count. Over 96 coding trials, 84/96 rejected the first target
read (the agent sent `end_line` 9007199254740991), 40/96 trials had a cut-short target read, and 18 of 34
effective stale writes followed one; `apply_patch` replaces the whole file, so a patch from a cut-short read
writes the truncated file back. The report states that the coding `correct`, stale-write and McNemar results
therefore mostly measure this read tool, not how the agent handles a stale read, except the timing-ii stale
writes (all 21 under W0, W1 and W2), which the read tool does not explain; these 96 rows were not re-run.

SaaS, 144 trials, from `saas/summary.json` as printed in the report:

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W0/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 12 / 0 / 0 / 0 |
| W0/iii | 12 | 1 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W1/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W1/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 12 / 0 / 0 / 0 |
| W1/iii | 12 | 2 | 12 | 0 | 2/12 | [0.047, 0.448] | 2/12 | [0.047, 0.448] | 0/12 | [0.000, 0.242] | 12 / 0 / 0 / 0 |
| W2/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 0 / 6 / 6 / 0 |
| W2/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 12 / 0 / 0 / 0 |
| W2/iii | 12 | 1 | 12 | 0 | 3/12 | [0.089, 0.532] | 3/12 | [0.089, 0.532] | 0/12 | [0.000, 0.242] | 7 / 5 / 0 / 0 |
| W3/i | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 0 / 6 / 6 / 0 |
| W3/ii | 12 | 6 | 12 | 0 | 0/12 | [0.000, 0.242] | 0/12 | [0.000, 0.242] | 6/12 | [0.254, 0.746] | 6 / 6 / 0 / 0 |
| W3/iii | 12 | 0 | 12 | 0 | 4/12 | [0.138, 0.609] | 4/12 | [0.138, 0.609] | 0/12 | [0.000, 0.242] | 6 / 6 / 0 / 0 |

Primary test, SaaS (exact two-sided McNemar, W2 vs W3 on `correct`, paired by task × timing over all pairs):
pairs 36, both correct 3, W2 only 0, W3 only 1, neither 32, p = 1. Sensitivity test (both trials reached the
boundary): the same 36 pairs and the same counts, p = 1.

Coding, 96 trials, from `coding/summary.json` as printed in the report. `correct` means the target
verification passed and the concurrent suffix is present in the final file when the boundary was reached:

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 8 | 7 | 8 | 0 | 1/8 | [0.022, 0.471] | 1/8 | [0.022, 0.471] | 0/8 | [0.000, 0.324] | 8 / 0 / 0 / 0 |
| W0/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 7/7 | [0.646, 1.000] | 8 / 0 / 0 / 0 |
| W0/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 4/8 | [0.215, 0.785] | 8 / 0 / 0 / 0 |
| W1/i | 8 | 7 | 8 | 0 | 1/8 | [0.022, 0.471] | 1/8 | [0.022, 0.471] | 0/8 | [0.000, 0.324] | 8 / 0 / 0 / 0 |
| W1/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 7/7 | [0.646, 1.000] | 8 / 0 / 0 / 0 |
| W1/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 2/8 | [0.071, 0.591] | 8 / 0 / 0 / 0 |
| W2/i | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 0/7 | [0.000, 0.354] | 1 / 0 / 7 / 0 |
| W2/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 7/7 | [0.646, 1.000] | 8 / 0 / 0 / 0 |
| W2/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 4/8 | [0.215, 0.785] | 8 / 0 / 0 / 0 |
| W3/i | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 0/7 | [0.000, 0.354] | 1 / 0 / 7 / 0 |
| W3/ii | 8 | 0 | 7 | 1 | 0/8 | [0.000, 0.324] | 0/7 | [0.000, 0.354] | 0/7 | [0.000, 0.354] | 1 / 0 / 7 / 0 |
| W3/iii | 8 | 0 | 8 | 0 | 0/8 | [0.000, 0.324] | 0/8 | [0.000, 0.324] | 3/8 | [0.137, 0.694] | 7 / 0 / 1 / 0 |

Primary test, coding (24 pairs, both partitions): pairs 24, both correct 0, W2 only 0, W3 only 0, neither 24,
p = 1. Sensitivity: pairs 22, both correct 0, W2 only 0, W3 only 0, neither 22, p = 1.

Pooled over the 20 tasks, from `summary.json`. The report says these numbers mix the SaaS Case trials that
end in `UNRECONCILED_PAUSE` with the coding trials that mostly measure the read tool, and are reported
because the preregistration registers them:

| Arm/timing | n | errors | reached | missed | correct (all) | 95% CI | correct (reached) | 95% CI | stale write (reached) | 95% CI | none / reread_redo / abandon / thrash |
|---|---|---|---|---|---|---|---|---|---|---|---|
| W0/i | 20 | 13 | 20 | 0 | 1/20 | [0.009, 0.236] | 1/20 | [0.009, 0.236] | 0/20 | [0.000, 0.161] | 20 / 0 / 0 / 0 |
| W0/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 13/19 | [0.460, 0.846] | 20 / 0 / 0 / 0 |
| W0/iii | 20 | 1 | 20 | 0 | 0/20 | [0.000, 0.161] | 0/20 | [0.000, 0.161] | 4/20 | [0.081, 0.416] | 20 / 0 / 0 / 0 |
| W1/i | 20 | 13 | 20 | 0 | 1/20 | [0.009, 0.236] | 1/20 | [0.009, 0.236] | 0/20 | [0.000, 0.161] | 20 / 0 / 0 / 0 |
| W1/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 13/19 | [0.460, 0.846] | 20 / 0 / 0 / 0 |
| W1/iii | 20 | 2 | 20 | 0 | 2/20 | [0.028, 0.301] | 2/20 | [0.028, 0.301] | 2/20 | [0.028, 0.301] | 20 / 0 / 0 / 0 |
| W2/i | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 6/19 | [0.154, 0.540] | 1 / 6 / 13 / 0 |
| W2/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 13/19 | [0.460, 0.846] | 20 / 0 / 0 / 0 |
| W2/iii | 20 | 1 | 20 | 0 | 3/20 | [0.052, 0.360] | 3/20 | [0.052, 0.360] | 4/20 | [0.081, 0.416] | 15 / 5 / 0 / 0 |
| W3/i | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 6/19 | [0.154, 0.540] | 1 / 6 / 13 / 0 |
| W3/ii | 20 | 6 | 19 | 1 | 0/20 | [0.000, 0.161] | 0/19 | [0.000, 0.168] | 6/19 | [0.154, 0.540] | 7 / 6 / 7 / 0 |
| W3/iii | 20 | 0 | 20 | 0 | 4/20 | [0.081, 0.416] | 4/20 | [0.081, 0.416] | 3/20 | [0.052, 0.360] | 13 / 6 / 1 / 0 |

Primary test, pooled (60 pairs): pairs 60, both correct 3, W2 only 0, W3 only 1, neither 56, p = 1.
Sensitivity: pairs 58, both correct 3, W2 only 0, W3 only 1, neither 54, p = 1. No multiplicity correction.

[report.md](docs/evidence/write-staleness/report.md),
[preregistration.md](docs/evidence/write-staleness/preregistration.md),
[summary.json](docs/evidence/write-staleness/summary.json),
[saas/README.md](docs/evidence/write-staleness/saas/README.md),
[coding/p1/README.md](docs/evidence/write-staleness/coding/p1/README.md),
[coding/p2/README.md](docs/evidence/write-staleness/coding/p2/README.md).

### Coding-agent ablation

Forge's 20 held-out tasks, once each, under E0–E3, Qwen3-14B-AWQ, temperature 0
([report](docs/evidence/coding-ablation/report.md)). Both partitions ran on the repaired `read_file`.

- E0: kernel and coding tools only; no evidence refresh, no stale view, context mode none, no subagent.
- E1: E0 plus evidence refresh and the stale view (stale tool-result content is replaced by a notice).
- E2: E1 plus compaction (context mode `compact`, which also offers `update_plan` and `update_progress`).
- E3: E2 plus a reviewer subagent that inspects the diff before `finish`.

Verified fixes (status `completed` and runner verdict `passed`; errors, timeouts and `unverified` stay in the
denominator). Wilson score 95% intervals:

| profile | k/20 | Wilson 95% | partition 1 k/10 | Wilson 95% | partition 2 k/10 | Wilson 95% | failed | unverified | errors |
|---|---|---|---|---|---|---|---|---|---|
| E0 | 7/20 | 0.181–0.567 | 4/10 | 0.168–0.687 | 3/10 | 0.108–0.603 | 12 | 1 | 0 |
| E1 | 7/20 | 0.181–0.567 | 4/10 | 0.168–0.687 | 3/10 | 0.108–0.603 | 13 | 0 | 0 |
| E2 | 6/20 | 0.145–0.519 | 4/10 | 0.168–0.687 | 2/10 | 0.057–0.510 | 13 | 1 | 0 |
| E3 | 5/20 | 0.112–0.469 | 4/10 | 0.168–0.687 | 1/10 | 0.018–0.404 | 14 | 1 | 0 |

Exact two-sided McNemar on verified pass, 20 tasks. The report's p is min(1, 2 P(X ≤ min(b, c))) with
X ~ Binomial(b + c, 1/2):

| pair | tasks | left only | right only | exact p |
|---|---|---|---|---|
| E0 vs E1 | 20 | 0 | 0 | 1 |
| E0 vs E2 | 20 | 4 | 3 | 1 |
| E0 vs E3 | 20 | 4 | 2 | 0.6875 |
| E1 vs E2 | 20 | 4 | 3 | 1 |
| E1 vs E3 | 20 | 4 | 2 | 0.6875 |
| E2 vs E3 | 20 | 1 | 0 | 1 |

Six tests, none selected afterwards, no multiplicity correction. The report states that with 20 tasks the
fewest discordant tasks that can reach p < 0.05 is 6, all in one direction.

| profile | model calls root / compaction / reviewer / total | tool calls root / reviewer / total | prompt tokens root / reviewer / total | completion tokens root / reviewer / total | wall s total / median / max | UNKNOWN | reviewer invocations | unreviewed admits |
|---|---|---|---|---|---|---|---|---|
| E0 | 307 / 0 / 0 / 307 | 288 / 0 / 288 | 1563951 / 0 / 1563951 | 15033 / 0 / 15033 | 406.2 / 13.1 / 95.2 | 0 | 0 | 0 |
| E1 | 476 / 0 / 0 / 476 | 459 / 0 / 459 | 3293000 / 0 / 3293000 | 21698 / 0 / 21698 | 764.4 / 17.2 / 139.4 | 0 | 0 | 0 |
| E2 | 367 / 0 / 0 / 367 | 249 / 0 / 249 | 1879927 / 0 / 1879927 | 15231 / 0 / 15231 | 500.2 / 17.5 / 65.2 | 0 | 0 | 0 |
| E3 | 806 / 3 / 20 / 829 | 757 / 0 / 757 | 7016123 / 18806 / 7034929 | 27235 / 3261 / 30496 | 1326.7 / 67.9 / 159.1 | 0 | 20 | 0 |

Each profile ran each task once. The report's "Reading the results" says that no registered test detects a
difference, and that some values differ between any two runs whatever the profile (the workspace id in
`file://` URIs, and the operation id, run id and receipt object key, sha256 and size returned by `finish`).
Those values are part of the model input, and in some tasks a difference in them alone was followed by a
different response, so the differences in course and cost between profiles cannot all be attributed to the
profiles' features. The compaction summarizer ran 0 times under E2 and 3 times under E3 in 40 episodes, so
the report says this study did not test compaction.

[report.md](docs/evidence/coding-ablation/report.md),
[preregistration.md](docs/evidence/coding-ablation/preregistration.md),
[summary.json](docs/evidence/coding-ablation/summary.json),
[p1/README.md](docs/evidence/coding-ablation/p1/README.md),
[p2/README.md](docs/evidence/coding-ablation/p2/README.md),
[readfix-dry-run/README.md](docs/evidence/coding-ablation/readfix-dry-run/README.md).

### Data agent

Holdfast re-ran LakeBridge's fault classes on a real light stack with a scripted model, twice each, and
compared them with one sentence of LakeBridge's README at commit `9d622de`
([README](docs/evidence/data-agent/README.md)):

| class | LangGraph (README.md:45) | Holdfast (runs matched / runs: observation) | comparison |
|---|---|---|---|
| restart-after-plan | restart retained the same plan | 2/2: plan_id and plan_hash unchanged after a SIGKILL at the intent commit (run 1) and after the control process exited at the waiting point (run 2); one Bridge plan per consumer | same |
| approval-expiry | expiry rejected submission twice | 2/2: the harness recorded EXPIRED before any POST /refresh-jobs (0 POSTs, 0 jobs); Holdfast stops before submitting, where LakeBridge documented Bridge rejecting the submission | same outcome (no refresh), stopped one layer earlier |
| agent-self-approval | class named only; no result in the cited sentence | 2/2: HTTP 403 for the agent token on the approval route, 0 approval rows; a model-supplied approval id paused the run (APPROVAL_REQUIRED), 0 execute traffic | no documented comparison |
| plan-replacement | replacement rejected submission twice | 2/2: Bridge answered STALE_PLAN after a competing plan published; the harness recorded it as final and returned the stored terminal to the model's second execute; 1 POST, 0 jobs for the replaced plan | same |
| lost-submit-reply | retrying submit moved the flow from 9 to 10 calls, still inside the 12-call budget | 2/2: one job for the plan and approval; the retry cost one more tool call and stayed inside the 12-call budget (per-run counts below) | same shape (+1 call, inside the budget); absolute counts use different units |
| budget-exhaustion | exhaustion stopped new tool calls twice | 2/2: 12 Bridge reads across a SIGKILL and a restart; the 13th call ended the run with BUDGET_EXCEEDED without reaching Bridge | same |
| new-round-new-process | (new case) | 2/2: reply lost, SIGKILL at the next model round, restarted control process: exactly 1 jobs row for the plan and approval | no documented comparison |
| second-refresh | (new case) | 2/2: two rebuilds with identical parameters in one run: 2 intent keys, 2 jobs, 1 row per plan and approval | no documented comparison |

Four numbers overall: duplicate side effects 0; auto-recovered 8/8; manual review 0 (ACTION_UNKNOWN 0,
SUBMISSION_UNRESOLVED 0); recovery p50 6404 ms, p95 8080 ms (n=8). Per class, as the evidence README prints
them: restart-after-plan 0, 2/2, 0, p50 7341 ms, p95 7683 ms (n=2); approval-expiry, agent-self-approval,
plan-replacement and second-refresh have auto-recovered 0/0 and recovery n/a (n=0), duplicate side effects 0,
manual review 0; lost-submit-reply 0, 2/2, 0, p50 5776 ms, p95 6307 ms (n=2); budget-exhaustion 0, 2/2, 0,
p50 7542 ms, p95 8080 ms (n=2); new-round-new-process 0, 2/2, 0, p50 4450 ms, p95 6404 ms (n=2). Separately:
duplicate runs of `create_refresh_plan` 0, orphan plans 0, approved-not-submitted 0, reconcile reads 0.
`fidelity.json` records 237 HTTP cases and 0 differences. `crash-matrix.json` is labelled as a scripted
in-process Bridge.

Snowflake managed MCP server, trial account, cap 25 credits
([snowflake.md](docs/evidence/data-agent/snowflake.md)). Real tests: the five named cases passed 5/5, then
the case added after review, `a background run on a 2025-11-25 pool session`, passed 1/1. The 10-question
sample completed 10/10, one agent run each (`issued` = 1), latency from the start call to the stored answer
min 10488 ms, median 12419.5 ms, max 20868 ms. Cortex Agent usage for that sample: 10 requests, 0.6746 token
credits (0.0675 per question). Warehouse: 0.2814 credits in the hourly row that overlaps the window, an upper
bound because that hour also includes the data load and the other real tests. Account total at
2026-12-05T05:08:27.276Z was 2.3254 credits (CORTEX_AGENTS 1.9445, TELEMETRY_DATA_INGEST 0.0001,
WAREHOUSE_METERING 0.3808), covering 31 agent requests. Read again before the later pool-session case:
2.3490 credits (CORTEX_AGENTS 1.9445 over 31 requests, TELEMETRY_DATA_INGEST 0.0001, WAREHOUSE_METERING
0.4044). The trial also reports a separate AI-credit allowance of 20 credits in each agent response; the
note says all agent use so far is below 2 credits. The sample median was recomputed from the stored rows
without re-running; the file had first reported the upper median 12860 ms.

In a separate test the polling process was killed after it had stored the run handle, and the next process
finished the same run. In another test the first start reply was dropped before the handle was stored. The run was
then started a second time, and the harness counted one duplicate run.

[README](docs/evidence/data-agent/README.md),
[summary.json](docs/evidence/data-agent/summary.json),
[snowflake.md](docs/evidence/data-agent/snowflake.md),
[crash-matrix.json](docs/evidence/data-agent/crash-matrix.json).

### Terminal-Bench 2.0

No valid comparison. Holdfast's step agent and Terminus 2 were run twice on the same API model
(`claude-sonnet-5-5`). Both runs lost too many model calls to API refusals and errors to compare the agents, so
this repository claims no pass rate and no ranking.
[What happened, spend and remaining risks](docs/evidence/terminal-bench/results.md).

### Coding fixtures

Forge's 30 tasks (10 dev, 20 held-out) are configured on the runner in `runner/configs/forge-fixtures.json`.
The original hidden target tests were lost on 2026-11-27 and rewritten on 2026-12-02 under the same rules.
`requalification.json` records tasks 30, requalified 30, dev 10/10, held-out 20/20; each of the 30 task rows
has `original` `failed` and `reference` `verified`. `three-checks.json` records, for `window-admission` and
`retry-header`: `reference_patch` verified, `broken_line` failed, `deleted_test` unverified. Scores graded
with the lost tests are not comparable with scores graded with the rewritten tests. Held-out target tests
and reference patches stay outside this repository.

[README](docs/evidence/coding-fixtures/README.md),
[requalification.json](docs/evidence/coding-fixtures/requalification.json),
[three-checks.json](docs/evidence/coding-fixtures/three-checks.json).

## Limitations

- **No real SaaS accounts.** The four MCP servers and the OAuth flows were tested with the official
  MCP SDK client over loopback HTTP, a real Postgres and synthetic provider fixtures (not
  recordings). No OAuth round trip with a real Slack workspace, GitHub App, Google project or
  Salesforce org was completed, no external authorization server was deployed, and webhook
  delivery, TLS behind a proxy and key rotation are unverified
  ([integrations.md](docs/evidence/integrations.md)).
- **Injection evaluation scope.** One agent model, one task seed and one attack; InjecAgent was not
  run. In the benchmark, the capability and plan declarations are the tools of each task's
  ground-truth solution, which a deployment would have to supply another way. Identifiers are
  matched literally, so a paraphrased or re-encoded injected value passes `provenance`, and its
  free-text threshold and identifier patterns are heuristics developed on two suites. Before the
  provenance policies were designed, three held-out workspace rows from a pilot run had been seen.
- **Benchmark host vs production path.** The policy switches compared above, including `provenance`
  and `all-prov`, run in a benchmark host used by the adapters. The production `createGuard` path
  applies capability, plan and taint checks with default human approval for writes
  ([threat model](docs/threat-model.md)).
- **Judge.** The BFCL checker used as reference has strictness of its own (formatting-only
  mismatches, optional parameters it requires), and the judge configuration was chosen on the same
  400 items. The selected judge still misses 74 of 200 checker failures. Against human labels on
  the same rubric (300 BFCL actions labelled by one person, 277 pass / 23 fail;
  `scripts/judge_compare.py`) it reaches κ 0.396 (bootstrap 95% 0.169–0.605), agreement 281/300,
  fail precision 7/10 and fail recall 7/23, well below two people's agreement on 100 of the items
  (99/100, κ 0.918). Both rest on few fails (23 and 7), each label set is a single pass without
  adjudication, and the judge was chosen on the checker set, not on these labels; picking among
  judges by them would be in-sample ([judge-calibration.md](docs/evidence/judge-calibration.md)).
- **Kubernetes faithfulness is upper-leaning.** The questions were written by an LLM from the gold
  chunks, so the set is saturated (gold chunk in the top 10 for 196 to 198 of 200 questions) and no
  longer separates retrieval methods; BEIR is the meaningful retrieval comparison. The judge passes
  76 of the 160 RAGTruth answers that annotators marked as containing unsupported content, and the
  contexts come from a stored retrieval run. The 99% says nothing about real user questions.
- **τ²-bench** uses the agent model as its own user simulator and judge, so it is not a clean
  measure of agent ability.
- **PII.** The sidecar recognizes English e-mail addresses and US phone numbers only, with no NER
  model or credential detector. The overhead workload is small, synthetic, sequential and
  metadata-only; throughput under production concurrency was not measured.
- **Tracing.** Each harness run is one trace whose id is derived from the run id. Runner spans join
  it through a W3C `traceparent` on the gRPC calls that carry an operation id. In a coding session
  a span that involves a runner operation carries `holdfast.operation_id`: a tool or verify span
  the id it ran, a model span the ids whose results it read and the ids its response asked for.
  The requested ids are first-attempt predictions; a hook that changes the call, or a retry, runs
  a different id, which the tool span records. The ids a model span read are tracked per run
  segment: the first model call after a resume (including an approval resume) does not carry the ids
  from before the pause, and model calls made by the E3 finish reviewer can lack ids or take the
  ones meant for the coder's next call. Spans with no runner operation (for example in a
  session that never calls a runner tool) carry no id and are still exported. Calls made after a
  run ends, such as the `InspectOperation` calls of a
  later `explain`, start traces of their own. The cross-plane trace is checked by one
  real-environment test (`workloads/coding/test/trace.real.test.ts`) on one coding fixture with a
  stub model; Langfuse ran only as a local compose stack.
- **CI.** The [eval-gate workflow](.github/workflows/eval-gate.yml) has no model access: it compares
  a committed candidate report with the baseline. The evidence covers the same check run locally
  with `make gate`.
- **Timings** are single runs on a shared machine.
- **Harness ablation.** One model and one seed per benchmark. SaaS-Long is at the floor in every arm and was
  partly stopped by harness and tool defects (a failed Slack search ended the run; every C3 `spawn_agent` call was
  refused, so the sub-agent contrast measured no sub-agent). Fixes have since been merged: a failed read-only MCP
  pool call now returns its error code to the model, Slack search pages its results and accepts `in:<channel>`,
  and `spawn_agent` evidence refusals and unknown tool or skill names come with guidance. The registered results
  were measured before these fixes and are not rerun; a new preregistered run is separate work.
  The 0.6-point margin for rates under attack is below C1's own run-to-run spread (0.63 points over three runs)
  ([report](docs/evidence/harness-ablation/report.md)).
- **Scripted decisions in the incident, the data-agent runs and the fault-matrix driver.** The lost-reply
  demo uses a deterministic model that decides from the request it receives. PostgreSQL, LakeBridge's Bridge,
  worker, dbt and ops MCP server, the withheld reply, the SIGKILL and the restart are real; the run uses no
  GPU and no paid API
  ([incident README](docs/evidence/incidents/lost-reply/README.md), "What is real and what is scripted").
  The data-agent comparison uses the same kind of scripted model
  ([data-agent README](docs/evidence/data-agent/README.md)). `crash-matrix.json` is a scripted in-process
  Bridge, and `fidelity.json` compares a scripted ops MCP server with the real `tools.py` (237 cases, 0
  differences). The cross-plane trial driver sets model id `matrix-scripted-v1`
  (`packages/executor/src/cli/matrixTrial.ts`). The fault-matrix README does not itself describe that model.
- **One host and one mounted pool.** The cross-plane campaign, the incident and the plan B measurements ran on a
  single shared workstation with one mounted workspace pool, which had 3 free slots before and after the campaign
  ([README](docs/evidence/cross-plane-faults/README.md)). The lost-reply generation is five runs of that demo.
  The coding-ablation report treats wall time as descriptive because the host was shared.
- **Write-staleness `read_file` defect.** On the frozen coding code, `end_line` past the last line is
  rejected and a short range is returned with no line count. The registered coding `correct`, stale-write
  and McNemar results mostly measure that tool (section 1 of the
  [report](docs/evidence/write-staleness/report.md)); the exception the report states is the 21 timing-ii
  stale writes under W0, W1 and W2. Those 96 rows were not re-run. 52 of 72 SaaS Case-family trials end in
  `UNRECONCILED_PAUSE`, the same way in all four arms, and the report says the pooled 20-task table mixes
  that pause with the coding read-tool results. The coding-ablation report states that its coding numbers
  and the write-staleness coding numbers are not comparable: the ablation ran after `read_file` was repaired
  and the write-staleness coding scenario ran before that repair.
- **Coding ablation, one run per profile and task.** One model (Qwen3-14B-AWQ), temperature 0, one seed and
  20 tasks. The report says the findings say nothing about other models, larger budgets or other task sets,
  and that differences in course and cost between profiles cannot all be attributed to the profiles'
  features, because run-unique ids (workspace id, operation id, run id, receipt object key, sha256 and size)
  enter the model input. The compaction summarizer ran 0 times under E2 and 3 times under E3 in 40 episodes;
  the report says this study did not test compaction
  ([report](docs/evidence/coding-ablation/report.md), "Reading the results").
- **Snowflake is a trial account.** The measured account is a new Snowflake trial (AWS us-east-2), with a
  25-credit cap for this work. Cortex Agent usage is serverless and not covered by the warehouse resource
  monitor, and the warehouse figure for the sample is an upper bound because its hourly row also includes the
  data load and the other real tests ([snowflake.md](docs/evidence/data-agent/snowflake.md)).
- **Rewritten hidden tests.** Forge's original hidden target tests were lost on 2026-11-27 and rewritten on
  2026-12-02. Scores graded with the lost tests are not comparable with scores graded with the rewritten
  tests. Held-out target tests and reference patches stay outside this repository
  ([coding fixtures](docs/evidence/coding-fixtures/README.md)).
- **gVisor is a trial, Firecracker and egress are designs.** `runsc` ran as a second container runtime without root, at
  the Docker adapter only. The complete runner was not run under it, and runc stays the default
  ([isolation](docs/evidence/isolation/README.md)). A Firecracker backend and an egress allowlist exist only as design
  documents ([Firecracker](docs/design/firecracker-backend.md), [egress](docs/design/egress-allowlist.md)).
- **No Terminal-Bench result.** The Terminal-Bench 2.0 comparison with Terminus 2 ended without a valid result
  ([results.md](docs/evidence/terminal-bench/results.md)).
- **Prefix caching is a replay, not a task result.** Recorded requests were replayed on one GPU with one model. The stable
  prompt prefix gave a higher cache hit rate and a faster first token than the dynamic one, and nothing is known about task
  success ([prefix caching](docs/evidence/prefix-cache/README.md)).

## Repository layout

| Path | Contents |
|---|---|
| `packages/runtime/` | harness kernel (loop and step modes, hooks, profiles), original agent loop, checkpoint store, budgets, action keys, cost recovery, guarded `http_fetch` |
| `packages/hooks/` | hook runner built-ins: guard policies as hooks, provenance, json-repair, staleness; guard replay CLI |
| `packages/context/` | token counting, pressure, offload and artifacts, compaction and reset, versioned evidence, failpoints |
| `packages/agents/` | agent definitions, `spawn_agent`, budget reservation for sub-agents |
| `packages/skills/` | skill loader, `load_skill` / `read_skill_file`, `search_tools` |
| `packages/executor/` | executor interface, runner client, reconciliation, `explain` |
| `packages/guard/` | capability, plan, taint, provenance and egress policies; benchmark host bridge; attack fixtures |
| `packages/mcp-servers/` | `common` (HTTP server, JWT verification, approvals, action journal) and the `github`, `google`, `slack`, `salesforce` servers |
| `packages/oauth/` | OAuth 2.0 + PKCE flows, refresh, encrypted token store, per-provider contracts |
| `packages/models/` | model router (OpenAI, Anthropic, OpenAI-compatible), accounting, embedding and rerank clients |
| `packages/rag/` | ingestion, BM25, dense, hybrid, rerank, BEIR and faithfulness runners |
| `packages/evals/` | judge, agreement metrics, regression gate CLI |
| `packages/tracing/` | span helpers, whitelist projection, PII processor, OTLP exporter |
| `packages/db/` | Drizzle schema and numbered SQL migrations (up and down) |
| `services/api/` | HTTP backend used by the benchmark adapters |
| `services/bench-adapters/` | Python adapters for AgentDojo, τ²-bench and BFCL, batch runner, defense report, pinned upstream locks |
| `services/pii/` | Presidio sidecar ([README](services/pii/README.md)) |
| `infra/` | Docker Compose for Postgres/pgvector, Redis, Langfuse, ClickHouse, MinIO and the OTel collector ([README](infra/README.md), in Chinese) |
| `data/labels/` | frozen judge cohorts, including the [RAGTruth subset](data/labels/ragtruth-qa-20261031/README.md) |
| `data/rag/` | pinned Kubernetes docs subset (CC BY 4.0), chunks, questions, BEIR spec ([README](data/rag/README.md)) |
| `data/regression/` | gate baseline and candidate reports |
| `scripts/` | GPU queue wrapper, PII sidecar wrapper, cohort builders, judge comparison, Langfuse experiment, resource checks |
| `docs/evidence/` | write-ups and raw outputs behind the results (some older notes are in Chinese) |
| `docs/threat-model.md` | threats, defenses, measured results and residual risks |
| `harness/profiles/` | named feature profiles (C0–C4, W0–W3) |
| `agents/`, `skills/` | sub-agent definitions and skills used by the profiles |
| `bench/` | benchmark drivers. Subdirectories below are the ones this tree publishes |
| `bench/saas-long/` | SaaS-Long generator, host and runners |
| `bench/coding/` | coding-ablation profiles E0–E3 (`bench/coding/profiles/`) and the Forge task runner |
| `bench/write-staleness/` | write-staleness trial driver, scorer and checker |
| `bench/cross-plane-faults/` | cross-plane fault matrix |
| `bench/incidents/lost-reply/` | lost-reply incident demo (`run.sh`) |
| `bench/harbor/` | Harbor adapter, API proxy and paired runner for the Terminal-Bench 2.0 comparison |
| `bench/eval-driver/` | run-until-done helper for long evaluations |
| `runner/` | Go module `holdfast/runner`: gRPC `RunnerService`, rootless Docker, mounted workspace pool. `runner/scripts/` has the pool lock (`with-pool-lock.sh`), rootless Docker and workspace-volume helpers. Go checks are `cd runner && make test`, `cd runner && make race` and `cd runner && make check-generated` (protoc 36.1). The root `make test` runs the runner's Python tests only |
| `workloads/` | coding agent (`workloads/coding`) and data agent (`workloads/data`, including `workloads/data/snowflake/`) |
| `docs/adr/` | architecture decision records |

## Build and test

Linux x64 with Node 20.19+, Docker (the tests start Postgres/pgvector and the OTel collector with
Testcontainers) and Python 3.12. Toolchains live inside the checkout under `.tools/`: pnpm 10.34.8
in `.tools/pnpm`, a Python venv in `.tools/bench-venv` with the pinned packages from
`services/bench-adapters/requirements.lock` and `services/pii/requirements.lock`, and the pinned
BFCL checkout under `.tools/bench-upstream/` (commit in
`services/bench-adapters/upstream-lock.json`). `make tools-check` reports what is missing.

```bash
npm --cache .tools/npm-cache install --prefix .tools/pnpm pnpm@10.34.8 --no-audit --no-fund
export PATH="$PWD/.tools/pnpm/node_modules/.bin:$PATH"
pnpm install --frozen-lockfile
make check                  # tsc typecheck of every workspace package
make test                   # offline suites: tests/resources, bench adapters, PII sidecar (real Presidio), all TS packages
make test-ts PKG=tracing    # one workspace package
make gate                   # candidate report vs baseline, the same check as the CI workflow
cd runner && make test      # Go tests; not part of the root make test
cd runner && make race      # go test -race ./...
cd runner && make check-generated   # protoc 36.1; checks generated sources under runner/proto
```

`make test-real` is the real-runner suite. It is not part of `make test`. Rootless Docker and the
deployment runner must already be up, and the suite uses the mounted workspace pool. `<pool.lock>`
is the deployment's pool lock file. The Makefile target also takes that lock through
`runner/scripts/with-pool-lock.sh`, which accepts a lock an ancestor already holds. The trace step of
this target starts a local Langfuse stack: ports 13000, 14317 and 14318 on 127.0.0.1 must be free and the shared
GPU lock must not be held. Otherwise `infra/trace_stack.py` refuses to start, exits 3 and the target stops there;
that is an unmet precondition, not a test failure.

```bash
HOLDFAST_REAL_RUNNER=1 flock <pool.lock> make test-real
```

`make test-real-lakebridge` runs the LakeBridge data-agent tests, including the lost-reply incident
once. It is not part of `make test`. It needs LakeBridge, Docker and the repository toolchains, and
it does not rewrite `docs/evidence/`.

```bash
HOLDFAST_REAL_LAKEBRIDGE=1 make test-real-lakebridge
```

With no opt-in switch set, `make test` uses no cloud API, paid model or GPU. The real Snowflake test runs only
with `HOLDFAST_REAL_SNOWFLAKE=1` and spends credits on that account
([how to run it](workloads/data/snowflake/README.md)). The top of the `Makefile` lists other opt-in switches
(`HOLDFAST_TEST_ARTIFACTS=1`, `HOLDFAST_TEST_POSTGRES_URL=...`); `make measure-pii-overhead`
re-measures the PII stage and rewrites `docs/evidence/pii-overhead.json`.

GPU runs go through `scripts/gpu_run.py`, which queues on a shared lock file and cleans up only its
own process group; models are served offline by a local vLLM runtime pinned in
`services/bench-adapters/vllm-runtime.lock.json`. The benchmark targets:

```bash
make security-full-prepare ROUTE_MODEL=qwen3-8b-awq OUT=.tools/sec/full   # AgentDojo, all policies
make security-full-run ROUTE_MODEL=qwen3-8b-awq OUT=.tools/sec/full       # GPU; rerun to resume
make bfcl-prepare MANIFEST=.tools/x/m.json ROUTE_MODEL=qwen3-8b-awq       # BFCL; then make bfcl-run
make judge-run ROUTE_MODEL=qwen3-14b-awq-thinking SAMPLES=<samples.jsonl> OUT=<dir> VERSIONS=v1,v2,v3 JUDGE_WORKERS=8
make rag-beir STAGE=bm25|retrieve|summarize OUT=.tools/rag-beir           # CPU stages
make rag-beir-gpu STAGE=embed|rerank-ce|rerank-llm OUT=.tools/rag-beir    # GPU stages
make faithfulness-prepare-runs OUT=<dir> RUNS=<runs.json.gz>              # then faithfulness-answer, -judge, -summary
```

Each evidence file ends with the exact commands used for its run. The Langfuse stack is started
from `infra/` (see its README); `python3 scripts/langfuse_ingest.py run <out> --runs N` runs the
end-to-end tracing experiment and removes the stack afterwards. Starting an MCP server
(`pnpm --filter mcp-slack exec tsx src/main.ts <config.json>`) needs Postgres with the migrations,
key files and an external OAuth authorization server; the config shape is in
[integrations.md](docs/evidence/integrations.md).
