---
name: unity-animation-rigging
description: "Use when preparing Unity humanoid or generic rigs, animation layers, blend trees, root motion, Animation Rigging constraints or Timeline bindings."
license: MIT
metadata:
  source: https://github.com/scenario-labs/skills/blob/5429dea302ccc7edbce8ace9d5c1fb6852499540/skills/game-engines/unity/scenario-unity-animation/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Animation, Rigging and Motion Integration

Inspect Unity, Animation Rigging and Timeline versions, rig/avatar type, source skeleton and motion ownership. Use the installed packages' lifecycle and APIs; do not assume the upstream toolkit or package pins are present.

- Check the imported avatar and actual clip sub-assets before building a controller. Verify bone mapping, scale, rest pose, clip ranges, loop settings and retargeting against the intended character.
- Root motion is a per-clip/per-axis choice. Specify which system applies translation, rotation and gravity; avoid applying an already-integrated animation delta as a velocity or adding a jump's vertical displacement twice.
- Give blend-tree coordinates meaningful measured speed/turn units. Test the authored range, transitions, interruption and return to idle; diagnose foot sliding against clip motion and controller speed.
- Inspect layer order, weights, masks and additive reference poses. Prove the actual contribution on the affected bones rather than relying on a universal layer-priority shortcut.
- Constraint order and hierarchy affect the result. Solve dependent body/aim/hand targets in a deliberate order, clamp practical target ranges and fade weights where necessary. Avoid rebuilding a rig each frame.
- Preserve avatar, prefab and clip references when changing import settings. Scope reimports and retain a clean way to reproduce the setup.
- For Timeline, verify track bindings, signals/markers, interruption and restoration of normal animation/camera authority. Editor scrubbing alone does not verify runtime notifications.

Verify the same clips on representative rigs, locomotion contact, extreme aim targets, transition interruption, pause and pooled reuse. Capture visual evidence and measured drift/contact errors where tooling permits.

Reference: installed [Animation Rigging](https://docs.unity3d.com/Packages/com.unity.animation.rigging@1.3/manual/index.html) documentation; choose the installed package version.
