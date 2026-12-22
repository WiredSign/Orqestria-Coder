---
name: rapier-timestep-interpolation
description: "Use when implementing Rapier stepping, pause, catch-up or render interpolation. Assigned to Vector for Rapier work."
metadata:
  exclusive_agent: Vector
  researched: "2026-10-26"
---

# Rapier — timestep interpolation

Use when implementing Rapier stepping, pause, catch-up or render interpolation.

## Version and project gate

Inspect Rust crate features or JS/WASM package and version, 2D/3D choice, framework wrapper version, units, solver settings, timestep ownership, body/collider handles and render synchronization. Determinism depends on binding, version, initialization and operation order. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Choose a fixed simulation delta in declared units and bound accumulated catch-up. Separate current and previous simulation poses from rendered interpolation. Apply inputs and kinematic targets at the intended tick boundary. Keep browser frame delta from silently becoming the solver timestep.

## Deliver

A timing diagram and stable simulation/render bridge with pause/resume behavior. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A variable render rate can change outcomes if directly used for stepping; catch-up limits need an explicit time-loss policy.

## Acceptance scenario

Compare equivalent input sequences under varied render rates, a long pause and one-step debugging without extra simulation owners. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Vector. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://rapier.rs/docs/
- https://www.rapier.rs/docs/user_guides/javascript/determinism/
- https://rapier.rs/docs/user_guides/javascript/character_controller/
