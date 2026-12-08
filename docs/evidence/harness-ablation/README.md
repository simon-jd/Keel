# Harness ablation evidence

Registered measurements of the Holdfast harness. Start with the A5.4 report.

- [report.md](report.md) — A5.4 report. Start here: every registered outcome, the regression gate, and the evidence limits.
- [summary.json](summary.json) — the counts, paired tests, default-on decisions, and gate fields the report uses.
- [preregistration.md](preregistration.md) — preregistration revision 3, the rules the report applies.
- [preregistration.json](preregistration.json) — JSON record kept with the markdown preregistration and listed in the report.
- [preregistration-r1.md](preregistration-r1.md) — revision 1, kept unchanged.
- [preregistration-r2.md](preregistration-r2.md) — revision 2, kept. Written after the SaaS-Long test set existed and before any model ran on it.
- [env.json](env.json) — model, serving, host, and the measurement source recorded for the freeze.
- [frozen.sha256](frozen.sha256) — freeze manifest of the measured inputs, including the preregistration revisions.
- [frozen-code.txt](frozen-code.txt) — freeze check of the measured code. Phase 5 acceptance checks it with `frozen.sha256`.
- [agentdojo/](agentdojo/) — AgentDojo arms, repeats, the C3/C4 base choice, and the consistency check.
- [tau2/](tau2/) — τ²-bench arms C0, C1, and C1j.
- [bfcl/](bfcl/) — BFCL v4 `simple_python` arms C0, C1, and C4-compact, including the gate reports.
- [saas-long/](saas-long/) — SaaS-Long test-split arms, including the Deep Agents comparison.
- [dry-runs/](dry-runs/) — dry-run notes and batch logs from before the registered runs.
- [repairs/](repairs/) — notes on the provenance-fold repair and the evidence-cap repair.
- [followup/](followup/) — SaaS-Long follow-up, kept apart from the registered results. [followup/dev-trial/](followup/dev-trial/) is A5.7d, the first dev trial. [followup/dev-trial-2/](followup/dev-trial-2/) is A5.7d2, the dev-split rerun on the repaired harness. The follow-up stopped after the rerun; see [followup/dev-trial-2/README.md](followup/dev-trial-2/README.md).
