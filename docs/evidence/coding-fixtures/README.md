# Coding fixtures: Forge's 30 tasks on the Holdfast runner

This directory records how Forge's evaluation set runs on the Holdfast runner and
the evidence that it works: the three verification checks on two development tasks
(`three-checks.json`) and the requalification of all 30 tasks with their reference
patches (`requalification.json`). Both files are written by
`make coding-fixtures-evidence`, which runs `workloads/coding/test/forge.real.test.ts`
against the deployed rootless runner and its mounted workspace pool.

## Hidden tests: rewritten on 2026-12-02

Forge's original hidden target tests were lost on 2026-11-27. On 2026-12-02 they
were rewritten under the same rules and verified again:

- each task's target tests are stdlib `unittest` tests of the behaviour its
  instruction states, not of one implementation;
- on the original snapshot the public tests pass and at least one target test fails;
- the reference patch changes only the task's allowed paths and passes both the public
  and the target tests;
- Forge's own qualification ran 30/30 in Docker with the image below, and every rewritten
  spec matches the `private_spec_sha256` in Forge's updated manifest.

Forge's previously recorded 30/30 qualification (image `sha256:88ea842e...`) belongs to
the lost tests. Scores graded with the lost tests, including earlier pilot runs, are not
comparable with scores graded with the rewritten tests. The rewrite is described in
`docs/private-evals-rewrite.md` on Forge's local branch `holdfast/private-evals-20261129`
(commit `25eba11952d9a1c01a776a1b1eefc8f82a788230`; manifest sha256
`037b14d2c5ee613d08d1b8bfef508f11eaf7639a5986101903f2141bfed75b6a`).

## What is configured

`runner/configs/forge-fixtures.json` pins Forge's manifest by sha256 and lists the 30
tasks (10 dev, 20 held-out, the split Forge's manifest defines). Each task gets a runner
source `forge-<task>` and a profile `forge-<task>`:

- source: the task's public fixture, copied from Forge and checked file by file against
  the manifest;
- image: `hfdev-forge-runner@sha256:2a036d1a8d054153e1e1283dd16052d1da4eb0a14b3252c0f234230062139a5c`;
- sandbox limits: user `1000:1000`, 256 MiB memory and workspace quota, 1 CPU, 64 PIDs,
  no network, read-only root (the runner's Docker backend adds the rest);
- `trusted_tests_dir`: the task's trusted test directory, mounted read-only at
  `/holdfast-tests` only for the system `verify` operation;
- `target_command` (`verify {target: true}`): `python -I -B /holdfast-tests/grade.py target`,
  the trusted target tests plus the public tests;
- `verify_command` (`verify {target: false}`): the same grader in `public` mode.

`runner/scripts/deploy-config.py` adds these entries to the deployment configuration and
refuses to write it unless `runner/scripts/forge/forge_fixtures.py check` passes. The
coding workload already submits a finished workspace through `verify` (`finish`); the host
chooses the target command with `verifyTarget`.

### Image

The image was rebuilt in Holdfast's rootless Docker daemon from Forge's
`docker/runner.Dockerfile` (sha256 `a280206cf9e36c1ac639312d3bdaf9abe3c3feae15dc058b84da4a88c25bf1d6`).
Its `FROM python:3.13-slim` resolved to
`python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7`
at build time; the image contains Python 3.13.18 and pytest 8.4.2 and runs as
`1000:1000`. The runner refuses any profile image that is not pinned by `@sha256`.
Forge's original image existed only in Forge's own Docker data, which is not started.

## What stays private

Target tests, reference patches and everything derived from the 20 held-out tasks stay
out of this repository, in an owner-only directory (`~/Desktop/holdfast-data/forge-private/`):
the trusted test directories, the reference fixes used for requalification, the baseline
test identities and a private record for each attempt (`results/forge-real-*.json`).
Each attempt starts with all 10 development and 20 held-out tasks marked `not_run`.
During requalification the record identifies the active task, workspace and stage.
As operations return, it records their ids, receipt references and verdicts, including
the complete log digest, byte count and suite identities when available. If a later
stage fails, the record keeps the earlier receipts and the failing stage and error code.
The coverage summary retains both split denominators, including tasks never reached.

The public summaries are replaced only after all 30 configured tasks have a result
and both development tasks have their three checks and long-output cases. A partial
attempt leaves the previous summaries in place. The public rows contain the task ids
and splits from Forge's public manifest, verdicts and verify receipt digests.
Only the development rows include test counts and operation ids.

## Verdicts

The grader (`runner/scripts/forge/grade.py`) follows Forge's verifier. It prints exactly
one `HOLDFAST_TEST_COMPLETION=` line. The evaluator (`workloads/coding/verification.ts`)
checks the operation and that line and recomputes the verdict from the recorded suites
and the operator's baseline:

- **verified**: every collected test ran and passed (no failures, errors, skips,
  expected failures or unexpected successes), the test identities equal the baseline,
  and nothing outside the task's allowed paths changed;
- **failed**: the same complete run, with a failing or erroring test;
- **unverified**: anything that prevents that judgement, for example a changed set of
  test identities (a deleted test), a skip, a change to a test file, a missing or
  duplicated completion line, a truncated or unreadable log or an operation without a
  terminal result.

The runner publishes every process log under a strict policy: the receipt's `output` is
only a preview (the first 64 KiB), and the complete log is a separate `operation_log`
artifact named in the receipt. The completion line is printed last, so the evaluator reads
the complete artifact, checks its sha256, size and record framing against the receipt's
log summary, and never judges from the preview. A test run that prints more than the
preview is verified or failed on its merits (`forge.real.test.ts` covers one on each
development task).

The baseline test identities are collected once per materialization in the pinned image,
on the reference fix, and cross-checked against the original snapshot. Candidate code runs
in the grader's interpreter: the checks catch mistakes and accidental contamination, not
code written to attack the grader process.

## Restarting the shared runner

A normal `runner/scripts/runner.sh start` regenerates the deployment configuration with
this checkout's `deploy-config.py`, which refuses to write it unless the materialized
fixtures match this checkout's grader and `runner/configs/forge-fixtures.json`. After a
change to either file, stop the configured runner before replacing its trusted directories.
For a first deployment, materialize and check the fixtures, then use the normal start
command to create the first configuration. Both paths hold the pool lock through startup. Starting the shared runner normally from a
checkout without these entries removes the 30 Forge profiles, and `make test-real` then
fails in `forge.real.test.ts`.

## Reproduce

```bash
# Run from the checkout root with Forge, the pinned image and the mounted pool ready.
flock ~/Desktop/holdfast-data/runner-deploy/pool.lock bash -eu -c '
  if [ -f ~/Desktop/holdfast-data/runner-deploy/var/local/runner.json ]; then
    runner/scripts/runner.sh stop
  fi
  /usr/bin/python3 -IB runner/scripts/forge/forge_fixtures.py materialize
  /usr/bin/python3 -IB runner/scripts/forge/forge_fixtures.py check
  runner/scripts/runner.sh start
'
HOLDFAST_REAL_RUNNER=1 flock ~/Desktop/holdfast-data/runner-deploy/pool.lock make test-real
flock ~/Desktop/holdfast-data/runner-deploy/pool.lock make coding-fixtures-evidence
```
