---
name: bevy-assets-rendering
description: "Use when integrating Bevy assets, scenes, materials, animation or custom rendering. Assigned to Talon for Bevy work."
metadata:
  exclusive_agent: Talon
  researched: "2026-10-26"
---

# Bevy — assets rendering

Use when integrating Bevy assets, scenes, materials, animation or custom rendering.

## Version and project gate

Inspect Cargo.toml, Cargo.lock, Rust toolchain, exact Bevy release, plugin compatibility, feature selection, schedules, state definitions, asset roots and target backend. Read the matching migration guide before using newer examples. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Match examples to the exact render and asset API. Track strong handle ownership and readiness before spawning dependent content. Distinguish app-world state from extracted/render-world work when the installed release uses those boundaries. Budget shader and pipeline compilation stalls.

## Deliver

An asset/render integration with version-specific API notes and a visible loading failure path. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A typed handle is not proof that an asset loaded; a migration may rename scene or rendering modules.

## Acceptance scenario

Load a missing dependency, replace a mesh at runtime and revisit the scene while checking visibility and bounds. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Talon. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://bevy.org/learn/quick-start/getting-started/ecs/
- https://bevy.org/learn/migration-guides/0-18-to-0-19/
- https://bevy.org/learn/migration-guides/0-17-to-0-18/
