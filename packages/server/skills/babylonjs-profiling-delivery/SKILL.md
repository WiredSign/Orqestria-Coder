---
name: babylonjs-profiling-delivery
description: "Use when investigating Babylon startup, frame time, draw calls, memory growth or browser compatibility. Assigned to Ziva for Babylon.js work."
metadata:
  exclusive_agent: Ziva
  researched: "2026-10-26"
---

# Babylon.js — profiling delivery

Use when investigating Babylon startup, frame time, draw calls, memory growth or browser compatibility.

## Version and project gate

Inspect package.json and lockfile, Babylon package family and exact version, engine creation, WebGL/WebGPU choice, canvas hosting, loaders, physics plugin version and asset ownership. Keep Babylon Lite and the full engine APIs distinct. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Capture a representative scene and actual device. Distinguish JS, GPU, shader compilation and asset decode stalls. Inspect scene/engine instrumentation available in the installed version. Change one bottleneck and compare the same route after warm-up; include context loss and teardown in delivery.

## Deliver

A bottleneck record, scoped optimization and browser/build matrix with explicit unmeasured targets. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

Do not replace a measured bottleneck with generic draw-call targets or assume WebGPU is supported everywhere.

## Acceptance scenario

Repeat a level transition and a busy gameplay route, then simulate an unavailable rendering backend and verify a visible outcome. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Ziva. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://doc.babylonjs.com/lite/typedoc/functions/removeFromScene
- https://doc.babylonjs.com/lite/typedoc/functions/onSceneDispose
- https://github.com/BabylonJS/Babylon.js
