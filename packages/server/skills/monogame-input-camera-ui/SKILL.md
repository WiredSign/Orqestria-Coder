---
name: monogame-input-camera-ui
description: "Use when implementing MonoGame input edges, controllers, cameras, UI or resolution changes. Assigned to Mox for MonoGame work."
metadata:
  exclusive_agent: Mox
  researched: "2026-10-26"
---

# MonoGame — input camera ui

Use when implementing MonoGame input edges, controllers, cameras, UI or resolution changes.

## Version and project gate

Inspect Project and .NET target, MonoGame package/backend, Game loop settings, MGCB files/tool versions, content root, GraphicsProfile, platform libraries and existing screen/state architecture. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Store previous/current input snapshots and define one consumption point for action edges. Keep virtual game resolution separate from backbuffer and window coordinates. Convert mouse positions through viewport/letterbox transforms and define focus loss and controller disconnection behavior.

## Deliver

An input/resolution contract with usable play and menu interactions. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

Reading an edge independently in several systems can trigger duplicate commands; mouse coordinates do not automatically match a render target.

## Acceptance scenario

Resize and letterbox the window, reconnect a controller and release a held key while the app is unfocused. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Mox. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://docs.monogame.net/articles/getting_to_know/whatis/game_loop/
- https://docs.monogame.net/articles/getting_to_know/whatis/graphics/WhatIs_3DRendering.html
