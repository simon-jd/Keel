# Cross-plane recovery evidence

Campaign `36df908b-76cf-4258-a377-048781d38b42` ran on `postedism-ubuntu-system-selfuse` from 2026-11-30T00:29:16.302689Z to 2026-11-30T00:34:06.608441Z. All 30 identities were assigned before the first fault. The harness, runner and workload observations for each identity are in [matrix.json](matrix.json).

| Fault boundary | Trial 1 | Trial 2 | Trial 3 | Trial 4 | Trial 5 |
| --- | --- | --- | --- | --- | --- |
| After the paid reservation or intent commit, before StartOperation | [resent](explain/ce4652d0cea742cdb176b157bce4a039bb4ade4f7622d83ad60ceea7eb795612.json) | [resent](explain/32bfe0eea2cfa1cbac5d1fa810c72f0d16372c4a87cb4be8bf0bad8d2517d538.json) | [resent](explain/2df56562daaeaebb9e808124de53eebe70dbd16e0f28c6db10f67a50bb978a22.json) | [resent](explain/48effb514e1d0c637eeaf0ac85209c13adacfc0785066561cfd5d7deaa216732.json) | [resent](explain/b74f0b8026e24c480701106a81da8015493486fd968f96250951ad0f28f3d646.json) |
| After PREPARED, before process start | [resent](explain/6416962e00fc331eef0c3e67366d7ead2d1641bc365237b96eb2a4d48ebba30e.json) | [resent](explain/69e4e46cbc021cd80f6d3a6cb6f1bc1ad48a1a703d599c7483c1410c0c0f9429.json) | [resent](explain/67470b222a8d0f81e30cb2a9594bf657873fa526b06a655ce9f7766883a4b96d.json) | [resent](explain/4a49582dcb7558bd2af777b0323010e2dfb170b2189ffd10be60e5a9396db1b3.json) | [resent](explain/81a0e706662c39a761a5ca4b2a2986a2318099ee27829465a7de1a9937130949.json) |
| After Docker start intent, before the start command | [manual](explain/a0e3661e7056bef3b13608d86a697f8468f428092a860e4545e98e438013af71.json) | [manual](explain/27c30c1739ecced284ecb109840591f8b13951f11884d2b445bea658d9338dbf.json) | [manual](explain/148f8be00f402020b3472a2f69d9b0dc47454174083fb92a5e2e02efdd73512a.json) | [manual](explain/8a262aa3f74d3d0a9a2bceb268c101917a84859135ce390f5023a26c546a538a.json) | [manual](explain/8e9c8211bfaa4d00747c381c1819b38866dc32f279183b0fa856b9bd0d54a2d5.json) |
| After the workload fsyncs its effect and waits for release | [receipt](explain/22e2780d1bde41a0213b1337f1c46a3d98f2e3f1ea76efb9bbf55cc7c93d368b.json) | [receipt](explain/b83228b873456860080749717100eb3599c4da73de453bb50f88e6f2ff09747d.json) | [receipt](explain/7ca002fd1a87f1b6338dafe08014a59ad97bcd297ad1020f08caf0764b89c72e.json) | [receipt](explain/049b4e9625b546c607051857b4a754b4fd07dfc728c23e2270cf02a2f2429d88.json) | [receipt](explain/4a33ec80dfece82c0d8d2ecdef761d76c9563d19b3209c55d702adee1110b0a1.json) |
| After the terminal receipt commits, before its first inspection reply | [receipt](explain/ea15a5f26b6014921bdf77b0116c4edb5b458bf1d6e545ac69315535277a94c2.json) | [receipt](explain/8c7b2393a8bfbe68e72c41d5684178ac814876c2e28fab877de44841ce9eebe7.json) | [receipt](explain/fd6d51fa83969de2eb470dde51d79bd99abefbcd3d3c3baafacd3f47e26eaf67.json) | [receipt](explain/2812d3c8933939c6cea09af575262e9cc47e98e9a6442d84655f7fa51145bfff.json) | [receipt](explain/843e7b98d09e3eb4eb566fd0bd1c0640d857ecb1c51d01c62193f3965bfc66cf.json) |
| After the worker receives the terminal reply, before harness settlement | [receipt](explain/8f405f9864da3416b953d85904ab010fb685901a7270ee3e6c3aead80d2d603e.json) | [receipt](explain/ca4615105741787e18a6c7b51b06d5b6d0a187f795d02178fba23eef0ef53566.json) | [receipt](explain/fa467369fa0107b7fd6d11ec4c1947b23405cc335b385d72cb532d01e51df609.json) | [receipt](explain/1760307c7caab8dfe8aabc0c5e62a3b5a71fc24153e4d17a8dbab4c008d67fff.json) | [receipt](explain/7b1788d040a2f7c1f5c7f5951ee725ff3834413e7ab2fa947ac92da086920795.json) |

