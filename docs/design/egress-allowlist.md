# Design: an egress allowlist for runner sandboxes

Status: design only. Nothing here is built or tested in Holdfast. The default stays "network off".

## Recommendation

Keep `--network none` for every profile. No current workload needs the network: the 30 repair fixtures run without a
network ([coding fixtures](../evidence/coding-fixtures/README.md)).

If a workload needs it later, add an opt-in allowlist per profile. Do not give the sandbox a network interface.
Keep `--network none` and mount one Unix socket per operation that leads to an Envoy proxy on the host. The proxy
allows a short list of host names. This needs no root, unlike the way Warden did it. Plan about 8 working days.
`verify` never gets the socket.

## How it fits the runner

Today the Docker adapter writes `--network none` as a fixed argument
([docker.go](../../runner/internal/sandbox/docker.go), `Start`), and a real test checks that `lo` is the only
interface ([docker_integration_test.go](../../runner/internal/runnerclient/docker_integration_test.go)). Both stay
true in this design. The command approval hook also accepts a command without a person only when the profile facts say
`network: 'none'` ([autoApprove.ts](../../workloads/coding/autoApprove.ts)).

1. **Policy.** `sandbox.Profile` ([types.go](../../runner/internal/sandbox/types.go)) gets an optional list
   `egress_domains`. Only the operator's configuration can set it. A request cannot, so the RPC contract does not
   change. An empty list means no socket, and the container arguments stay exactly as they are now.
2. **Grant.** Before `docker create`, the runner makes a private directory for the operation with one socket in it, and
   publishes one Envoy listener on that socket with the profile's domains. The socket identifies the operation, so no
   IP address pool is needed.
3. **Sandbox.** The adapter adds one bind mount for the socket. A small forwarder inside the container listens on
   `127.0.0.1:3128` and copies bytes to the socket. `HTTP_PROXY` and `HTTPS_PROXY` point at it. A program that ignores
   them has no route and no DNS.
4. **Proxy.** `CONNECT name:443` and plain HTTP by `Host` pass only for listed names. Everything else gets 403. The
   proxy resolves names itself and refuses private, loopback, link-local and metadata addresses after resolution. TLS
   is not opened.
5. **End.** The listener and the socket are removed when the operation reaches a terminal state. If the job state is
   unknown, the grant is removed at once and the directory stays for reconciliation.

Envoy runs as an ordinary user process next to the runner and reads its listeners from a file that the runner replaces
with an atomic rename.

### What to take from Warden

`controlplane/internal/scheduler/egress.go` in Warden (397 lines) has the useful parts: domain checks, one filter chain
per run, a closing default for unknown sources, and the atomic file update. It is in a Go `internal` package, so
another module cannot import it. The code has to be copied, with a provenance note, and changed: socket listeners in
place of source addresses, operation IDs in place of run IDs, and the address filter from step 4, which Warden's
generator does not have. The transparent TLS listener is not needed.

Warden attaches the sandbox with a network namespace and an ipvlan interface (`runtimes/runc/egress.go`). That path
does not fit here. The Holdfast daemon runs without a bridge and without iptables, on the host network of
`rootlesskit` ([rootless-docker.sh](../../runner/scripts/rootless-docker.sh)), and has no right to create interfaces
there.

## Privileges

| Step | Root? | Why |
| --- | --- | --- |
| Envoy on Unix sockets, runner writes its configuration | no | user files only |
| Bind mount of one socket into the sandbox | no | the rootless daemon already mounts the workspace |
| Warden's way: `ip netns add`, ipvlan interface, addresses | **yes** | needs NET_ADMIN and SYS_ADMIN on the node |

With gVisor the sandbox must be allowed to connect to a host socket (runsc option `--host-uds=open`), which is off by
default and widens the boundary. With Firecracker the same stream would go over vsock.

## What changes in the risk model

- **Reconciliation.** Today a lost `run_command` can only have changed its own workspace, and the revision shows that.
  With egress it may also have changed something outside. Profiles with a non-empty list must therefore lose automatic
  approval, and an unknown outcome needs a person ([ADR 0006](../adr/0006-unknown-outcome-reconciliation.md), rule 4).
- **Data can still leave** through a listed name, for example a registry or code host that accepts uploads. A name list
  limits the destination, not the content. Prefer a read-only package mirror to public hosts.
- **Wildcards** such as `*.example.com` trust everyone who can create a name there. Start with exact names only.

## Warden's measured numbers

Envoy 1.40.2, real runc sandboxes in a lab container on the same host as Holdfast. Local test servers took the place of
the Internet. Files are in the Warden repository.

| Measurement | Result | Source |
| --- | --- | --- |
| Allowed requests that reached the server | 4 of 4, two runs | `docs/STATUS.md` (Task 10), `docs/evidence/task-10/egress-runc-20261028-run1.json`, `run2.json` |
| Forbidden attempts stopped: other name, suffix trick, plain HTTP, other TLS name, direct connection, run without a grant | 10 of 10, two runs | the same files |
| Grant takes effect | 65 ms and 58 ms | the same files, `reload_grant_latency` |
| Revocation takes effect | 36 ms and 20 ms | the same files, `reload_revoke_latency` |
| Runs created through Warden's API, one allowed and one blocked | the allowed run reached the server, the blocked run got 403 | `docs/evidence/task10-api-egress/result.json` |
| gVisor pods behind Cilium policies and the same proxy | 40 of 40 checks | `docs/evidence/task-10/cilium-lab-20261112/README.md` |

The latencies come from polling every 50 ms, so they are coarse. One of the ten blocked cases is an allowed TLS name
with a forbidden `Host` header: the connection is made, but only to the allowed server.

Warden did not measure added request latency, throughput, or many grants at once.

## Effort

About 8 working days for one person.

| Part | Days |
| --- | --- |
| Profile field, validation, container arguments, unit tests | 1 |
| Listener generator, copied and changed, with tests | 2 |
| Socket directory, grant lifecycle, crash cases | 2 |
| Forwarder inside the sandbox | 1 |
| Approval and reconciliation rules for such profiles | 1 |
| Real tests: the ten blocked cases again, plus private addresses | 1 |

Basis: an estimate from Warden's size, not a measurement: 397 and 113 lines of code in the two files named above, and
1,492 lines of tests beside them (line count on 2026-12-11).

## Unproven

- Everything in Holdfast: no code exists, and no Envoy listener on a Unix socket was tried.
- Whether the mapped UID 1000 in the sandbox can open the socket with safe file modes.
- Whether common tools (pip, npm, git, go) work through the forwarder. Programs without proxy support will not.
- The address filter after DNS resolution, and name rebinding.
- Behaviour when Envoy restarts while an operation runs.
