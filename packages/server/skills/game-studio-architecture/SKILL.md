---
name: game-studio-architecture
description: Use when designing game architecture, writing game ADR decisions, generating per-subsystem Control Manifest rules, adopting brownfield game projects, or validating vertical slice architecture boundaries.
source: https://github.com/Donchitos/Claude-Code-Game-Studios/blob/05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418/.claude/skills/generate-control-manifest/SKILL.md
license: MIT
---
# Game Architecture & Control Manifest

Game architects author engine-aware Architecture Decision Records (ADRs), define subsystem boundaries, and generate the project's Control Manifest from approved GDDs and ADRs. Gameplay, AI, multiplayer, performance, and audio engineers consume the Control Manifest before coding so cross-system calls, scene ownership, tick budgets, and serialization follow one contract. Reviewers check code and plans against the manifest and vertical-slice gates.

Read [ADR & Control Manifest Guide](references/adr-and-control-manifest.md) for the master architecture blueprint, Game ADR template, subsystem manifest schema, brownfield adoption workflow, and vertical-slice checklist.

## Architecture Blueprint & Game ADRs
1. **Engine & Scene Ownership**: Document the scene/world hierarchy, boot/loading flow, and ownership rules (one scene or prefab owner per PR/task; shared prefabs/resources communicate via events, interfaces, or data assets rather than hard scene-path references).
2. **Data vs Logic Separation**: Keep tuning data in data assets (ScriptableObjects, Godot `Resource`, Unreal DataAssets/DataTables, or JSON/typed schemas) and runtime state in explicit state containers so designers can tune parameters without code edits.
3. **Game ADR Discipline**: Record significant technical choices (ECS vs component OOP, deterministic lockstep vs client-server snapshot interpolation, physics tick rate, save format, asset streaming) with context, evaluated alternatives, frame-time/memory consequences, and rollback path.

## Control Manifest
Turn accepted GDDs and ADRs into an explicit per-subsystem contract covering:
1. **Gameplay & Combat**: Allowed dependencies, state-machine authority, event channels, and forbidden direct couplings (e.g., gameplay logic never queries UI widgets or raw input devices directly).
2. **Engine, Frame Budget & Memory**: Hot-path rules (`Update`/`_process`/`Tick`)—zero per-frame heap allocations, object pooling for projectiles/VFX/audio emitters, cached component references, and explicit frame-time budgets per subsystem.
3. **AI, Navigation & World**: Perception/tick throttling, blackboard/behavior state ownership, and spatial query budgets.
4. **UI, Audio & Presentation**: Event-driven observation of gameplay state; presentation layers never mutate authoritative combat, inventory, or economy state directly.
5. **Save, Data & Networking**: Versioned save schemas with migration paths, canonical entity IDs, and server/host authority boundaries.

## Brownfield Adoption & Vertical Slice Gate
- **Brownfield Reverse-Spec**: Before restructuring an existing game repo, inventory actual entry scenes, autoloads/singletons, update loops, asset folders, and coupling hotspots without breaking playable scenes.
- **Vertical Slice Gate**: Verify one complete end-to-end playable loop (title/boot -> core gameplay encounter -> HUD/audio/VFX feedback -> win/fail state -> save/reset) at target frame rate before scaling content production.

Modified for Orqestria: synthesized Claude Code Game Studios' master architecture, Game ADR, Control Manifest, brownfield onboarding, and vertical-slice workflows into a role-scoped skill. See [UPSTREAM.md](UPSTREAM.md) and [MIT](LICENSE).
