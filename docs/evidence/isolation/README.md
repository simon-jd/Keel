# gVisor trial: isolation and overhead

Measured on 2026-12-11 with gVisor release 20261019.0 (`runsc`, systrap platform), Docker 29.10.1, runc 1.5.3 and kernel 7.0.0-42 on an i9-13900K host.

**Result.** `runsc` works as a second runtime for the runner's containers on a rootless Docker daemon, without root. The memory limit holds. A container start takes about the same time as with runc. The tests of three repair tasks take 1.2 to 1.4 times as long. The limit of 64 processes behaves differently and needs a decision before real use. runc stays the default.

## Overhead

Ten repetitions after one warm-up. Both runtimes ran in every repetition and took turns going first. Times are milliseconds, as median (minimum to maximum).

| Step | runc | runsc | Ratio of medians |
|---|---|---|---|
| `true`: start request until the start is confirmed | 428 (371 to 561) | 451 (400 to 640) | 1.05 |
| clamp, target tests | 361 (313 to 405) | 479 (414 to 587) | 1.33 |
| clamp, regression tests | 397 (369 to 458) | 553 (466 to 629) | 1.39 |
| expiry, target tests | 303 (270 to 368) | 379 (344 to 572) | 1.25 |
| expiry, regression tests | 392 (333 to 438) | 474 (413 to 554) | 1.21 |
| ranges, target tests | 304 (272 to 412) | 402 (333 to 489) | 1.32 |
| ranges, regression tests | 399 (355 to 483) | 561 (464 to 794) | 1.40 |

The start time covers `sandbox.Docker.Start`: the daemon check, `docker create`, `docker start` and the confirming inspection. The test times are the container's own start and finish times as Docker records them. Every container had the limits of the deployed Python profiles: 256 MiB of memory without swap, one CPU, 64 processes, no network.

Raw rows: [overhead-rows.jsonl](overhead-rows.jsonl). Summary: [overhead-summary.json](overhead-summary.json).

A second session on the same day, with the final code and while a load test ran on the host, gave ratios of 1.21 to 1.44 for the tests and 0.89 for the start: [overhead-rows-2.jsonl](overhead-rows-2.jsonl), [overhead-summary-2.json](overhead-summary-2.json).

Workspace preparation was not measured. `PrepareWorkspace` copies files on the host and never calls the container backend, so the runtime cannot change it, and a real measurement needs the volume pool.

## Limits

runsc cannot set its own cgroup limits under a rootless daemon. It asks the system instance of systemd (`runsc/cgroup/systemd.go` in its source), which an ordinary user may not control. It therefore runs with `--ignore-cgroups`, and [runsc-scope](../../../runner/scripts/gvisor/runsc-scope) starts it inside a scope of the user's own systemd instance with the container's limits.

| Check | runc | runsc |
|---|---|---|
| Child process allocates 320 MiB, limit 256 MiB | the child is killed, the parent goes on | the whole container ends, exit 137, `OOMKilled` is true |
| Child process allocates 128 MiB | not run | succeeds |
| More processes than the limit allows | `fork` fails with `EAGAIN` (runner test, not repeated here) | the whole container ends with exit 2 after 10 to 13 children |
| Cancel a parent and a child that ignores SIGTERM | no host process is left | no host process is left |
| UID, capabilities, no-new-privileges, read-only root, loopback only | pass | pass |

Test log: [real-tests.txt](real-tests.txt).

Three differences matter to anyone who would use this for real work:

- **The process limit counts gVisor's own threads.** 64 is too low for a task that starts many processes, and reaching the limit ends the container instead of failing one `fork`. A profile for runsc needs its own number.
- **The guest does not see its limits.** `/sys/fs/cgroup/memory.max` does not exist inside, so the tests read the limits on the host.
- **`docker top` is wrong under runsc.** It matches process IDs from inside the sandbox against host processes and listed `systemd` and `kthreadd`. The tests use the process ID that the daemon records.

## What this does not show

- **The complete runner under runsc.** `TestRealDockerRunnerIsolationQuotaAndCancellation` now follows the profile's `runtime`, but it needs the workspace volume pool. The existing pool belongs to the deployed runner, and mounting another one needs root. The trial stops there. Its tests drive the production Docker adapter directly and say nothing about the workspace size limit.
- **General performance.** These are three small Python tasks on a shared desktop host, in one session. The load average was 3.0 before and 4.4 after. No builds, large file trees or long tests were measured.
- **Security.** Nothing here tests whether gVisor stops an attack.

## Repeat it

```
bash runner/scripts/gvisor/fetch-runsc.sh
bash runner/scripts/gvisor/spike-docker.sh start
bash runner/scripts/gvisor/run-tests.sh '^(TestDockerAdapterIsolationAndCancellationPerRuntime|TestRunscMemoryLimitKillsOverAllocation)$'
bash runner/scripts/gvisor/run-tests.sh '^TestIsolationOverheadMeasurement$' new-rows.jsonl
python3 -IB runner/scripts/gvisor/summarize.py new-rows.jsonl
bash runner/scripts/gvisor/spike-docker.sh stop
```

To use runsc with a runner, register it with that runner's daemon and set `"runtime": "runsc"` in the profile.
