# Game Architecture, ADR & Control Manifest Reference

Adapted from `Donchitos/Claude-Code-Game-Studios` (`05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418`, MIT License).

## 1. Master Game Architecture Blueprint Sections
1. **Runtime & Engine Topology**: Target engine/version, rendering pipeline, physics tick rate, fixed vs variable timestep policy, and target platform budgets (FPS, RAM, VRAM, build size).
2. **Scene / World Lifecycle**: Boot scene -> persistent services/autoloads -> main menu -> level/world streaming -> additive UI/audio layers -> clean teardown.
3. **Subsystem Dependency Graph**: Acyclic layering (`Core/Data -> Simulation/Gameplay -> AI/World -> Presentation/UI/Audio`). Lower layers never import higher layers; upward communication uses typed events or signals.
4. **Data & Asset Architecture**: Authoritative tuning data locations, canonical Entity Registry, asset naming conventions, and addressables/resource-loading policy.

## 2. Game ADR (Architecture Decision Record) Template

```markdown
# ADR-[NNN]: [Short Decision Title]
- **Status**: Proposed | Accepted | Superseded by ADR-[MMM]
- **Context**: [Gameplay/technical requirement, engine constraint, and scale target]
- **Options Considered**:
  1. [Option A] — Pros / Cons / Frame-time & Memory cost
  2. [Option B] — Pros / Cons / Frame-time & Memory cost
- **Decision**: [Selected approach and exact subsystem boundaries]
- **Consequences & Verification**: [What becomes easier, what is forbidden, and how Vega/Max verify compliance]
```

## 3. Control Manifest Generator Rules (by Subsystem)

When generating or updating a project's Control Manifest, define explicit **Must Do** and **Never Do** rules for each active boundary:

| Boundary | Must Do | Never Do |
| :--- | :--- | :--- |
| **Gameplay & State** | Read tuning values from data assets; emit typed domain events on state changes; validate transitions in authoritative state machines. | Hardcode magic numbers in scripts; mutate health/inventory/currency from UI or animation callbacks. |
| **Hot Path / Engine** | Cache node/component lookups in init; pool frequently spawned objects (projectiles, VFX, damage numbers, audio emitters). | Allocate heap objects, strings, LINQ/closures, or run `Find`/`get_node` searches inside per-frame `Update`/`_process`/`Tick`. |
| **Scene & Prefab Ownership** | Keep one clear owner per scene/prefab; wire cross-prefab communication through event channels or injected interfaces. | Hardcode fragile absolute scene-tree paths across unrelated prefabs. |
| **AI & World** | Stagger expensive line-of-sight/pathfinding queries across frames; bound active agent counts per encounter. | Run full-map pathfinding for every agent on every frame. |
| **Save & Networking** | Version every serialized save payload; validate client inputs on the host/server before applying state deltas. | Trust client-reported damage, currency, cooldowns, or position teleports without authority checks. |

## 4. Brownfield Adoption (`adopt` / `reverse-spec`) Checklist
1. Inspect engine project files (`project.godot`, `ProjectSettings/`, `*.uproject`, `package.json`, `Cargo.toml`) and list entry scenes and global singletons.
2. Map existing gameplay systems, data formats, and asset directories as they actually exist in code—never overwrite working scenes with blank templates.
3. Identify the top 3 architectural risks (tight coupling, per-frame allocations, unversioned saves, missing tests) and introduce a non-destructive Control Manifest for new and touched code.

## 5. Vertical Slice Gate Checklist
Before expanding from vertical slice to full content production, verify:
- [ ] Complete core loop playable from boot to win/fail and restart without console errors or unhandled exceptions.
- [ ] Representative combat/gameplay, AI/encounter, HUD, audio, and VFX integrated in one target scene.
- [ ] Frame-time and memory profiled against target hardware budget with zero unbounded leaks over a 10-minute run.
- [ ] Save/load or session reset restores deterministic state.
