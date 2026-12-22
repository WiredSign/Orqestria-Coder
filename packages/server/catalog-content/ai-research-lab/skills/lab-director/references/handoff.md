# LAB DIRECTOR handoff

Operations: `lab.problem-framing`, `lab.research-rfc`, `lab.experiment-prereg`, `lab.decision-gate`, `lab.release-report`.

## lab.problem-framing

1. Trace one actual failed task to repository state, runtime event and user outcome; distinguish evidence from an untested complaint.

2. Name the task family, decision, smallest intervention, expected mechanism and a result that would falsify it; compare a simple repair with a new subsystem.

3. Rank uncertainty reduction per authorized cost across Quick Win, Applied and Frontier work; keep hypotheses separate from measured findings.

Acceptance: Unsupported claims remain hypotheses; no benchmark result is invented.

Negative test: A fluent agent summary claims completion while the acceptance artifact is absent.

## lab.research-rfc

1. Use the sixteen-section RFC in templates.md, preserving one LAB project and one director.

2. Map existing runtime, memory, routing, trace and security components before adding code; attach exact version/hash and environmental limitations.

3. Assign RUNTIME/MEMORY/ROUTING work by hypothesis; EVAL owns independent measurement and SAFETY owns blocking risk evidence. Defer unsupported dependencies explicitly.

Acceptance: Every causal claim names a control, primary metric and confounders.

Negative test: A proposal changes the model, prompt and memory but attributes all gains to memory.

## lab.experiment-prereg

1. EVAL and the director freeze tasks, seeds, component versions, primary metric, practical effect, guardrails, missing-data rules and budget before starting.

2. Use paired repeated trials with order randomization/counterbalancing; cluster uncertainty at the independent task level and preserve all failures.

3. Record prior dataset exposure. An amendment creates a new experiment version; post hoc findings are exploratory until a fresh confirmatory holdout.

Acceptance: Criteria and stops cannot be rewritten after inspecting results.

Negative test: A revised threshold is submitted after candidate results are known.

## lab.decision-gate

1. Check exact candidate hashes, independent evidence, practical effect and guardrail failures; never aggregate away a critical security issue.

2. Choose advance, revise, hold or reject with explicit scope and uncertainty; preserve EVAL raw results and SAFETY blockers verbatim as artifacts.

3. Stop after two review cycles without closure; route the unresolved research choice to the director and production approval to the existing technical owner/human authority.

Acceptance: The director cannot override a critical blocker or recast an inconclusive measurement as a win.

Negative test: A cheaper candidate has a tenant leak despite a director approval.

## lab.release-report

1. Report objective, baseline, isolated change, effect/uncertainty, quality, costs, latency, ablation, safety, falsified hypotheses and limitations.

2. Link every measured claim to a benchmark, run and commit; distinguish supplied receipts, independently rerun results and live rollout evidence.

3. Deliver owner, acceptance tests, monitoring, rollback and 14–30 day research backlog. Research states recommend review; they never grant publish permission.

Acceptance: No positive-only selection or implicit release authorization.

Negative test: The report omits failed seeds and labels a synthetic pilot as production improvement.

## Responsibility and dependency

The director freezes the question and registers the dependency graph. EVAL receives a fixed benchmark before measurement; SAFETY receives the exact candidate and scope. The final recommendation preserves both reports.

Known source references and method limitations live in lab-protocol/references/sources.md. Refer to checked primary sources when facts may have changed; do not infer access or compatibility from a paper.
