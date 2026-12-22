# Offline checks

Python 3.10+ and the standard library only. Review imported script content and use the receiver's existing trust policy before execution. These helpers analyze evidence; they do not call providers, run arbitrary commands, open databases, modify memory or authorize external effects.

From this skill directory:

```sh
python3 -B -m unittest discover -s scripts -p test_checks.py
python3 -B scripts/run_pilots.py --out /absolute/authorized/output/directory
python3 -B scripts/checks.py paired /absolute/path/to/experiment-input.json
```

Other CLI modes: trace (`events`, `context`), leakage (`development`, `holdout`), retrieval (`documents`, `queries`, `rankings`, `tenant_id`, `project_id`), consolidation (`lessons`, `tenant_id`, `project_id`), pareto (`policies`, `min_quality`) and release (release dossier directly). The paired input contains `plan` and `runs`; see records.md and the synthetic test fixtures. Output is machine-readable JSON with codes; explain it in the project's language.

`observe_artifact(root, relative_path, expected_hash)` reads at most 8 MiB of a regular file under the nominated root. It rejects path escape and symlinks, computes the actual SHA-256 and returns an environment observation. It neither executes tests nor proves semantic correctness from bytes alone.

`RunBudget` bounds local helper loops before the next fixture operation by run/token/cost/depth and monotonic time. Real provider/tool execution remains subject to the existing Orqestria runtime and task authorization. Retrospective trace flags do not prevent a live effect. Missing budgets prohibit execution, and missing usage cannot prove compliance.

`grade_trace` checks event order, explicit nonempty scope, supplied authority receipts, run/finish status consistency, handoff/acknowledgement, checkpoint consistency, cancellation, review disagreement, uncertain provider recovery and shadow writes. It does not detect arbitrary prompt injection from text or authenticate a forged receipt. Adversarial fixtures test specific downstream invariant violations. The paired helper never treats missing end-state observations or missing traces as measured baseline failures: affected success estimates and the effect/interval stay null with HOLD.

`leakage_audit` detects exact known task/solution hash overlaps; it cannot rule out paraphrase, hidden prompt leakage or pretraining contamination. `retrieval_report` scores supplied rankings, checks scope/staleness and declares whether queries are held out; it does not implement retrieval or guarantee production isolation. `consolidation_audit` reports conflicting candidate lessons without persisting them.

`pareto_report` filters point estimates by quality floor, known finite metrics and zero safety failures; use paired uncertainty and comparable pricing provenance before a real recommendation. `release_gate` checks dossier completeness and returns READY_FOR_OWNER_REVIEW or HOLD. Even a complete dossier never grants deployment permission or validates an unauthenticated human signature.

No automatic deletion of research output is supplied. The pilots use a temporary directory containing only owned plain-file artifact fixtures and restore their fixture state; no database or data volume is created or deleted by the Python helpers.
