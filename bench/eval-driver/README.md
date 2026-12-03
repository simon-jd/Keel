# Batch driver

`run-until-done.sh` reruns `make matrix-run` or `make bfcl-run` until the manifest has no remaining jobs.

```bash
bench/eval-driver/run-until-done.sh matrix-run MANIFEST RESULTS [--artifacts DIR] [--max-batches N] [-- PROFILE=C1 ...]
```

- Each batch is one foreground `make` call: one GPU job under `scripts/gpu_run.py`, stopped by `local_batch.py` after 3,500 s. The driver reads `batch_finished.remaining`. A batch stopped at its time limit prints no such event, and the next batch resumes the same results file.
- `ARTIFACTS` is always explicit. It starts at `--artifacts` (default: `artifacts` next to `RESULTS`). When a job ends `incomplete` with `ARTIFACT_CAPACITY` (the 64 MB store is full), the next batch gets `<first store>-2`, `-3`, and so on. The store in use is kept in `<RESULTS>.stores.json`, so a later invocation continues with it.
- Exit codes: 0 when nothing remains; 3 when an artifact limit is not fixed by a fresh store, or for any other artifact error; 4 when two batches in a row finish no job and rotate no store; 5 when `--max-batches` is reached; 2 for a usage error.
- Each batch's output is kept as `driver-logs/batch-<UTC>-<n>.txt` next to `RESULTS`.

`bench/frozen-code.sh` prints the index entries (`git ls-files -s`) of the code the harness-ablation measurements run. `bench/check-summary.py SUMMARY PREREGISTRATION [--root REPO]` checks a measurement summary's evaluation, profile sha256 and denominator against the preregistration.
