# Release Readiness, Platform Certification, Localization & Live-Ops Reference

Adapted from `Donchitos/Claude-Code-Game-Studios` (`05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418`, MIT License).

## 1. Cross-Department Release Gate Checklist
- **Engineering & Build**: Release configuration built cleanly from CI/reproducible scripts; debug consoles/cheats disabled; symbols archived for crash symbolication; zero blocker/critical defects open.
- **Save & Migration Safety**: Existing player saves from the previous shipping version load without data loss; save schema version bumped with an automated migration test.
- **Performance & Soak**: Target frame-rate and memory ceilings verified on minimum-spec profile; 30+ minute soak test completed without crashes or memory growth.
- **Audio & Visual Polish**: All placeholder/debug textures, pink missing-shader materials, and unmixed test audio clips replaced; master/music/SFX/voice volume buses functional.

## 2. Platform Certification Readiness (TRC / TCR / Lotcheck / Steam Deck)
- **Controller & Input Lifecycle**: Unplugging the active controller during gameplay pauses the game and displays a reconnect prompt; button glyphs match the active controller family.
- **Suspend, Resume & Focus Loss**: Alt-Tab, OS sleep, or console suspend pauses audio and simulation cleanly and restores rendering/network state on resume.
- **Storage & Cloud Saves**: Graceful handling of full disk/quota errors, corrupted save slots, and cloud-save timestamp conflicts without freezing or losing progress.
- **Achievements & Rich Presence**: Achievement/trophy unlocks are idempotent and re-sync if earned while offline.

## 3. Game Localization Pipeline Rules
1. **Zero Hardcoded Player Text**: Move all UI labels, tooltips, dialogue lines, item names, and system prompts into key-indexed localization tables (`ui_hud_stamina_low`, `dlg_blacksmith_intro_01`).
2. **Variable Interpolation & Grammar**: Use named placeholders (`{player_name}`, `{damage_amount}`) instead of string concatenation (`"Deals " + dmg + " damage"`) so word order can change per language.
3. **Layout Expansion & Font Coverage**: Test UI containers with +35% text expansion (German/Hungarian) and verify font atlases include all accented/diacritic glyphs (`ő`, `ű`, `ä`, `ö`, `ü`, `ß`).

## 4. Emergency Hotfix & Patch Notes Template
- **Hotfix Protocol**: Branch from the exact shipping tag -> reproduce with a failing test -> apply the smallest surgical fix -> verify save compatibility + smoke test -> publish player-facing patch notes.
- **Player Patch Notes Structure**:
  - **Build / Version & Date**
  - **Highlights** (1–3 headline improvements)
  - **Gameplay & Balance Changes** (*What changed* + *Developer note explaining why*)
  - **Bug Fixes & Stability** (grouped by Combat, UI/Controls, World/Progression, Multiplayer, Audio/Visual)
  - **Known Issues & Workarounds**
