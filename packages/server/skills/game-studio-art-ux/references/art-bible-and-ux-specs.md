# Art Bible, Asset Pipeline Budgets & Game UX Reference

Adapted from `Donchitos/Claude-Code-Game-Studios` (`05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418`, MIT License).

## 1. Art Bible Structure
1. **Visual Pillars & Camera Contract**: Camera angle, FOV/ortho scale, distance to player, and screen-space silhouette size of the protagonist and primary threats.
2. **Value, Contrast & Color Script**:
   - *Gameplay Foreground (Player, Enemies, Projectiles, Interactables)*: Highest contrast, crisp silhouettes, reserved signal hues.
   - *Walkable Midground / Arena*: Mid-value range, controlled texture frequency so telegraphs remain unmistakable.
   - *Background / Vista*: Reduced contrast and atmospheric depth; zero false-positive interactable shapes.
3. **Shader, Lighting & VFX Direction**: Allowed shader passes, dynamic light caps, particle overdraw budget, and hit-stop/flash intensity limits.

## 2. Asset Pipeline Budget Table Template

| Asset Category | Max Tris (LOD0 / LOD1 / LOD2) | Texture Maps & Max Resolution | Max Bones / Draw Calls | Pivot & Scale Convention |
| :--- | :--- | :--- | :--- | :--- |
| **Hero / Player** | `15k / 7.5k / 3k` (3D) or `Atlas 2048` (2D) | Albedo, Normal, ORM (`2048x2048`) | `<= 65 bones`, `<= 2 materials` | Feet at `(0,0,0)`, `+Z` or `+X` forward, `1 unit = 1m` |
| **Standard Enemy** | `6k / 3k / 1.2k` | Packed Atlas (`1024x1024`) | `<= 35 bones`, `1 material` | Root at ground contact |
| **Environment Prop** | `2k / 800 / 250` | Trim Sheet / Shared Atlas | Static batch / GPU instanced | Grid-snapped modular origin |
| **Combat VFX** | `<= 150 particles/burst` | Shared VFX Atlas (`1024x1024`) | Alpha overdraw `<= 2x` screen area | Pooled emitter root |

## 3. Game HUD & Menu UX Specification Checklist
- **Screen Regions & Safe Zones**: Respect 5% title-safe / 3.5% action-safe margins and ultrawide (`21:9`) / Steam Deck (`16:10`) aspect ratios.
- **State Matrix for Every UI Widget**: `Hidden`, `Intro`, `Idle`, `Focused/Hovered`, `Pressed`, `Disabled (with reason)`, `Value-Changed Pulse`, `Critical/Low Warning`, `Outro`.
- **Gamepad / Keyboard / Mouse / Touch Parity**:
  - Explicit 2D focus graph (Up/Down/Left/Right neighbors) with zero dead-end focus traps.
  - Instant button glyph swapping when input switches between Xbox/PlayStation/Switch controller and Keyboard/Mouse.
  - Back/Cancel (`B` / `Circle` / `Escape`) behavior defined on every screen and modal.

## 4. Game Accessibility Verification Checklist
- **Visual**: Colorblind-safe telegraphing (shape + icon + motion, never red/green alone); minimum readable UI text size (`>= 24px` at 1080p for HUD, `>= 28px` for subtitles); optional high-contrast HUD plates.
- **Motor / Input**: Full action remapping without hardcoded key checks; hold-to-toggle alternatives for sprint/aim/crouch/QTEs; adjustable stick deadzones and camera sensitivity.
- **Photosensitivity & Comfort**: Toggles/sliders for screen shake, motion blur, chromatic aberration, and full-screen hit flashes.
- **Audio & Subtitles**: Speaker-labeled subtitles with background opacity control; visual directional indicators for off-screen threats and critical audio cues.
