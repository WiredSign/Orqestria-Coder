# Source and modifications

Source: https://github.com/Donchitos/Claude-Code-Game-Studios
Pinned commit: 05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418
Original author: Donchitos
License: MIT (see [LICENSE](LICENSE))

## Upstream components synthesized
- `.claude/skills/design-systems/SKILL.md`
- `.claude/skills/create-gdd/SKILL.md`
- `.claude/skills/brainstorm/SKILL.md`
- `.claude/skills/propagate-change/SKILL.md`
- `.claude/skills/validate-entity-registry/SKILL.md`
- `.claude/rules/ proportional-rigor.md` and `.claude/rules/design-bible.md`

## Orqestria adaptations
- Condensed the slash-command workflows into a role-scoped skill for **Tessa** (Game Designer & Balancing Specialist), **Max** (Lead Game Architect), **Jett** (Gameplay & Physics Programmer), and **Soren** (Worldbuilding, Level Design, AI & Navigation).
- Removed Claude Code plugin/session globals and slash-command arguments (`$ARGUMENTS`) in favor of Orqestria's phase-scoped workflow artifacts and proportional rigor tiers (`minimal`, `standard`, `full`).
- Extracted detailed templates and checklists into `references/gdd-and-system-templates.md` so `SKILL.md` remains well within the mandatory/dynamic prompt budget.
