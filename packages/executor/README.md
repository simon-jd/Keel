## Read a session after the executor stops

Run the reader from `packages/executor` with the deployment's existing PostgreSQL URL in `HOLDFAST_DATABASE_URL`, its operator token file in `HOLDFAST_TOKEN_FILE`, and its authorized tenant in `HOLDFAST_EXPLAIN_TENANT`. For an operator restricted to one run, also set `HOLDFAST_EXPLAIN_RUN` to its session UUID. Use a separate credential and endpoint for each distinct access scope. Set `HOLDFAST_EXPLAIN_SOCKET` to an unused absolute socket path inside an operator-owned directory with mode 0700.

```sh
node --import tsx src/cli/serveExplain.ts
```

Once the reader prints `ready`, run the client with the same socket and the corresponding bearer token in `HOLDFAST_EXPLAIN_TOKEN`. The client accepts either a session ID or an operation ID.

```sh
node --import tsx src/cli/explain.ts --session-id "$session_id"
```

The standalone reader opens read-only PostgreSQL snapshots. A missing live runner delegation appears as an `inspect_error` alongside the persisted outcome. SIGTERM or SIGINT closes the listener.

## Testing schema-five upgrades

The migration tests run the previous runner to create its own journal before starting the current binary.
Set `HOLDFAST_SCHEMA5_SOURCE` to the `runner/` directory from revision `b990e5aaeddd6509de6e6c4c98c798eb7aef6110`, or supply that revision's compiled server through `HOLDFAST_SCHEMA5_RUNNER`.
The measurement host keeps a copy of the source under `~/Desktop/holdfast-data/test-fixtures/b990e5aaeddd6509de6e6c4c98c798eb7aef6110/runner` so the previous version stays available after integration.
