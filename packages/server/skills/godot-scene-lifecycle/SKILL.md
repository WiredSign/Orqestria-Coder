---
name: godot-scene-lifecycle
description: "Use when implementing or restructuring Godot scenes, signals, ownership or scene transitions. Assigned to Rune for Godot work."
metadata:
  exclusive_agent: Rune
  researched: "2026-10-26"
---

# Godot — scene lifecycle

Use when implementing or restructuring Godot scenes, signals, ownership or scene transitions.

## Version and project gate

Inspect project.godot, config/features, .tscn and .tres files, export_presets.cfg without credentials, input actions, autoloads, renderer, physics backend and installed Godot executable. Distinguish Godot 3 from 4 before selecting APIs. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Trace who creates, parents and frees each node. Define public signals for observations and methods for commands. Inject dependencies from a stable parent; separate persistent player state from disposable level nodes. Identify initialization order before moving connections.

## Deliver

A scene dependency sketch and a focused scene/script patch whose ownership and teardown can be followed. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

An autoload event bus can hide invalid lifecycle assumptions; a hardcoded relative NodePath may work only in one nesting.

## Acceptance scenario

Instantiate the same scene beneath two different parents, switch levels repeatedly, and confirm one response per signal. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Rune. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://docs.godotengine.org/en/stable/tutorials/best_practices/scene_organization.html
- https://github.com/godotengine/godot-docs/blob/master/tutorials/best_practices/project_organization.rst
