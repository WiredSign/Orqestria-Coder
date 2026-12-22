---
name: babylonjs-gltf-assets
description: "Use when loading Babylon models, animations, textures or streamed scene content. Assigned to Ziva for Babylon.js work."
metadata:
  exclusive_agent: Ziva
  researched: "2026-10-26"
---

# Babylon.js — gltf assets

Use when loading Babylon models, animations, textures or streamed scene content.

## Version and project gate

Inspect package.json and lockfile, Babylon package family and exact version, engine creation, WebGL/WebGPU choice, canvas hosting, loaders, physics plugin version and asset ownership. Keep Babylon Lite and the full engine APIs distinct. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Inventory the loader and compressed-asset dependencies already installed. Define asset-container ownership, instance versus clone needs, animation-group bindings and skeleton sharing. Handle failed or canceled loads without publishing a half-ready gameplay object. Keep external URLs and CORS requirements explicit.

## Deliver

An asset import contract and a model integration with visible loading, failure and cleanup states. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

Cloning transforms does not necessarily make materials, geometry or skeleton state independent.

## Acceptance scenario

Load two instances, animate them separately where required, unload one and confirm the other remains intact. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Ziva. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://doc.babylonjs.com/lite/typedoc/functions/removeFromScene
- https://doc.babylonjs.com/lite/typedoc/functions/onSceneDispose
- https://github.com/BabylonJS/Babylon.js
