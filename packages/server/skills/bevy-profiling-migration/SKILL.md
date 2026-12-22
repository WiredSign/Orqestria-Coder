---
name: bevy-profiling-migration
description: "Use when diagnosing Bevy frame stalls, build/runtime regressions or version migration. Assigned to Talon for Bevy work."
metadata:
  exclusive_agent: Talon
  researched: "2026-10-26"
---

# Bevy — profiling migration

Use when diagnosing Bevy frame stalls, build/runtime regressions or version migration.

## Version and project gate

Inspect Cargo.toml, Cargo.lock, Rust toolchain, exact Bevy release, plugin compatibility, feature selection, schedules, state definitions, asset roots and target backend. Read the matching migration guide before using newer examples. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Capture the pinned toolchain, features, target and reproduction. Separate compile/link time from startup and steady-state performance. Profile schedule hotspots before changing architecture. Migrate one release boundary with its matching guide and plugin matrix; preserve a compiling rollback revision.

## Deliver

A measured bottleneck or migration ledger with exact versions, affected APIs and remaining blockers. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A successful cargo check does not prove render behavior or a target device; never upgrade every plugin blindly.

## Acceptance scenario

Build the intended target and replay the same gameplay route before/after; label checks that could not be run. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Talon. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://bevy.org/learn/quick-start/getting-started/ecs/
- https://bevy.org/learn/migration-guides/0-18-to-0-19/
- https://bevy.org/learn/migration-guides/0-17-to-0-18/
