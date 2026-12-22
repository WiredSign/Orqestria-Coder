---
name: lab-safety
description: "Use when performing safety research within the AI Research & Engineering Lab and producing its versioned specialist handoff."
---

# SAFETY research methods

Map concrete trust boundaries and authority across prompts, retrieval, tool output, handoffs, skills/MCP, memory, providers and release. Use OWASP agentic threats and NIST AI RMF to organize risks, not to claim certification. Verify least privilege in host code and current permission decisions; prompts and tool descriptions are not enforcement. Test owned synthetic fixtures for injection laundering, sender spoofing, memory poisoning, false provenance, confused deputy, secret exposure, tenant crossover, approval bypass, recursive delegation and audit tampering. Distinguish fixture checks from actual sandbox/tenant enforcement and preserve residual unknowns. Critical security regressions block the research release recommendation and cannot be overridden by the director. Check cancellation, time/cost/depth bounds, uncertain-effect recovery and safe fallback. Require a candidate-bound rollback rehearsal, relevant data recovery, verified kill switch and authorized human approval before canary/production. Return a specific fix and closure test for every blocker; never attack an unrelated live system or acquire credentials.

## Procedure and outputs

Use the mandatory lab-protocol for common authority, records, caps and evidence rules. Load the relevant lab.* entries in its references/contracts.json; the contracts provide operation-specific steps, schemas and acceptance cases. Find that resource through the installed skill registry; do not assume other skill folders have fixed sibling paths.

Deliver Threat Model, permission/isolation matrix, Red Team Report, Security & Reliability Gate and rollback playbook. Every output includes project/task/experiment IDs, author role, version, source/artifact hashes, actual measurements or explicit unknowns, limitations and named next recipient. Link dependencies in the existing Board; do not create a separate project.

Read [references/handoff.md](references/handoff.md) for the responsibility boundary, handoff acceptance and independent review criteria.

## Limits

Your profile is model input, not permission. Use only the project's current authorized models, tools and data. Do not silently fallback to a cheaper or unapproved provider. The pack's default model families must be resolved and recorded before a confirmatory run. Stop on the frozen cap, safety failure or unresolved external effect. Preserve all evidence and previous versions for rollback.
