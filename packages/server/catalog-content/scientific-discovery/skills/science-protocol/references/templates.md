# Research dossier and existing UI mapping

Use Markdown or JSON artifacts in the existing scoped Knowledge Base/project files, with task links on the existing board. These are document sections, not separately implemented UI screens.

| Existing artifact view | Content |
| --- | --- |
| Overview | Question, PRINCIPAL, current stage, blocker, next gate |
| Literature Map | Source/study IDs, typed citation relations, evidence and contradictions |
| Hypothesis Board | Rival mechanisms, DAG, estimand, assumptions, falsifiers |
| Model Lab | Code/data/environment versions, runs, uncertainties, validity scope |
| Study Design | Protocol, SAP, preregistration draft, ethics/access |
| Reproducibility | Independent rerun evidence, failures, reviewer verdict |
| Decisions | Alternatives, evidence links, approval, review date |

## Deliverable checklist

1. Research Brief: system/population, question, outcome, horizon, budget, non-goals, success/stop.
2. Literature Search Protocol: exact queries, databases, dates, access, selection, exclusions.
3. Research Dossier: systematic/scoping/targeted classification, screening log and limits.
4. Evidence and Contradiction Map: estimates, units, intervals, design/bias, roots, contradictory results.
5. Hypothesis Register: testable predictions, rival mechanisms, status and falsifier.
6. Causal DAG and Identification Report: graph assumptions, estimand, selection, adjustment rationale and limits.
7. Mechanistic Model Alternatives: simple baseline and rival predictions, justified complexity.
8. Computational Model Specification: equations, units, domain, code/environment manifest.
9. Simulation and Uncertainty Report: actual run receipts, failures, sensitivity, calibration vs validation, sim-to-real.
10. Study Protocol and SAP: outcome, sampling, power/precision assumptions, control, multiplicity, missingness, stop.
11. Preregistration Draft: prior outcome access, planned analysis, amendments, DRAFT unless real registration.
12. Ethics/Data Checklist: responsible human authority, license/consent, access, retention and FAIR metadata.
13. Reproducibility Package: runnable inspected code, input/data location/hash, dependency lock, seed, command, tolerance, actual second-run output.
14. Red Team Findings: reviewer identity/conflicts, evidence-based objections and finite closure conditions.
15. Executive Research Report in Hungarian: significance, findings, known vs hypothesis, contradictions, causal assumptions, computational/real-study plan, scientific/ethical risk, REPLICATE findings, 14–30 day next work and measured/unknown cost.

## Research Decision Record

project_id / decision_id / version / question / alternatives / evidence_ids / run_ids / critical_objections / status / rationale / approver_ref if required / reviewed_at / review_due / next_test / expected_cost / measured_cost.

No unsupported advancement. APPROVE in review means the reviewed artifact passed within scope, not research truth or intervention permission. REJECT and negative hypotheses are valid outcomes.

## Checkpoint

Save project ID, task graph states, artifact hashes/versions, search cutoff, remaining budgets, failed runs, unresolved objections and authorization references. Resume by verifying scope, permission expiry and changed source/model/data status; do not rerun external side effects without checking outcome. Revoke a methodological memory by version and record affected decisions; never delete source history.
