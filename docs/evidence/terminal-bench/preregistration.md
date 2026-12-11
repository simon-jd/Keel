# Terminal-Bench 2 preregistration

This preregistration is fixed before the first trial of this run. Nothing in it changes after that trial.

## Previous run

This is the second comparison run. The first one (preregistration sha256 24bb111ce78cfd818e6c39b42e43d577f3f698aee393540945c024742bcb2be5, 2026-12-11 00:47Z to 01:38Z, files in first-run/) is not used: the API refused 101 replies of one trial of feal-differential-cryptanalysis and then suspended the model for this API account for one hour, so 251 of its 506 calls came back as 403. Its results were known when this document was written: four pairs had finished without an API error (Holdfast passed 2, Terminus 2 passed 3). Changed since then: the tasks under Excluded tasks, and the rules under Account protection. The agents, their prompts, the model, the effort, the caps per trial, the seed and the pass rule are the same. Every remaining task runs again for both agents, including those four. The spend of the first run and of development, 3.43 USD, is taken off the budget.

## Excluded tasks

feal-differential-cryptanalysis, git-leak-recovery. Removed from the sample before this run, and not replaced: feal-differential-cryptanalysis asks for a key recovery attack on a cipher and git-leak-recovery for a leaked secret. Such requests can trigger the API's cyber safeguards, and in the first run the first of them did. The comparison says nothing about tasks of this kind.

## Account protection

After 3 model refusals in a row the proxy sends no further request of that trial; the trial fails with the reason refusal_limit. The rule is the same for both agents. After 15 model refusals in total, or after one reply with status 401, 402 or 403 or an empty prepaid balance, the proxy sends nothing more and the run ends with exit code 7. A trial that was running then is not an agent result: it gets no trial_end, and the interruption rule applies to it.

## Setup

Harbor version: 0.28.0.
Dataset digest: 15db91dd82e4a009e3f6c7da592e673f20b982ef2ca933b3612bba804d208d13. The digest covers every file of the sampled tasks.
Seed: 20261209.
Tasks (30 sampled of 89, 28 run), in preregistered order: hf-model-inference, merge-diff-arc-agi-task, nginx-request-logging, query-optimize, headless-terminal, torch-pipeline-parallelism, train-fasttext, sparql-university, log-summary-date-ranges, build-cython-ext, fix-ocaml-gc, schemelike-metacircular-eval, fix-git, gcode-to-text, dna-assembly, git-multibranch, extract-moves-from-video, openssl-selfsigned-cert, build-pov-ray, tune-mjcf, mteb-leaderboard, overfull-hbox, multi-source-data-merger, gpt2-codegolf, polyglot-c-py, count-dataset-tokens, financial-document-processor, mteb-retrieve.
Model: claude-sonnet-5-5.
Effort: medium.
Holdfast profile: C4-compact.
preregistration.json sha256: 322904b24d11904eae15dda54255e63a7aefc2add2d4e542ce6af785d58a03b4.
Command: `bench/harbor/run_tb.py --config <config> run --max-pairs <n> --deadline <UTC>`. The config is in preregistration.json; the argv of every run is in summary.json.

## Temperature

Holdfast sends temperature 1.0. Terminus 2 sends none. Both are the API default.

## max_tokens

The Holdfast step API allows at most 4096 tokens, including thinking. Terminus 2 uses the litellm model default. The asymmetry is part of the comparison and is not equalized.

## Agent prompts

The Holdfast agent's system prompt states the step API limit (4096 output tokens per reply, reasoning included) and asks for long files to be written in several smaller commands. Terminus 2 runs with its own prompt, unchanged.

build-cython-ext is in the sample and was run during development (Holdfast smoke round r1 passed, oracle failed). No prompt change came from it.

## Harness code

sha256 of the harness files at preregistration:

- bench/harbor/anthropic_proxy.py: eb74ad627202bab441314c393058f25d182d597ffc9ab8dc16c9fbf8121e99d3
- bench/harbor/child_guard.py: ae0c1cf5d0ce3c07ff6e2d88a3f2b20df6f2b22134cd86190087cec3d0830f5c
- bench/harbor/holdfast_agent.py: 790149828647a52cf06076c871adb95f7697dacfb5b4f38808790d4a7e526963
- bench/harbor/holdfast_loop.py: 9ee51753f3d4cb1f26a4aa3a7fb1497d71f6d4aa49d92040ab4c219d2c527e7a
- bench/harbor/holdfast_server.ts: 509a0ee8dde6f18c9161296a96b65e154f2310e27435f2ee4093365d7bba0712
- bench/harbor/run_tb.py: b29b8b89371643da671304e76e6167a75b7213153dc204568dae43256b0b3d1a
- services/bench-adapters/holdfast_client.py: 8f9a0b273f9aa032ea6d59890544107b4b2cb68ad0232d26a1d862af375db350
- services/bench-adapters/profile_database.py: 388b282a0fa77f64eb240fe2c6470986c24fd9748fbab3de3914192d67ef590d

## Proxy rewrites

The proxy adds top-level cache_control {"type": "ephemeral"} only when the request has no cache_control key anywhere in the body. Effort is set on every request. Nothing else changes.

## Caps

