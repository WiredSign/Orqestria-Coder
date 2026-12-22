# Source and modifications

Source: https://github.com/Donchitos/Claude-Code-Game-Studios
Pinned commit: 05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418
Original author: Donchitos
License: MIT (see [LICENSE](LICENSE))

## Upstream components synthesized
- `.claude/skills/generate-control-manifest/SKILL.md`
- `.claude/skills/create-architecture/SKILL.md`
- `.claude/skills/create-adr/SKILL.md`
- `.claude/skills/adopt/SKILL.md`
- `.claude/skills/reverse-spec/SKILL.md`
- `.claude/skills/vertical-slice/SKILL.md`
- `.claude/docs/director-gates.md`

## Orqestria adaptations
- Synthesized the architecture, ADR, Control Manifest, brownfield adoption, and vertical-slice workflows into a role-scoped skill for **Max** (Lead Game Architect), **Jett** (Gameplay & Physics), **Soren** (Worldbuilding, Level & AI), **Niko** (Multiplayer & Netcode), **Vega** (Performance & Build Pipeline), and **Riff** (Game Audio).
- Replaced Claude Code session-specific file paths with engine-agnostic architectural rules and reference templates in `references/adr-and-control-manifest.md`.
