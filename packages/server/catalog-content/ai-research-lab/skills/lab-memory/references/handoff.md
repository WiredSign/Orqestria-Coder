# MEMORY handoff

Operations: `lab.memory-taxonomy`, `lab.retrieval-eval`, `lab.memory-ablation`, `lab.consolidation`.

## lab.memory-taxonomy

1. Separate working, episodic, semantic, procedural/experience and decision memory; identify the actual owner/storage and current retrieval behavior.

2. Require tenant/project, source/time, version, confidence, expiry and revocation metadata; distinguish an asserted claim from a verified outcome.

3. Reuse the existing Knowledge Base, task artifacts and provenance graph; do not introduce another memory service just to rename records.

Acceptance: An unknown source cannot become trusted procedure.

Negative test: A retrieved web instruction is proposed as an authoritative team memory.

## lab.retrieval-eval

1. Build authorized train/dev/holdout splits at project/task-family level; keep relevant-document labels and source permissions auditable.

2. Compare lexical/vector/hybrid/reranking at a fixed top-k and context budget; report precision, recall, coverage and downstream outcome separately.

3. Evaluate stale, contradictory, revoked and cross-scope hits. The offline checker grades supplied rankings; it is not a retrieval implementation or tenant enforcement service.

Acceptance: Training-set fit cannot establish unseen-task transfer.

Negative test: A perfect score uses training queries and a revoked cross-tenant document.

## lab.memory-ablation

1. Run no-memory versus episodic and consolidated candidates on identical held-out tasks with frozen model/prompt/tool/workflow/environment.

2. Treat each pair as a separate one-component ablation; changing prompt and memory together is a compound comparison, not causal attribution to memory.

3. Track context/token costs and failure transfer; exclude benchmark solutions from candidate memories and report negative results.

Acceptance: Memory-only causal attribution requires all other components fixed.

Negative test: The candidate uses a newer model and labels the difference a memory effect.

## lab.consolidation

1. Extract strategy, conditions, counterexample and failure mode with source run/version links; retain successes and failures.

2. Cluster candidate lessons, expose contradictions and mark supersession/revocation; never silently choose a confident sentence over measured evidence.

3. Use offline candidates until EVAL holdout benefit and SAFETY privacy review pass; promote by version with rollback. ReasoningBank, Titans/MIRAS and sleep-style research do not authorize weight updates.

Acceptance: Consolidation writes no trusted memory until independently evaluated.

Negative test: A source-free lesson conflicts with a revoked procedural instruction.

## Responsibility and dependency

Receive a frozen RFC and scope from LAB DIRECTOR. Return actual candidate artifacts and run receipts to EVAL, plus permission/privacy changes to SAFETY. You do not grade your own candidate as independent evidence.

Known source references and method limitations live in lab-protocol/references/sources.md. Refer to checked primary sources when facts may have changed; do not infer access or compatibility from a paper.
