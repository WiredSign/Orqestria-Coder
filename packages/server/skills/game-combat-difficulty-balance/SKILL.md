---
name: game-combat-difficulty-balance
description: "Use when tuning game combat damage/cadence, encounter pressure, difficulty curves, enemy telegraphs or player recovery opportunities."
license: Apache-2.0
metadata:
  source: https://github.com/gamedev-skills/awesome-gamedev-agent-skills/blob/184b72be02884f782a0058f2eeae2ce4277453e4/skills/disciplines/game-feel/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Combat and Difficulty Balance

Identify the desired challenge, player capabilities, control model and current encounter rules. Record units and assumptions for damage, hit probability, attack cadence, cooldown, recovery and movement.

- Model expected time-to-defeat, survivability and resource pressure across representative builds/skill levels. Include discrete hit counts, animation windows and downtime; raw DPS alone can hide a dominant strategy.
- Distinguish predictable telegraphs and readable choices from unavoidable damage. Coordinate feedback with the actual active/recovery windows rather than tuning health to conceal timing defects.
- Check interactions: stacked buffs, invulnerability windows, crowd control, burst versus sustained damage, multi-target effects and resource loops.
- Shape encounter pressure through spacing, composition, reinforcement timing and rest opportunities. A difficulty curve is not only an increasing health multiplier.
- Preserve the agreed accessibility and player-agency goals. Explain how aim assists, reaction windows or optional modes change the experience instead of assuming every player needs the same setting.
- Compare numerical estimates with observed play: damage received, choices taken, failure reasons and recovery. Do not interpret every failure as a skill deficit or every fast completion as low difficulty.

Deliver tuning ranges, invariants, representative scenarios and expected trade-offs. Keep saved progression and authoritative multiplayer rules valid when implementing changes.

Reference: [Game Balance](https://www.routledge.com/Game-Balance/Schreiber-Romero/p/book/9781315156422) by Ian Schreiber and Brenda Romero for the subject area; the book's content is not bundled.
