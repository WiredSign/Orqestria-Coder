# ROUTING handoff

Operations: `lab.complexity-router`, `lab.cost-pareto`, `lab.fallback-router`.

## lab.complexity-router

1. Profile complexity, risk, context, multimodality and tool needs; inventory only installed/authorized providers and record resolved model versions.

2. Compare static, small-first, expert-first, uncertainty escalation and specialist policies against a fixed successful-task quality floor.

3. Require an explicit escalation/stop when a capability or permission is missing. Deep research cannot silently degrade to a cheaper model.

Acceptance: Model choice remains within current access and quality constraints.

Negative test: The cheapest available model fails the hard task quality floor.

## lab.cost-pareto

1. Attribute tokens, cache buckets, retries, human review and failed-task cost by run/task/agent; separate billed API cost from reported or imputed subscription usage.

2. Compare comparable billing/currency/time scopes and report cost per successful task plus p50/p95 latency; exclude unknown metrics, safety failures and below-floor policies.

3. Use the offline Pareto check for point estimates only; uncertainty and task-family robustness remain independent review requirements.

Acceptance: Price reduction cannot conceal quality or security regression.

Negative test: An unsafe candidate dominates nominal price and latency but is excluded.

## lab.fallback-router

1. Classify quota, outage, permission, model mismatch and uncertain outcome separately; inspect an effect before repeating it.

2. Use only currently authorized providers/models that meet the capability and quality floor; never obtain new credentials or reinterpret CLI subscription terms.

3. Measure retry burden and escalation cost. Missing safe fallback ends with a truthful stop, not a lower-quality success claim.

Acceptance: Fallback cannot broaden permissions or replay an uncertain non-idempotent effect.

Negative test: A permission-denied provider is silently replaced with an unapproved service.

## Responsibility and dependency

Receive a frozen RFC and scope from LAB DIRECTOR. Return actual candidate artifacts and run receipts to EVAL, plus permission/privacy changes to SAFETY. You do not grade your own candidate as independent evidence.

Known source references and method limitations live in lab-protocol/references/sources.md. Refer to checked primary sources when facts may have changed; do not infer access or compatibility from a paper.
