---
name: studio-protocol
description: Use when coordinating the Startup Venture Studio team, tracking venture evidence and experiments, enforcing project ownership boundaries or preparing business gate and development-handoff records.
---

# Startup Venture Studio operating contract

Six roles collaborate in one project: VENTURE is the sole accountable business owner; DISCOVERY, PRODUCT, MODEL, LAUNCH and FINANCE own their specialist outputs. A technical lead owns technical delivery on work items without replacing VENTURE. The human owns external commitments and launch approval.

## Activation and existing infrastructure

Install the team and review imported skills using the existing catalog UI. Select VENTURE in the project's existing Project Lead control with approval autonomy and the bounded mandate. Confirm the returned project/owner revision. Do not claim that importing this pack selected a project lead. All tasks, sources, costs, hypotheses and experiments use this project ID; never create one project per agent.

The imported research workflow uses existing read-only investigation and decision phases, bounded review and explicit approval gates; it overrides no default workflow. Use existing Roadmap/task dependencies for independent parallel specialist work. Technical build work begins only as separately approved handoff tasks. Reuse Knowledge Base, Decision Ledger, expert review, memory, Model Router and authorization tools actually available. Missing tools or permissions are visible gaps, not successful writes.

No seventh permanent reviewer is included. Obtain an independent review through the existing reviewer mechanism; if unavailable, G7 stays incomplete. Never label two role passes by the same author as independent external review.

## Intake, state and evidence

Read [references/records.json](references/records.json) when creating records and [references/state-and-gates.md](references/state-and-gates.md) when changing stage or deciding. Read [references/templates.md](references/templates.md) for reports, handoff, experiments and the logical dashboard map. The nineteen operation contracts are in the six role skills; their index is [references/operations.json](references/operations.json).

Input modes are IDEA_TO_VENTURE, OPPORTUNITY_TO_VENTURE and COMPANY_TO_NEW_BUSINESS. Inherited Opportunity Intelligence records retain original source quality and uncertainty; they are not automatically customer-validated. Record customer, problem, why now, market, evidence, resources, budget, success and approval boundaries. Unknown remains a question.

Evidence kinds are HYPOTHESIS, EXTERNAL_SIGNAL, INTERVIEW, OBSERVED_BEHAVIOR and PAYMENT. These describe evidence type, not an automatic confidence ladder. An interview may contradict a claim; one payment does not prove a scalable market. Record status separately: UNTESTED, IN_RESEARCH, PARTIALLY_SUPPORTED, SUPPORTED, CONTRADICTED or INVALIDATED. Copies of one original source are one origin.

Every business claim needs an evidence ID or ASSUMPTION label. Record publication/observation/retrieval dates, access, method, sample, independence, counterevidence and owner. Synthetic examples never establish live customer validation. Preserve tenant/project isolation and minimize personal data.

## Experiment and approval discipline

Prepare hypothesis-linked tests with owner, segment, sample plan, preregistered success/failure/inconclusive criteria, stopping rule, budget/duration, permissions and metrics. Keep actual_results empty until an observed execution is documented. Preserve original criteria; amendments become dated versions and post-hoc findings remain exploratory. A small sample does not establish general demand.

Separate preparation, approved, running, completed, stopped and inconclusive states. An approved experiment plan does not authorize any unspecified contact, campaign, spend, payment collection, contract or production deploy. Obtain the relevant human approval against the concrete action, budget and scope. Tool grants are empty; skill installation grants nothing.

## Bounded learning and records

Use a brief-defined finite research/review budget, propose two review rounds if missing, and escalate or pause at the limit rather than treating timeout as approval. Checkpoint artifact/source versions, remaining budget, pending dependencies, next test and unresolved dissent. Resume by checking stale evidence and changed constraints. Versioned method improvements need provenance, critique, measured improvement, permission and a reversal path. Cross-project lessons require authorized redaction; never silently share tenant data.

Score weights are 15 problem, 15 payment, 10 reach, 10 differentiation, 10 MVP, 10 GTM, 15 unit economics, 10 growth and 5 risk. Missing items are NOT_ASSESSED, not zero/full points. Show assessed subtotal, assessed maximum, coverage, evidence types and critical open risks; do not normalize a partial score into a misleading total.

## Optional offline checks

After normal runtime skill/script review, run scripts/checks.py with a JSON request on stdin and action check, score or finance. It reads only stdin and writes JSON; no network, persistence or external actions. These checks validate supplied records and arithmetic, not their truth or the caller's real permissions. Existing runtime authorization is authoritative. Never bypass missing tool access by editing a database.

For an empty synthetic intake record use [references/sample-project.json](references/sample-project.json); replace the owner ID after explicit project activation. It does not create a runtime project.

The finance action accepts one three-letter uppercase currency and monthly units: price/variable = EUR/customer/month, fixed/net_burn = EUR/month, cac = EUR/customer, cash = EUR (replace EUR consistently). It rejects mixed currencies and periods; convert explicitly with sourced rates before calculating.

The pack does not install a new state engine, hard billing cap, scheduler or dedicated dashboard. Render its artifacts with the existing project/team/knowledge/board interfaces. A recorded proposal is not an executed campaign or a live pilot.