## Results

- Automatic recovery completed in **25 of 30 trials (83.3%)**.
- The number of duplicate side effects was **0**. Each automatic trial produced exactly one line carrying its final attempt ID. A repeat scan added zero start calls.
- The manual cases were 5 with `reconciliation_required`. After the runner durably recorded start intent, absence could no longer certify that the job never started. The session recorded one reconciliation incident. The operator subsequently closed each isolated workspace using its bound Docker and journal evidence. [Example manual timeline](explain/a0e3661e7056bef3b13608d86a697f8468f428092a860e4545e98e438013af71.json)
- Recovery took **1875.005 ms at p50** and **6017.857 ms at p95**. Timing starts at observed process death and ends at durable outcome settlement on the same monotonic clock. The percentiles use nearest rank over all 30 trials.

For point 1, trials 1, 3 and 5 used C1, and trials 2 and 4 used C0. Trials 1, 2 and 5 cut after the paid tool reservation. Trials 3 and 4 cut after the reconciliation intent commit. Recovery booted the registered kernel from its persisted task, consumed one charged unit and delivered the recorded tool result to the model. At point 2 the next attempt required a published cancellation receipt certifying that its predecessor never started. At point 4 the controller observed the original process waiting after its effect, restored the runner, then released that process. Points 5 and 6 distinguish the runner's committed receipt from its delivery to the worker.

The checker joins the fixed schedule, all attempt chains, effect lines, observed deaths and explain output. For each trial it subtracts at most one matching final ID from the number of lines. Every repeated ID, foreign ID and superseded attempt line therefore counts as an extra effect. The denominator includes all six fault boundaries and all five repetitions. Incomplete and previous campaigns retain their own IDs in the raw archive.

## Deployment and reproduction

The mounted pool had 3 free slots before the campaign and 3 afterward. Its existing allocation was `{"slot-001": "fault-e1ab50cc49c7"}`. [Authorized historical slot recovery](slot-recovery.json) and [upstream runner crash matrix](runner-crash-matrix.txt).

| Input | Measured value |
| --- | --- |
| Base revision | `b990e5aaeddd6509de6e6c4c98c798eb7aef6110` |
| Source delta SHA-256 | `910cc69c39df51502b0be2012bbaa8a26cbe08d8e0b0d63d4f680f1103963e0c` |
| Source SHA-256 | `c2285739f8f2dc7c916608c757283a322037fd083361795439c9dfa9b905b74b` |
| Normal runner SHA-256 | `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527` |
| Fault runner SHA-256 | `eb9c79a8702d3cbd1a8da5a087ca35028c73456bc87e14f042589d3d301c2527` |
| Launcher SHA-256 | `3b9a5d0741349befdd5c898d5dc3fb290268ec0f4bb9e73e5ce046644c9bece4` |
| Workload image | `python@sha256:229a2c5bfa27522db7815ea81f9bed70af17ccb9de9fc7ad142b1877b5830d36` |
| PostgreSQL image ID | `sha256:3e8b3adfd27b5707128f60956f62a793c3c9326ea8cfaf0eab7adccb5d700b21` |
| Toolchain | `go version go1.26.8 linux/amd64 / v20.20.2 / 3.14.4 / 29.10.1` |

The private campaign directory `/home/postedism/Desktop/holdfast-data/eval/cross-plane-faults/36df908b-76cf-4258-a377-048781d38b42` contains the original schedule, per-trial process and runner observations, worker output and terminal archive. Its operator access files stay on the measurement host.

Run from the worktree on the provisioned host. The matrix acquires the deployment pool lock and verifies restoration of the normal runner. The real gate accepts the outer lock shown below.

```sh
mkdir -p build/codex/docker-empty
export DOCKER_CONFIG="$PWD/build/codex/docker-empty"
HOLDFAST_REAL_RUNNER=1 flock ~/Desktop/holdfast-data/runner-deploy/pool.lock make test-real
python3 -IB bench/cross-plane-faults/run_matrix.py --out docs/evidence/cross-plane-faults
python3 -IB bench/cross-plane-faults/check_matrix.py docs/evidence/cross-plane-faults
```
