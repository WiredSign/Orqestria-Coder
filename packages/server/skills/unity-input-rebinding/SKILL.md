---
name: unity-input-rebinding
description: "Use when implementing Unity Input System action maps, device schemes, interactive rebinding, composite bindings or persistent control settings."
license: MIT
metadata:
  source: https://github.com/nice-wolf-studio/unity-claude-skills/blob/a149d3e995420432f52b0899092daa4b069f441f/skills/unity-input-correctness/SKILL.md
  adaptation: Condensed and scoped for Orqestria; external helper dependencies removed.
---

# Input Actions and Rebinding

Inspect the installed Input System version, action assets, PlayerInput setup and update mode. Keep keyboard, gamepad, touch and local-player ownership consistent with the project.

- Distinguish a physical press edge, held state and an interaction completing: `WasPressedThisFrame`, `IsPressed` and `performed`/`triggered` answer different questions. Hold/Tap interactions can change completion timing. Buffer one-shot intent if physics consumes it later.
- Make Gameplay/UI/Vehicle map transitions explicit. Preserve shared Pause/Cancel actions and clear stale held input on focus loss, disable or device disconnect.
- Rebinding is a transaction: remember enabled state, disable the target action, bind the selected device group/part, provide explicit cancel/timeout, then restore the previous state on completion, cancellation and screen destruction. Dispose the operation, including error paths.
- Rebind composite parts individually; do not capture a new path on the composite root. Define duplicate-binding policy and prevent navigation input from accidentally becoming the new binding.
- Persist binding overrides with the installed package's supported JSON APIs, validate data, restore after the action asset exists and provide reset-to-default. Refresh displayed binding labels after scheme or override changes.
- With local multiplayer, use the player's own action asset/device pairing; a shared global action reference can route another player's input.

Verify press versus hold, cancellation, composite direction, duplicate handling, reload/reset, device reconnect and switching maps while an action is held. Use InputTestFixture when installed; distinguish simulated-input tests from real-device checks.

Versioned reference: [Input bindings](https://docs.unity3d.com/Packages/com.unity.inputsystem@1.17/manual/ActionBindings.html). Match the documentation to the installed package.
