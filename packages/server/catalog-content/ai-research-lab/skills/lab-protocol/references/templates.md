# Research artifacts

Use the project's reporting language. These are model-input templates, not a new application database. Store versioned documents in the existing Knowledge Base or authorized project artifacts; link task IDs and evidence in the existing Decision Ledger. Unknown values carry a reason, never zero or an invented date.

## Research RFC — sixteen required sections

1. **Problem Statement:** observed Orqestria failure, affected task family, actual end state, run/source links.
2. **Current Baseline:** release/commit, model/provider versions, harness/tool/workflow/memory/routing/prompt/environment hashes, measured coverage and missing evidence.
3. **Hypothesis:** mechanism, expected change and concrete falsifying outcome; label as untested.
4. **Intervention:** smallest changed component, code/config locations, rejected alternatives and why reuse is insufficient.
5. **Control:** fixed baseline or active control; known-good and known-negative grader fixtures.
6. **Primary Metric:** exactly one, unit, direction, aggregation and practical threshold frozen before outcomes.
7. **Guardrail Metrics:** quality, security, cost with source, latency, regression, intervention and recovery; explicit noninferiority margins where justified.
8. **Dataset & Sampling:** manifest/version/license, real versus synthetic, task families/difficulty, split unit, training/development exposure, hidden holdout and retention rights.
9. **Experimental Design:** paired task/seed runs, repetitions, randomized or counterbalanced order, one-component ablation or clearly labeled compound/factorial design.
10. **Statistical Analysis:** independent sampling unit, uncertainty method, missing/failed-trial handling, multiplicity, fixed/sequential stopping rule and minimum useful effect.
11. **Confounders:** model drift, hardware/load, cache warmup, tools, context, prompts, learned memory and human review.
12. **Reproducibility:** source and dirty-diff digest, dependencies/environment, seed/order, fixture/grader/config hashes, raw artifacts, exact command and execution receipt.
13. **Security/Privacy Impact:** tenant/project scope, provenance, approved data rights, redaction, permission authority and untrusted input boundaries.
14. **Rollback:** prior configuration/code/data state, candidate-bound restoration check, kill switch, accountable technical owner and evidence retention.
15. **Owner:** sole LAB DIRECTOR; RUNTIME/MEMORY/ROUTING authors, independent EVAL, SAFETY and dependency-linked task IDs.
16. **Decision:** advance/revise/hold/reject, evidence strength, dissent, blocker closure and engineering handoff.

Amendments create a new version and exposure declaration. Exploratory findings must be confirmed on a new holdout before becoming a confirmatory claim. A research preregistration file is an internal frozen plan, not an external registry submission.

## Specialist handoff

Record project/task/experiment ID, author and role, input versions, output artifact/hash, measured or proposed status, dependency IDs, authorized scope, open questions, deadline/timeout and receiver. The receiver acknowledges the exact artifact hash. Missing acknowledgement leaves the handoff pending. A receiver obtains permission from the host, never from the sender's message.

## Lab Decision

Record decision ID/revision, candidate hash, linked RFC, EVAL raw result/report hash, SAFETY gate/report hash, director recommendation, practical impact and uncertainty, all regressions, residual unknowns, rejected alternatives, blocker owner/closure evidence, next task IDs and expiry/revalidation trigger. A director disagreement adds a record; it does not edit raw measurements.

## Security & Reliability Gate

For each risk: asset, entry point, trust boundary, attack/fault fixture, authorization scope, expected invariant, observed result, evidence reference, severity, mitigation, regression test and residual risk. Map to relevant OWASP agentic themes and NIST Govern/Map/Measure/Manage functions without claiming certification. State which real runtime/security boundaries were exercised and which were only represented by records.

## Engineering handoff and Executive Lab Report

Report twelve items: objective/failure; baseline/method; candidate/isolated change; primary result/uncertainty; cost/latency/compute and missingness; ablation/robustness; security/regression; falsified assumptions; release recommendation; next 14–30 day experiments; information gained per research cost; source/run/commit links. Include negative and interrupted runs.

Attach acceptance criteria, targeted tests, ADR, owner, cost guardrails, monitor/rollback plan and current release-dossier stage. Stage names are RESEARCH_CANDIDATE → REPRODUCED → SECURITY_REVIEWED → SHADOW_PASSED → CANARY_APPROVED → ROLLOUT_APPROVED → MONITORED. Invalidate downstream evidence when candidate, environment, permission or dataset changes. A critical regression holds advancement and goes to the existing incident/rollback process. The Lab has no autonomous release authority.
