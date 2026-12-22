---
name: game-studio-qa-verification
description: Use when verifying game features with the Run-and-Observe protocol, classifying gameplay tests, running smoke and soak stability checks, diagnosing flaky tests, or auditing save and network tamper resistance.
source: https://github.com/Donchitos/Claude-Code-Game-Studios/blob/05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418/.claude/docs/run-and-observe.md
license: MIT
---
# Game QA, Run-and-Observe & Anti-Tamper

Engineers and QA specialists verify every game change with both automated checks and runtime observation before marking work complete. A syntax/compile pass or headless parse check proves the build loads—never that gameplay, camera, UI layout, shaders, or physics behave as intended. Separate what was executed and observed from what remains untested when a display server or engine binary is unavailable.

Read [Run-and-Observe & Security Guide](references/run-and-observe-and-security.md) for engine-specific frame capture commands (Godot, Unity, Unreal, Web/Canvas), test category matrices, smoke/soak protocols, and security audit checklists.

## Run and Observe Protocol
1. **Launch Into the Target Scene**: After headless compile/unit checks pass, launch the game directly into the affected scene, level, or test harness in windowed/renderable mode whenever the runtime environment supports it.
2. **Drive the Changed State & Capture Frames**: Trigger the actual mechanic, UI state, shader/VFX, or encounter under test (via deterministic debug flags, test input scripts, or movie/screenshot flags) and capture representative frames (`--write-movie` in Godot, `ScreenCapture` in Unity, `HighResShot`/automation in Unreal, or Playwright/Canvas capture in Web games).
3. **Inspect Visual & Runtime Evidence**: Inspect captured frames and logs for UI clipping/overlap, missing textures/materials, broken silhouettes, off-center cameras, physics tunneling, NaN transforms, and console errors/warnings. Clean up temporary capture artifacts before committing.

## Story Test Classification, Smoke/Soak & Anti-Tamper
1. **Five-Category Test Coverage**: Classify and verify each change across: (a) **Logic/Math** (pure deterministic unit tests for damage, economy, inventory, state machines), (b) **Integration** (cross-system events, save/load round-trips), (c) **Visual/Feel** (Run-and-Observe frame inspection), (d) **UI/Input** (focus graph, resolution scaling, remapping), and (e) **Config/Data** (Entity Registry and asset reference integrity).
2. **Smoke, Soak & Flaky Test Discipline**: Run fast boot-to-gameplay smoke checks on every build; run multi-cycle scene-transition and spawn/despawn soak checks to catch memory/handle leaks; isolate flaky tests caused by unseeded RNG, frame-rate dependence, or async load races.
3. **Security & Anti-Tamper Audit**: Audit save files, config overrides, and network messages for tampering—validate bounds/checksums on load, never execute deserialized code, and enforce server/host authority over damage, cooldowns, movement speed, and currency deltas.

Modified for Orqestria: synthesized Claude Code Game Studios' Run-and-Observe protocol, story-test, smoke-test, flaky-test, and security-audit workflows into a role-scoped skill. See [UPSTREAM.md](UPSTREAM.md) and [MIT](LICENSE).
