---
name: raylib-audio-streaming
description: "Use when implementing raylib sound playback, streaming music or audio lifetime. Assigned to Flint for raylib work."
metadata:
  exclusive_agent: Flint
  researched: "2026-10-26"
---

# raylib — audio streaming

Use when implementing raylib sound playback, streaming music or audio lifetime.

## Version and project gate

Inspect The local raylib.h version, linked library, C/C++ build system, platform backend, asset paths, compile flags and ownership conventions. Match the cheatsheet to the linked version rather than assuming the current website API. Never turn a task into an engine upgrade without the user’s intent. Read the version-matching official reference when an API decision depends on it.

## Work

Choose Sound versus Music from loading and streaming requirements. Identify who updates music streams and when playback pauses or resumes. Keep audio device initialization and asset lifetime ordered; cap overlapping voices from actual gameplay needs.

## Deliver

An audio lifecycle change with predictable pause, restart and cleanup behavior. Keep the change in the existing project structure; separate actual observations from the proposed acceptance scenario below.

## Failure to prevent

A streamed Music object needs update servicing; unloading a playing shared resource can cause invalid lifetime behavior.

## Acceptance scenario

Pause during playback, restart repeatedly, switch tracks and exit after a load failure without using a closed audio device. Follow the project’s execution and verification permissions. If execution or a target device is unavailable, provide the reproduction steps and name the remaining uncertainty; do not mark it passed.

## Scope and sources

This skill belongs to Flint. Agent selection is restricted by Orqestria’s assigned-agent policy, including forced skill selection; instruction text alone is not an access control. These are original task workflows researched from official documentation, not a copied or endorsed vendor skill.

- https://www.raylib.com/cheatsheet/cheatsheet.html
- https://github.com/raysan5/raylib
