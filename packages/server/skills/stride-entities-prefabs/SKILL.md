---
name: stride-entities-prefabs
description: "Use when building Stride entities, components, prefabs or scene composition. Assigned to Strider for Stride work."
metadata:
  exclusive_agent: Strider
  researched: "2026-10-26"
---

# Stride — entities prefabs

Use when building Stride entities, components, prefabs or scene composition.

## Version and project gate

Inspect Solution/project packages, exact Stride version, Game Studio/editor environment, asset and prefab files, Startup/Sync/AsyncScript usage, physics packages/backends, graphics profile and target platform. Do not assume every editor or physics feature exists on every host. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Separate prefab-authorable configuration from per-instance runtime state. Validate required component/entity references at initialization. Define ownership for spawned children and external services. Preserve stable content identifiers rather than relying on arbitrary entity traversal order.

## Deliver

A prefab/component contract and representative reusable gameplay entity. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A clone’s references may still point to shared external state; parenting implies a lifetime choice, not just a transform choice.

## Acceptance scenario

Spawn two differently configured instances, remove their parent and reload the scene while checking reference and cleanup behavior. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Strider. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://doc.stride3d.net/latest/en/manual/scripts/index.html
- https://doc.stride3d.net/latest/en/manual/scripts/scheduling-and-priorities.html
- https://doc.stride3d.net/latest/en/manual/scripts/types-of-script/sync-script.html
