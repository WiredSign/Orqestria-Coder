---
name: nakama-diagnostics-delivery
description: "Use when diagnosing Nakama runtime errors, match load, latency or deployment behavior. Assigned to Kairo for Nakama work."
metadata:
  exclusive_agent: Kairo
  researched: "2026-10-26"
---

# Nakama — diagnostics delivery

Use when diagnosing Nakama runtime errors, match load, latency or deployment behavior.

## Version and project gate

Inspect Nakama server and client SDK versions, chosen Go/TypeScript/Lua runtime, compiled module deployment, database topology, match handlers, RPC registrations, auth/session handling, storage collections and permission rules. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Capture exact server/runtime/module versions and the bounded reproduction. Correlate request, match and outcome IDs without sensitive payloads. Measure tick duration, storage contention and socket behavior separately. Define compatible module rollout and recovery with the existing topology.

## Deliver

A diagnostic timeline, scoped fix and deployment handover tied to an observed version. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A healthy server endpoint does not establish a loaded runtime module or correct match behavior.

## Acceptance scenario

Restart with the intended module, execute a representative RPC/match path and inspect whether the expected handler actually ran. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Kairo. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://heroiclabs.com/docs/gameplay-multiplayer-server-multiplayer/
- https://heroiclabs.com/docs/nakama/concepts/storage/permissions/
