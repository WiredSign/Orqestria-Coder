---
name: game-level-pacing
description: "Use when designing game encounter order, exploration/combat pacing, traversal metrics, onboarding, landmarks, critical paths or progression gates."
license: Apache-2.0
metadata:
  source: https://github.com/gamedev-skills/awesome-gamedev-agent-skills/blob/184b72be02884f782a0058f2eeae2ce4277453e4/skills/disciplines/level-design/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Level Pacing and Player Guidance

Read the core loop and derive level dimensions from actual character/camera metrics: speed, body size, jump, slope, reach and viewing constraints. Preserve those contracts while evaluating a blockout.

- Author the critical path, optional routes, rewards and gates as explicit connections. Check reachability in the order abilities/keys are obtainable; consumable gates require quantity-aware state.
- Plan beats with intended tension, learning, mastery, rest and surprise. Compare how long each beat takes in play rather than treating a room count as a duration.
- Introduce a mechanic with readable feedback, allow a low-pressure attempt, then vary the context before combining demands. Avoid assuming text instructions were understood.
- Guide with layout, landmarks, lighting, sound and affordances; coordinate visual/audio implementation without making a required route depend on one sensory channel.
- Check camera obstruction, navigation, recoverable falls, return paths and checkpoints at actual movement speeds. A pretty aerial layout is not proof that traversal works.
- Keep a playable blockout until the essential choices and metrics are supported. Record placement recipes and preserve authored prefab/scene references as content evolves.

Deliver a beat/path map, metrics, intended observations and edge cases. Verify by actual traversal or label the remaining play check explicitly.

Reference: the adapted upstream level-design skill; optional terrain/art tools are separate capabilities and are not assumed installed.
