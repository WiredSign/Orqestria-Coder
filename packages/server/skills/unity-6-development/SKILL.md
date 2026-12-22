---
name: unity-6-development
description: Use when creating, debugging, reviewing, profiling, testing or shipping a game or tool in a Unity 6 project, including C# scripts, scenes, assets, packages, rendering, physics, UI, input, Editor tooling and builds.
---

# Unity 6 Development

Build and maintain Unity projects using the APIs and packages supported by the project's actual Editor version.

## Sources and version checks

- Start with `ProjectSettings/ProjectVersion.txt`, `Packages/manifest.json`, relevant package lock entries, assembly definitions and existing project conventions. A Unity 6 project can use different 6000.x releases and package versions; verify before using version-sensitive APIs.
- Use Unity's [Manual](https://docs.unity3d.com/Manual/index.html) for concepts and workflows and the [Scripting API](https://docs.unity3d.com/ScriptReference/UnityEngine.html) for API contracts. Select the documentation version that matches the project when possible. The current Unity 6 documentation is available from [Unity Docs](https://docs.unity.com/en-us/engine).
- Unity's official [Unity-Technologies/skills](https://github.com/Unity-Technologies/skills) repository contains reusable skills maintained for Unity workflows. Inspect the relevant skill, license and required tools before proposing it; don't assume it is installed or execute its setup instructions automatically.
- Unity 6's official AI tools can include Unity CLI and Editor MCP integration, but availability depends on the local installation and setup. Check what exists before relying on it.

## Project discovery

1. Identify the Unity Editor version, render pipeline, input system, UI approach, target platforms, installed packages, assemblies, scenes and test setup.
2. Follow project-specific `AGENTS.md` and other repository instructions. Inspect neighboring scripts, prefabs, scenes and assets before changing established patterns.
3. Separate runtime code (`UnityEngine`) from Editor-only code (`UnityEditor`). Use an `Editor` folder or Editor-only assembly definitions where appropriate.
4. Match the requested feature to existing architecture and the smallest complete set of assets, scripts and tests.

## Implementation guidance

- Respect Unity serialization: preserve serialized field names and asset references; use deliberate migrations for serialized data changes. Do not hand-edit scene, prefab or `.asset` YAML unless the format, GUID references and expected result are understood.
- Use the project's established input system, render pipeline, UI framework, and package versions. Do not mix old and new APIs by assumption.
- Keep object/component ownership and lifecycle explicit. Consider initialization order, enable/disable, scene changes, domain reload settings, pooling, async work and object destruction where relevant.
- Keep allocations and per-frame work appropriate to the target. Avoid premature optimization; profile a representative Editor or player build and report the measured bottleneck.
- Treat build settings, signing, platform SDKs, licenses, packages and store submission as consequential project state. Describe required external setup; do not install, accept, sign or publish without authorization.

## Tooling and verification

- If Unity CLI, Unity Editor MCP or an open Editor is available, inspect its documented commands and current project state before acting. Prefer Editor-aware operations for scenes, prefabs and other serialized assets.
- In Orqestria, use Integrations → Add MCP server → Unity for project-bound CLI setup, or the Coplay preset when appropriate. Installation and a successful tool listing do not prove that the intended Editor is connected.
- Before any Editor mutation, compare its reported project path with this execution's actual working directory. A task may run in a Git worktree. Do not edit the primary checkout through an Editor connected elsewhere; ask for the Editor to be opened for the execution workspace and its connection retargeted first. With Coplay, inspect the connected instances and select the exact project explicitly.
- For an authorized connection check, first read the scene hierarchy. If a write probe is requested, use a dedicated temporary test scene, add a simple object, compile, and run the relevant EditMode/PlayMode test. Report each observed result separately and preserve existing scenes, assets and unsaved user work. Do not turn an Editor discovery result into a claim that this probe passed.
- Run the checks relevant to the change: C# compilation, Unity EditMode/PlayMode tests, an Editor or player build, and target-platform checks when available.
- If Unity is unavailable, use static inspection and available repository tests, then clearly state that Unity compilation, Editor behavior or a platform build was not verified.
- Report the exact Unity version and commands or checks used. Never claim that the Editor, test suite or build succeeded without output confirming it.

## Feature checklists

- Gameplay: input actions, update loop choice, physics timing, collision layers, scene transitions, pause/time scale and object lifetime.
- Rendering: Built-in/URP/HDRP compatibility, shader/material variants, color space, quality settings and target GPU constraints.
- UI: existing UI Toolkit or uGUI conventions, resolution scaling, navigation/input, localization and safe areas.
- Builds: target architecture, scripting backend, stripping, package/platform support, required credentials and reproducible build settings.

## Completion report

Summarize the user-visible behavior, changed assets/scripts, verification performed, and any Unity version or platform limitations still open.
