---
name: phaser-profiling-delivery
description: "Use when diagnosing Phaser frame stalls, texture growth, loading or production browser failures. Assigned to Kip for Phaser work."
metadata:
  exclusive_agent: Kip
  researched: "2026-10-26"
---

# Phaser — profiling delivery

Use when diagnosing Phaser frame stalls, texture growth, loading or production browser failures.

## Version and project gate

Inspect Phaser major version, package lock, scene registry, renderer, scale configuration, Arcade/Matter plugins, loaders, animation keys and deployment base path. Phaser 2 States, Phaser 3 Scenes and newer APIs are not interchangeable. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Measure the actual busiest scene and repeatable restart route. Inspect update cost, object counts, texture memory and renderer batch breaks. Compare production assets and base paths with development. Account for background-tab behavior and audio-unlock requirements.

## Deliver

A measured issue, focused fix and delivery checklist tied to an actual build URL and device. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A smooth empty scene does not validate a busy level; automatic audio playback may be blocked.

## Acceptance scenario

Replay the busy route, restart repeatedly, background the tab and load the built game from its deployed subpath. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Kip. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://docs.phaser.io/phaser/concepts/scenes
- https://docs.phaser.io/api-documentation/class/scene
- https://github.com/phaserjs/phaser/blob/master/skills/physics-arcade/SKILL.md
