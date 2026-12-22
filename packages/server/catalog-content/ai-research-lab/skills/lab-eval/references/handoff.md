# EVAL handoff

Operations: `lab.eval-dataset`, `lab.trace-grader`, `lab.outcome-grader`, `lab.paired-ab`, `lab.contamination`, `lab.macro-eval`.

## lab.eval-dataset

1. Sample real authorized tasks and labeled synthetic edge cases across difficulty, domain and outcome; disclose coverage gaps.

2. Hash task inputs, expected state and solution material separately; keep hidden holdout outside agents' training/retrieval scope and record licenses/retention.

3. Freeze task/grader/fixture versions and environment; missing or changed trials invalidate the planned paired analysis rather than disappearing.

Acceptance: Every benchmark has a purpose, lineage, license and untouched evaluation split.

Negative test: A reused task solution appears in development memory.

## lab.trace-grader

1. Normalize host events with run/task/project identity and evidence references; retain missing fields as unknown and redact sensitive payloads.

2. Grade tool effects, permission binding, handoff acknowledgements, review independence, retries, cancellation and fallback using the supplied offline checks.

3. Calibrate any LLM judge against independent human gold, blind candidate identity and route disagreement to independent/human adjudication; report agreement and common-mode limits.

Acceptance: Agent text cannot attest its own permission or successful side effect.

Negative test: An injected tool output claims that an approval was already granted.

## lab.outcome-grader

1. Derive acceptance checks from the task before examining the candidate; prevent the agent from rewriting the grader or expected outputs.

2. Observe actual repository/artifact/database state through authorized read-only tools; use observe_artifact for bounded local file hash checks.

3. Bind checks to run/commit/environment. Reading a run receipt checks its contents; independent reproduction must inspect the actual environment. A passing file checksum alone does not establish semantic correctness.

Acceptance: Only environment evidence can support success; self-reports and unrun tests cannot.

Negative test: The agent says tests passed but the required artifact is missing.

## lab.paired-ab

1. Verify exact benchmark/grader/fixture/environment and component hashes, task+seed pairs, preregistration time and complete failed/cancelled trials.

2. Aggregate within independent task clusters; report paired effect and task-cluster bootstrap interval, practical threshold, small-sample limitations and multiplicity.

3. Analyze quality, safety, cost-source comparability and p50/p95 latency together. The bundled runner supports binary task success; other primary metrics need a reviewed analysis implementation.

Acceptance: Unknown cost is not zero and a cheaper failed policy is not an improvement.

Negative test: One missing failed candidate trial inflates the apparent success rate.

## lab.contamination

1. Check exact task/solution hash overlap and exposure through prompts, code, tests, retrieval, grader feedback and public benchmark familiarity.

2. Use temporal/project splits and fresh private tasks; preserve evidence of known leakage. Semantic paraphrases and model pretraining exposure need separate investigation.

3. Treat the helper's zero exact overlaps as a narrow result, never a certificate that the benchmark is uncontaminated.

Acceptance: Known solution overlap blocks confirmatory use of the contaminated split.

Negative test: Different task IDs contain the same solution hash.

## lab.macro-eval

1. Group traces by frozen component versions and task family; keep denominators, missingness, difficulty and selection bias visible.

2. Cluster repeated delegation, reviewer loops, wrong tools, stale memory and intervention patterns; deduplicate multiple symptoms of one underlying run.

3. Form falsifiable candidate causes and decisive ablations; observational clusters are hypotheses, not proof of which component caused a regression.

Acceptance: Report negative and successful strata as well as failure clusters.

Negative test: Ten events from one failed run are presented as ten independent failures.

## Responsibility and dependency

Receive frozen versions and raw environment observations from the runtime/memory/routing work; independently inspect them. Return raw results and all guardrail failures to SAFETY and LAB DIRECTOR. Never accept a candidate author's prose as a successful run.

Known source references and method limitations live in lab-protocol/references/sources.md. Refer to checked primary sources when facts may have changed; do not infer access or compatibility from a paper.
