# Source and modifications

Source: https://github.com/Donchitos/Claude-Code-Game-Studios
Pinned commit: 05ad7c8a5b8aa2aa86bbd3439ae7cf7295cac418
Original author: Donchitos
License: MIT (see [LICENSE](LICENSE))

## Upstream components synthesized
- `.claude/docs/run-and-observe.md`
- `.claude/skills/story-test/SKILL.md`
- `.claude/skills/smoke-test/SKILL.md`
- `.claude/skills/flaky-test/SKILL.md`
- `.claude/skills/security-audit/SKILL.md`
- `.claude/skills/regression-check/SKILL.md`

## Orqestria adaptations
- Synthesized the Run-and-Observe visual verification protocol, 5-category story testing, smoke/soak stability checks, flaky test root-cause analysis, and game security/anti-tamper auditing into a role-scoped skill for **Vega**, **Max**, **Jett**, **Lumi**, **Soren**, **Niko**, and **Riff**.
- Added explicit honesty rules when a headless CI/container environment lacks a display server or GPU, while keeping the full engine capture commands in `references/run-and-observe-and-security.md`.
