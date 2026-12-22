---
name: monogame-gameplay-save
description: "Use when implementing MonoGame rules, collision state, progression or versioned saves. Assigned to Mox for MonoGame work."
metadata:
  exclusive_agent: Mox
  researched: "2026-10-26"
---

# MonoGame — gameplay save

Use when implementing MonoGame rules, collision state, progression or versioned saves.

## Version and project gate

Inspect Project and .NET target, MonoGame package/backend, Game loop settings, MGCB files/tool versions, content root, GraphicsProfile, platform libraries and existing screen/state architecture. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Separate domain state from GraphicsDevice and Content objects. Use stable item/entity identifiers and explicit transitions for damage, death and rewards. Version persisted data and validate it before replacing live state. Keep a previous valid save during write/migration failure.

## Deliver

A rules/save module whose behavior can be exercised without the renderer, plus clear recovery behavior. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

Do not serialize graphics handles or treat client-local save data as authoritative online entitlement.

## Acceptance scenario

Duplicate a hit event, reload an older save, interrupt a copied save write and restart without awarding a result twice. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Mox. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://docs.monogame.net/articles/getting_to_know/whatis/game_loop/
- https://docs.monogame.net/articles/getting_to_know/whatis/graphics/WhatIs_3DRendering.html
