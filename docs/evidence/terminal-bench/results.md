# Terminal-Bench 2: no valid comparison

The comparison of Holdfast with Terminus 2 was started twice and was not completed. Neither run gives a result, so this repository claims no Terminal-Bench pass rate for Holdfast and no ranking against Terminus 2. The work was closed on 2026-12-11 without a third run.

## What happened

| | First run | Second run |
|---|---|---|
| Time (UTC, 2026-12-11) | 00:47 to 01:38 | 03:56 to 04:03 |
| Tasks registered | 30 | 28 |
| Preregistration | [first-run/preregistration.md](first-run/preregistration.md) | [preregistration.md](preregistration.md) |
| Summary written by the harness | [first-run/summary.json](first-run/summary.json) | [second-run/summary.json](second-run/summary.json) |
| Why it is not valid | 251 of 506 model calls came back as 403 | The API refused all 15 Terminus 2 calls |

First run: the API refused 101 replies of the Terminus 2 trial of feal-differential-cryptanalysis, then answered 403 to every call for the rest of the run. Most trials after 01:08 UTC never reached the model. They count as failures in the summary, so its pass counts measure the outage and not the agents.

Second run: feal-differential-cryptanalysis and git-leak-recovery were removed before registration, and the proxy got a limit on refusals. Terminus 2 was refused from its first call on all five tasks it started (stop_reason refusal, no output tokens). None of them is a security task. None of Holdfast's 46 calls was refused. The run stopped itself at 15 refusals, as registered. For the three tasks checked, the first prompt of Terminus 2 was the same as in the first run, where the API had answered it, apart from the container id. The reason for the refusals is not known.

## What was observed

These outcomes are listed for completeness. They are not a sample: which tasks appear here was decided by the start order and by the moment the API stopped answering.

First run, the four pairs in which neither agent got an API error or a refusal:

| Task | Holdfast | Terminus 2 |
|---|---|---|
| build-pov-ray | pass | pass |
| fix-ocaml-gc | pass | pass |
| schemelike-metacircular-eval | fail | pass |
| mteb-leaderboard | fail | fail |

Second run, the six Holdfast trials that ended: build-pov-ray and dna-assembly passed; train-fasttext, schemelike-metacircular-eval, mteb-leaderboard and extract-moves-from-video failed. Terminus 2 has no usable trial in that run. The failures recorded for it in second-run/summary.json are refusals by the API.

## Spend

3.82 USD of the 60 USD budget: 3.43 USD for development and the first run, 0.39 USD for the second run.

## Remaining risks

- The harness has run complete pairs, but never a whole valid comparison. The budget stop and the deadline rule never came into effect in a real run; they were exercised in tests only.
- Holdfast defect in both runs, fixed afterwards: when the output of a tool contained a NUL byte or an unpaired surrogate, storing the step in Postgres failed and the step API returned MODEL_FAILED, which ended the trial. It was reproduced offline with a stub model server. The train-fasttext trials of both runs ended with the same error; that they have the same cause was not checked.
- Holdfast replies are limited to 4096 output tokens by the step API and those of Terminus 2 are not. A later comparison has to state this again.

A later comparison needs a new preregistration and a new output directory. Pairs of these two runs must not be merged into it.
