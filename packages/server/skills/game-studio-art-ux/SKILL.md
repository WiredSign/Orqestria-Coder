---
name: game-studio-art-ux
description: Use when creating a game Art Bible, defining visual pillars and asset pipeline budgets, designing HUD and menu UX flows, or verifying controller, keyboard, touch and visual accessibility.
source: https://github.com/Donchitos/Claude-Code-Game-Studios/blob/05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418/.claude/skills/art-bible/SKILL.md
license: MIT
---
# Game Art Bible & HUD/UX Direction

Technical artists and designers establish the game's Art Bible, per-asset technical budgets, and player-facing HUD/menu UX specifications. Gameplay and audio engineers implement UI navigation, diegetic/screen-space readouts, and audiovisual feedback loops against those specs. Reviewers verify silhouette readability, shader/lighting budgets, controller/keyboard/touch focus, and accessibility without inventing unverified compliance claims.

Read [Art Bible & UX Specs](references/art-bible-and-ux-specs.md) for the Art Bible template, asset budget tables, HUD state matrices, and game accessibility checklist.

## Art Bible & Visual Direction
1. **Visual Pillars & Readability Hierarchy**: Define 3–5 visual pillars and a strict foreground/midground/background value and saturation hierarchy so player characters, threats, projectiles, and interactables read instantly at gameplay camera distance.
2. **Silhouette, Palette & Lighting Rules**: Specify shape language (player vs ally vs hazard), color-coding semantics (never rely on hue alone), material/shader complexity limits, and lighting mood per biome or game state.
3. **Per-Asset Technical Specs & Pipeline Budgets**: Define triangle/vertex limits, LOD stages, texture atlas dimensions, texel density, bone/rig limits, VFX overdraw caps, and naming/import conventions before asset production scales.

## Game UX, HUD & Accessibility
1. **HUD Information Architecture**: Classify every readout by urgency: permanent combat-critical HUD, contextual/fade-on-idle indicators, diegetic world-space cues, or pause/inventory inspection screens. Keep screen-edge safe zones clear and avoid occluding the gameplay action area.
2. **Input Device Parity & Focus Navigation**: Specify complete navigation flows for controller/gamepad (D-pad/stick focus order, shoulder tab switching, confirm/cancel prompts), keyboard/mouse, and touch where applicable. Every modal or menu state must define initial focus, focus restoration on close, and prompt icon switching on active device change.
3. **Feedback & Game Accessibility**: Pair critical visual telegraphs with distinct silhouettes, icons, and audio cues (colorblind-safe readability). Specify text scaling floors, high-contrast/subtitle options, screen-shake/flash toggles, and full input remapping rules.

Modified for Orqestria: synthesized Claude Code Game Studios' Art Bible, asset-spec, asset-audit, UX-spec, and accessibility workflows into a role-scoped skill. See [UPSTREAM.md](UPSTREAM.md) and [MIT](LICENSE).
