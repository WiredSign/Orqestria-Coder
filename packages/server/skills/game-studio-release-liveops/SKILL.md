---
name: game-studio-release-liveops
description: Use when preparing game release checklists, platform certification readiness, localization string tables, day-one patches, player patch notes, or post-launch liveops and seasonal operations.
source: https://github.com/Donchitos/Claude-Code-Game-Studios/blob/05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418/.claude/skills/release-checklist/SKILL.md
license: MIT
---
# Game Release, Certification & Live-Ops

Release engineers, architects, designers, and multiplayer specialists prepare builds for store submission, platform certification, localization, hotfix recovery, and post-launch live operations. Never claim platform certification approval or live telemetry stability without running the actual build and verification checks.

Read [Release, Certification & Live-Ops Guide](references/release-certification-liveops.md) for cross-department release gates, platform certification checklists, localization string-table rules, hotfix protocols, and seasonal live-ops planning.

## Launch, Certification & Live-Ops
1. **Cross-Department Release Gate**: Verify code freeze, clean release-mode builds across target platforms, stripped debug/cheat symbols, deterministic version/build numbers, save-file forward/backward compatibility, crash reporting, and verified rollback artifacts before submission.
2. **Platform Certification Readiness (Steam / Console / Mobile / Web)**: Check controller disconnect handling, user profile/account sign-out recovery, suspend/resume lifecycle, cloud-save conflict resolution, achievement/trophy idempotency, age/content disclosures, and offline degradation.
3. **Game Localization Pipeline**: Extract all player-facing UI, dialogue, tutorial, item, and error strings into structured localization tables (`key`, context comment, parameter placeholders). Account for 30–40% text expansion (German/Hungarian vs English), plural/gender forms, font glyph coverage, and locale-safe number/date formatting.
4. **Hotfix, Day-One Patch & Patch Notes**: Bound emergency hotfixes to minimal, reversible changes with save-compatibility verification and smoke tests. Author player-facing patch notes grouped by Highlights, Gameplay/Balance (with design intent), Bug Fixes, and Known Issues.
5. **Post-Launch Live-Ops & Seasonal Cadence**: Separate data-driven remote config/event toggles from binary client updates. Monitor economy inflation/sinks, crash-free session rates, matchmaking health, and seasonal content rotation with explicit kill-switches for unstable events.

Modified for Orqestria: synthesized Claude Code Game Studios' release-checklist, launch-checklist, patch-notes, hotfix, localize, and live-ops workflows into a role-scoped skill. See [UPSTREAM.md](UPSTREAM.md) and [MIT](LICENSE).