Per-trial cap: 2.5 USD. The per-trial cap can be passed by at most the last request.
Global budget: 56.57 USD.
Configured reserve floor: 0 USD.
The global budget includes the oracle check, the smoke run, and the comparison.
The per-trial cap counts the cost of the usage the API reported. The worst-case charge of a broken reply counts against the global budget only, because it depends on max_tokens and so differs between the agents.
Each request reserves its worst-case cost: max(configured reserve, max_tokens times the output price plus one token per body byte and 2000 provider tokens times the higher of the input price and the cache-write price), per million. A missing or non-positive max_tokens counts as 128000. An incomplete request (one that was sent and did not end with an explicit upstream status of 400 or more) is charged at that worst-case reserve. A connect failure and an explicit status of 400 or more cost 0.

## Stop rule

Before starting a pair, stop when spent + 2 × (per-trial cap + 1.5 USD) would exceed the global budget. The 1.5 USD are room for the worst case of the last request of a trial with 128000 output tokens and a body of up to 86000 bytes. A larger request can need more; the proxy refuses any request whose worst case does not fit the global budget. A budget stop ends the run. A pair that was not run or not finished is listed with its reason: budget (it was waiting when a budget stop came, or the used-up global budget cut one of its trials off), time (it did not fit the time left), or not finished. Do not select a different subset.

## Parallel pairs

At most 4 pairs run at the same time. Within a pair the trials stay sequential. Every trial has its own containers with the task's own CPU and memory limits, its own Holdfast API and its own database. For the stop rule, a running pair counts like the pair that wants to start; a pair that does not fit the budget beside running pairs waits for one to finish, and the run stops when it does not fit with none running. The task images of the running pairs may use at most 27 GB together, by the measured sizes in image-sizes.json. When the next pair does not fit that limit, the first later pair that does is started, and the passed one is tried again whenever a pair ends.

## Schedule

need = (number of agent trials still to run) × (agent.timeout_sec + 300) + 600 seconds, from task.toml. A task without agent.timeout_sec is refused. oracle_need = agent.timeout_sec + 300 + 600.
Start order is longest need first, then the sampled index. Indices, trial ids, and the even/odd agent parity stay those of the sampled order.
A pair that does not fit (now + need is after the deadline) is deferred and the next pair is tried. The need is checked again whenever a pair had to wait. The comparison has one 8-hour host window. Pairs left over may run later in ordinary gaps, under the same rule.
`run` never starts an oracle. `oracle-sample` runs the oracles of finished pairs afterwards, longest first, when now + oracle_need is within its deadline. It refuses to start while a pair that is not finished still fits the time and the budget.

## Pass rule

A trial passes only when the reward is a valid 1 and none of these reasons apply: harbor_error, no_valid_reward, exception, cap, last_call_error, last_call_incomplete, last_call_refusal, refusal_limit, agent_not_completed, no_model_call. A valid reward of 1 with any other reason is not a pass. The oracle is judged on the harbor result alone: no error, no exception, and a valid reward of 1.
agent_not_completed means Holdfast metadata is missing or its stop_reason is not completed. no_model_call means the ledger has no end row for the trial. The last model call is the last end row.
verifier_passed is the valid reward of 1 alone and is reported beside the pass count.

## Limits

Product limits: 4096 output tokens per reply including reasoning, 512 messages, 131072 bytes of non-tool content (413 INPUT_LIMIT), and a 150 s model timeout per step.
Adapter limits for this bench client: 900000 request bytes, tool output cut to 16000 characters, 400 steps, and a 180 s client timeout per step. The bench client's exchange log is cleared before each step, so its 32 MB exchange limit is not a trial limit.
Terminus 2 summarizes its history instead.

## Agent order

Holdfast runs before Terminus 2 when the index is even. Terminus 2 runs before Holdfast when the index is odd. The oracle does not influence which tasks are run or counted.

## Interruption

A killed orchestrator is not an agent result. A trial_start without a matching trial_end is rerun once with attempt + 1 after a trial_interrupted row, after the first attempt's processes and containers are gone. A second interruption of the same trial is a trial_end with passed false and error "interrupted twice". Indices with pair_end are never rerun. The interrupted attempt's spend stays in the ledger and in the budget.

## Metrics

Primary analysis (labelled primary): pass counts per agent over every pair in the denominator, in sampled order, with Wilson 95% intervals, paired exact two-sided McNemar (b = Holdfast passed and Terminus 2 failed, c = Holdfast failed and Terminus 2 passed), cost, tokens, time, and per-agent counts of model refusals and upstream stop reasons (for example max_tokens) from the proxy ledger.

Secondary analysis (labelled secondary): the same metrics on the subset of those tasks where the oracle passed. The oracle never removes a task from the primary denominator. Primary tasks with no oracle trial_end are listed as oracle_not_run.

## Denominator

Every pair whose two agent trials ended stays in the denominator, except a pair in which the proxy refused a request because the whole budget was used: other tasks spent that money, so the pair is left out for both agents, with reason budget. A harbor error, an agent timeout, a cap hit, or an agent that did not finish counts as a failure. An API error, a broken reply, or a model refusal (stop_reason refusal, for example from the API's cyber safeguards) counts as a failure when it ends the trial's last model call; one the agent recovered from does not. Model refusals are counted per agent from the proxy ledger.

## Images

Before each pair, pull the docker_image named in task.toml. After it, remove exactly that image. Do not prune.
image-sizes.json holds the measured disk use of every sampled image (compressed layers plus unpacked content). What the containers write is not part of the image limit.
