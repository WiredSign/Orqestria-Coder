---
name: scroll-craft
description: Use when designing, building or reviewing scroll-driven landing pages, homepages (főoldal / Startseite), scrollytelling experiences, dimensional layered heroes or interactive brand and product launches. Plans page grammar, visitor journey, feeling curve, emotional peak, 4+ scroll device families, bespoke signature move and desktop/mobile/reduced-motion verification.
source: https://github.com/nateherkai/scroll-craft/tree/75d81f74e83692add18cd7a8a8e078b8a887a579/plugins/nateherk-design/skills/scroll-craft
license: MIT
---
# Scroll-Craft for Orqestria

Modified for Orqestria from [nateherkai/scroll-craft](https://github.com/nateherkai/scroll-craft). Licensed under [MIT](LICENSE) ([UPSTREAM.md](UPSTREAM.md)). Resolve relative paths from `packages/server/skills/scroll-craft/`. Write outputs in the project workspace, never in the skill folder.

Treat scroll as a timeline: wheel or touch drag is a scrubber, the page is a choreographed sequence with semantic HTML on top, and each section changes behavior purposefully.

## 1. Reference Routing (Read Before Building)

1. **[orqestria.md](references/orqestria.md)** — Stack adaptation (HTML vs React/Vue/Angular/Next.js), asset routing (project assets, Orqestria media tools, optional `KIE_AI_API_KEY`), and workspace rules.
2. **[upstream-skill.md](references/upstream-skill.md)** — Full 5-step workflow, brief (`BRIEF.md`), and output contract.
3. **[uniqueness.md](references/uniqueness.md)** — The 8 grammars (`filmic-one-shot`, `editorial-broadsheet`, `bento-dossier`, `horizontal-gallery`, `scrollytelling-essay`, `product-dissection`, `working-surface`, `worldflight`), aesthetic families, signature move, and 4/6 fingerprint gate (`templates/FINGERPRINTS.md`).
4. **[feel.md](references/feel.md)** — Stage-by-stage **feeling curve**, one engineered **emotional peak** (preceded by quieter contrast, largest scroll span), authored silence vs dead scroll, and feel-check diff.
5. **[hero-depth.md](references/hero-depth.md)** — Dimensional hero planes (background, subject, foreground, atmosphere) with alpha cutouts, contact anchors, typography between planes, and mobile layout.
6. **[devices.md](references/devices.md)** & **[taste.md](references/taste.md)** — Device families (`scrub`, `pin`, `reveal`, `pan`, `parallax`, `kinetic`, `pointer`, `counter`, `compare`) and typography, spacing, contrast, and token rules.
7. **[worlds.md](references/worlds.md)**, **[worldflight.md](references/worldflight.md)**, **[assets.md](references/assets.md)**, **[approved-collection.md](references/approved-collection.md)** & **[verify.md](references/verify.md)** — Art worlds, 3D assertions (`scripts/worldflight-assert.mjs`), encoding (`scripts/encode.sh`), and contact sheets (`scripts/shoot.mjs`).

## 2. Core Spine & Hard Rules

1. **Brief, Journey & Feeling Curve:** Plan the 4–7 beat journey (`Recognition -> Tension -> Turn -> Substance -> Range -> Commitment`), act-by-act **feeling curve** (no adjacent acts share an emotion), and **one engineered peak**.
2. **Grammar & Devices:** Pick 1 of the 8 grammars in `references/uniqueness.md` (clear 4/6 in `FINGERPRINTS.md`). Use **4+ distinct device families**, **never repeat a family twice in a row**, max 2 video `scrub` acts, and **one bespoke signature move**.
3. **Dimensional Hero & Grounded Art:** Default to multi-plane layered heroes (`references/hero-depth.md`) and grounded imagery (`references/worlds.md`); ban unrequested low-poly clay dioramas.
4. **Semantic HTML & Motion Engine:** Keep copy in real HTML (`<h1>`, `<p>`, landmarks). Drive motion via `engine/scrollcraft.js` + `engine/scrollcraft.css` (`data-sc-*`, `--sc-p`) or framework equivalents (`transform`, `opacity`, `clip-path`).
5. **Ship-Blocker Bans:** No `"Scroll to explore"` cues, bouncing arrows, mouse icons, or `01 / 06` counters; max 1 eyebrow per 3 sections; no centered copy in every act; no invented metrics; verify desktop, mobile (`390×844`), and `prefers-reduced-motion: reduce`.
