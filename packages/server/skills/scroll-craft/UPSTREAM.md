# Source and modifications

Source: https://github.com/nateherkai/scroll-craft
Subtree: plugins/nateherk-design/skills/scroll-craft
Pinned commit: 75d81f74e83692add18cd7a8a8e078b8a887a579
Imported for Orqestria on 2026-11-09.

Original author: Nate Herk (`nateherkai`). Original work licensed under MIT (see `LICENSE`).

Orqestria modifications:
- Compact `SKILL.md` entry point within Orqestria's dynamic prompt budget (`<= 5,000` characters).
- Full upstream `SKILL.md` preserved verbatim in `references/upstream-skill.md`.
- `references/orqestria.md` added for Orqestria workspace ownership, media/asset provider routing (supplied project assets, built-in image/media tools, or optional `KIE_AI_API_KEY`), and adaptation to both standalone HTML and framework-based landing pages/homepages.
- Three-language (English, Hungarian, German) catalog descriptions and assignments to Orqestria's landing-page, homepage, UI/UX and frontend agents (`Aria`, `Pixel`, `Clara`, `Mira`, `Prism`, `Vera`, `Ada`, `A11y`).

Rollback: remove `scroll-craft` from `packages/server/src/designSkills.ts`, `packages/server/skills/templates.json`, `packages/i18n/messages/skills/`, and delete `packages/server/skills/scroll-craft/` in a code revert. No database schema migration or destructive step is involved.
