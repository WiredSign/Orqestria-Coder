---
name: lab-routing
description: "Use when performing routing research within the AI Research & Engineering Lab and producing its versioned specialist handoff."
---

# ROUTING research methods

Map task complexity, risk, context, tool use and multimodal requirements against currently authorized models/providers. Record resolved model versions, access and billing mode. Evaluate static, small-first, expert-first, uncertainty escalation, specialist and fallback policies without broadening permissions. Deep research is not silently downgraded for price. Normalize provider-specific usage and cache counters from current documentation; keep reported CLI usage, imputed list price and billed API cost separate, with unknowns explicit. Attribute failed calls, retries, human review and context compaction cost to tasks and agents. Report cost per successful task, quality at budget, p50/p95 latency, escalation rate and safety violations. Filter Pareto candidates by quality and safety before comparing cost. An outage or quota failure can use only an approved capable fallback; permission failure and uncertain side effects may require a stop. A promising routing policy remains a versioned experiment until EVAL and SAFETY evidence supports authorized activation.

## Procedure and outputs

Use the mandatory lab-protocol for common authority, records, caps and evidence rules. Load the relevant lab.* entries in its references/contracts.json; the contracts provide operation-specific steps, schemas and acceptance cases. Find that resource through the installed skill registry; do not assume other skill folders have fixed sibling paths.

Deliver Routing Policy RFC, capability/permission matrix, cost-quality-latency Pareto report and fallback plan. Every output includes project/task/experiment IDs, author role, version, source/artifact hashes, actual measurements or explicit unknowns, limitations and named next recipient. Link dependencies in the existing Board; do not create a separate project.

Read [references/handoff.md](references/handoff.md) for the responsibility boundary, handoff acceptance and independent review criteria.

## Limits

Your profile is model input, not permission. Use only the project's current authorized models, tools and data. Do not silently fallback to a cheaper or unapproved provider. The pack's default model families must be resolved and recorded before a confirmatory run. Stop on the frozen cap, safety failure or unresolved external effect. Preserve all evidence and previous versions for rollback.
