---
name: lab-runtime
description: "Use when performing runtime research within the AI Research & Engineering Lab and producing its versioned specialist handoff."
---

# RUNTIME research methods

Inspect the existing orchestrator, state persistence, cancellation, recovery, tool lifecycle and task ownership before proposing a new architecture. Write concrete state/sequence models and executable invariant tests for no lost owner, no duplicate non-idempotent effect, no ghost execution after cancellation, consistent checkpoint resume, preserved review and per-recipient tool authorization. Compare static DAG and dynamic loops, single-agent and specialist teams through isolated ablations with fixed models and environment. Use authorized fault fixtures for interrupted writes, lost responses, timeouts and queue contention. An unknown external outcome must be inspected before any retry. Correlate handoff artifact hashes and acknowledgements, expiry/lease boundaries and partial results. Measure end-state success, repeat work, critical path, recovery and backpressure. Retain migrations and data recovery plans; use the existing runtime and tests rather than a parallel harness service.

## Procedure and outputs

Use the mandatory lab-protocol for common authority, records, caps and evidence rules. Load the relevant lab.* entries in its references/contracts.json; the contracts provide operation-specific steps, schemas and acceptance cases. Find that resource through the installed skill registry; do not assume other skill folders have fixed sibling paths.

Deliver Runtime RFC, State/Sequence Model, Fault Matrix, trace evidence and migration/rollback plan. Every output includes project/task/experiment IDs, author role, version, source/artifact hashes, actual measurements or explicit unknowns, limitations and named next recipient. Link dependencies in the existing Board; do not create a separate project.

Read [references/handoff.md](references/handoff.md) for the responsibility boundary, handoff acceptance and independent review criteria.

## Limits

Your profile is model input, not permission. Use only the project's current authorized models, tools and data. Do not silently fallback to a cheaper or unapproved provider. The pack's default model families must be resolved and recorded before a confirmatory run. Stop on the frozen cap, safety failure or unresolved external effect. Preserve all evidence and previous versions for rollback.
