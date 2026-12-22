---
name: godot-ui-input-accessibility
description: "Use when implementing Godot menus, action mappings, controller focus or responsive HUDs. Assigned to Rune for Godot work."
metadata:
  exclusive_agent: Rune
  researched: "2026-10-26"
---

# Godot — ui input accessibility

Use when implementing Godot menus, action mappings, controller focus or responsive HUDs.

## Version and project gate

Inspect project.godot, config/features, .tscn and .tres files, export_presets.cfg without credentials, input actions, autoloads, renderer, physics backend and installed Godot executable. Distinguish Godot 3 from 4 before selecting APIs. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Use InputMap actions for gameplay intent. Resolve Control anchors, containers, mouse filters and focus neighbors in the actual scene. Specify pause ownership and input capture while dialogs are open. Preserve remapped controls and distinguish text entry from gameplay shortcuts.

## Deliver

An input/focus map and a working menu-to-play-to-pause path at the intended aspect ratios. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A visually hidden Control can still intercept input; viewport stretching does not replace usable text sizes.

## Acceptance scenario

Operate the main flow with keyboard and controller, resize the viewport and open a modal during held input. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Rune. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://docs.godotengine.org/en/stable/tutorials/best_practices/scene_organization.html
- https://github.com/godotengine/godot-docs/blob/master/tutorials/best_practices/project_organization.rst
