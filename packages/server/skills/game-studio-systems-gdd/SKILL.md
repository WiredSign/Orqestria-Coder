---
name: game-studio-systems-gdd
description: Use when designing game mechanics, writing proportional GDD specifications, decomposing core loop systems, balancing progression economies, validating entity registries, or propagating design changes across gameplay systems.
source: https://github.com/Donchitos/Claude-Code-Game-Studios/blob/05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418/.claude/skills/design-systems/SKILL.md
license: MIT
---
# Game Systems & GDD Production

Designers author proportional Game Design Documents (GDDs), decompose gameplay into bounded systems, and propagate design changes across dependent specs. Architects and gameplay/world programmers consume the GDD and system specs before coding, verify entity-registry invariants, and report technical conflicts instead of guessing mechanics. Reviewers verify gameplay clarity, loop closure, and cross-system consistency without silently rewriting approved creative pillars.

Read [GDD & System Templates](references/gdd-and-system-templates.md) for full section templates, system dependency matrices, entity-registry schemas, and change-propagation checklists.

## Proportional Rigor
Match documentation depth to the project's actual scope before writing:
- **Minimal (jam, prototype, single-mechanic toy)**: a one-page design brief covering core fantasy, 30-second verb loop, win/fail condition, input mapping, and 3–5 tunable parameters. Do not block a prototype with multi-document ceremony.
- **Standard (indie vertical slice or feature milestone)**: core pillars, primary/secondary/tertiary loops, per-system specs with state machines and formulas, and a shared entity registry.
- **Full (multi-system production or live game)**: master GDD index, versioned per-system specs, economy source/sink models, encounter/level progression tables, and formal impact analysis on changes.

## System Decomposition & GDD
1. **Verb-First Core Loop & Pillars**: Define 3–5 non-negotiable design pillars and the repeatable player loop (`Action -> Immediate Feedback -> Resource/State Change -> Strategic Choice`). Use MDA (Mechanics -> Dynamics -> Aesthetics) and SDT (competence, autonomy, relatedness) to verify every mechanic serves a player motivation.
2. **System Boundaries & Dependencies**: Decompose gameplay into self-contained systems (movement, combat, inventory, AI/encounters, progression/economy, save/state). For each system specify: purpose, owned state, inputs/events consumed, outputs/events emitted, tunable parameters (with default ranges and units), edge cases, and explicit non-goals.
3. **Formulas,Curves & Economy Balance**: Express damage, stamina, cooldowns, XP, drop rates, and currency flows as explicit mathematical formulas or curves with parameter tables—never vague prose ("scales slightly"). Map every resource's sources, sinks, conversion paths, and exploits/bounds.
4. **Canonical Entity Registry**: Maintain a single source of truth for shared IDs, tags, resources, status effects, damage types, and collision/interaction layers so gameplay, AI, UI, and audio never invent mismatched identifiers.
5. **Change Propagation**: When a mechanic, resource, or entity changes, trace all upstream/downstream systems, UI/HUD readouts, AI behaviors, audio/VFX cues, save schemas, and balance tables before implementation proceeds.

Modified for Orqestria: synthesized Claude Code Game Studios' GDD, system-design, ideation, entity-registry, and change-propagation workflows into a role-scoped, engine-agnostic skill with proportional rigor. See [UPSTREAM.md](UPSTREAM.md) and [MIT](LICENSE).
