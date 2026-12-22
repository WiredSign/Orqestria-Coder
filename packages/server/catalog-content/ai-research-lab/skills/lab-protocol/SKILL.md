---
name: lab-protocol
description: "Use when coordinating the AI Research & Engineering Lab, recording experiment provenance, selecting a Lab operation or reviewing a research decision across its six agents."
---

# AI Research & Engineering Lab protocol

One project, one LAB DIRECTOR. Installation imports content; select the project owner and workflow in the existing UI before research. Specialist leads own outputs, not separate projects. Keep EVAL measurements and SAFETY blockers independent of director preference.

Use the existing Board for Research Backlog/Experiment Board, Knowledge Base for RFCs, datasets and lessons, run details for traces, Decision Ledger for choices and Publish for authorized release. No new scheduler, storage engine, tenant boundary or model permission is provided here.

## Select only the relevant operation

There are 26 operation contracts in [references/contracts.json](references/contracts.json). Read only the entries for the active task. The seven skill modules group these contracts for economical context use; operation IDs remain stable. Each contract declares input/output schema, tool scope, limits, acceptance scenarios and rollback. This JSON describes task artifact contracts, not a new tool API.

- LAB DIRECTOR: problem-framing, research-rfc, experiment-prereg, decision-gate, release-report.
- RUNTIME: runtime-state, fault-injection, handoff-test, long-horizon.
- MEMORY: memory-taxonomy, retrieval-eval, memory-ablation, consolidation.
- EVAL: eval-dataset, trace-grader, outcome-grader, paired-ab, contamination, macro-eval.
- ROUTING: complexity-router, cost-pareto, fallback-router.
- SAFETY: security-threat, prompt-injection, permission-audit, rollback-drill.

## Execution and evidence

1. Inspect current repository/tests/runtime/model availability and permissions. Reuse existing capability; record a gap before implementing.
2. Freeze the Research RFC and experiment using [references/templates.md](references/templates.md) and [references/records.md](references/records.md). Actual model versions must be resolved, not floating aliases.
3. Bound time, tokens, money, parallelism, depth and review rounds before a run. Missing execution budgets allow planning only. Use a provider billing source; unavailable usage remains unknown.
4. Create dependency-linked sandbox tasks for candidate changes. The supplied investigation/diagnosis/decision workflow is read-only: it prepares and reviews such tasks; it does not secretly execute them.
5. EVAL inspects real end state, blind holdout outcomes and all failed trials. SAFETY inspects current-candidate risk evidence. Two review rounds by default, then director escalation. Critical security remains blocked.
6. Write the decision in the existing ledger. A release dossier recommends review; only current host permissions and the existing technical owner/human approval path can authorize an effect.

Read [references/helpers.md](references/helpers.md) before using offline code; [references/pilots.md](references/pilots.md) distinguishes three synthetic pilots from future real-model experiments; [references/sources.md](references/sources.md) records source scope.

Shared knowledge promotion requires reviewed provenance, a measured held-out benefit, privacy permission and reversible versioning. Retain negative lessons and contradictions. Never train on hidden solutions or transfer private tenant data. Existing generic micro-benchmark cleanup advice cannot authorize database deletion.

## Operating modes

QUICK_DIAGNOSIS scopes one failure; ARCHITECTURE_RESEARCH compares runtime alternatives; MEMORY_LAB compares memory variants; EVAL_LAB audits the dataset/grader; ROUTING_OPTIMIZATION compares permitted policies; SECURITY_RESEARCH runs authorized fixtures; LONG_HORIZON_STUDY tests resume; CONTINUOUS_RESEARCH is a bounded sequence of reviewed experiments; RELEASE_VALIDATION checks a concrete dossier. Continuous mode does not install an autonomous schedule or remove approval gates.

A proposed innovation (adaptive topology/review, typed handoff, trace-derived hypotheses, provenance graph, consolidation, counterfactual routing, dynamic DAG, A2A/MCP interoperability, verified compaction or negative-memory capture) needs a failure, baseline, falsifier, cost/risk limit and rollback before implementation. No mechanism is mandatory merely because it appears in the research backlog.
