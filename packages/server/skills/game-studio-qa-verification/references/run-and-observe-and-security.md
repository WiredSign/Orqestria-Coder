# Run-and-Observe Protocol, Story Testing & Game Security Reference

Adapted from `Donchitos/Claude-Code-Game-Studios` (`05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418`, MIT License).

## 1. Engine-Specific Run-and-Observe Capture Patterns

> **"A parse check is not a run, and a story nobody looked at does not close."**

1. **Godot 4**:
   - Headless syntax/import check first: `godot --headless --quit`
   - Windowed target-scene capture: `godot --path . res://scenes/target_scene.tscn --write-movie /tmp/observe_frame.png --fixed-fps 60 --quit-after 120`
   - Inspect `/tmp/observe_frame_*.png` for layout, shader compilation, sprite alignment, and console errors, then remove `/tmp/observe_frame_*.png`.
2. **Unity 6 / Unity LTS**:
   - Run EditMode and PlayMode tests via Unity Test Framework (`-runTests -testPlatform PlayMode`).
   - Use a lightweight PlayMode capture test or debug argument that loads the target scene, steps `N` frames, calls `ScreenCapture.CaptureScreenshot`, and asserts zero `LogType.Error` / `LogType.Exception` entries.
3. **Unreal Engine 5**:
   - Run Functional Tests via Unreal Automation Tool (`-ExecCmds="Automation RunTests Project.Functional.*; Quit"`).
   - Capture verification frames via `AutomationScreenshot` or `HighResShot` in a windowed test map.
4. **Web / HTML5 / Canvas / WebGL (Phaser, Three.js, Babylon.js, PlayCanvas)**:
   - Launch the local dev/preview server, open the target scene URL with a headless/windowed browser, assert zero `pageerror` / WebGL context-loss errors, advance the deterministic game tick, and inspect a screenshot of the canvas.

## 2. Five-Category Story Test Matrix

| Category | What It Verifies | Required Method |
| :--- | :--- | :--- |
| **1. Logic & Math** | Damage formulas, economy sources/sinks, cooldowns, state transitions, loot tables | Deterministic unit tests with seeded RNG and boundary values (`0`, `max`, negative, overflow) |
| **2. Integration** | Event bus wiring, save/load round-trips, inventory-to-combat stat application | Multi-system integration test in engine test runner |
| **3. Visual & Feel** | Camera framing, animations, hit-stop, VFX readability, lighting/shader output | Run-and-Observe windowed launch + frame capture inspection |
| **4. UI & Input** | HUD layout across aspect ratios (`16:9`, `16:10`, `21:9`), gamepad focus graph, remapping | Interactive state traversal + screenshot inspection |
| **5. Config & Data** | Entity Registry IDs, prefab/resource references, localization keys | Automated schema/asset-reference validator |

## 3. Flaky Game Test Root Causes & Fixes
- **Frame-rate / delta-time dependence**: Replace wall-clock `sleep` waits with fixed simulation ticks (`PhysicsServer`, `Time.captureFramerate`, deterministic step functions).
- **Unseeded randomness**: Inject an explicit `SeededRandom` instance into loot, AI utility, and procedural generation under test.
- **Static / singleton bleed**: Reset autoloads, static event buses, and object pools between test cases.
- **Async asset loading races**: Await explicit load-completion signals before querying spawned scene nodes.

## 4. Game Security & Anti-Tamper Audit Checklist
- **Save & Local Storage**: Never use unsafe binary deserializers (`BinaryFormatter`, unvalidated `ResourceLoader` on untrusted user files, `eval`). Validate schema version, clamp numeric stats/currencies to legal bounds on load, and handle corrupted/truncated saves gracefully without crashing to desktop.
- **Multiplayer & Authority**: Never trust client-supplied damage, hit confirmation, item grants, currency changes, or teleport coordinates. Validate movement speed envelopes, fire-rate cooldowns, and inventory ownership on the authoritative server/host.
- **Build Hygiene**: Strip developer cheat consoles, debug overlays, and API secrets/tokens from release builds.
