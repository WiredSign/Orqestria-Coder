# Orqestria integration for Scroll-Craft

This document is model input. `scroll-craft` provides scroll-driven landing-page and homepage architecture: page grammars, visitor journey and feeling curves, dimensional hero layering, the `engine/scrollcraft.{js,css}` runtime, and multi-position scroll verification.

## 1. Project & stack adaptation

- **Respect the existing project stack:**
  - When building a standalone marketing site or prototype, copy `engine/scrollcraft.js` and `engine/scrollcraft.css` into a project-owned folder (never edit files inside the installed skill folder) and start from `references/template.html`.
  - When building inside an existing application (Next.js, React, Vue/Nuxt, Angular, SvelteKit, Astro, Laravel/Blade), apply the same grammar, journey, feeling curve, dimensional hero planes, CSS custom properties (`--sc-p`, `--sc-v`), and device choreography natively in the project's components or import `scrollcraft.{js,css}` where appropriate.
- **Never write into the skill directory:** Keep `BRIEF.md`, `FINGERPRINTS.md`, generated/encoded assets, and verification contact sheets inside the project workspace (or a scratch subfolder when running verification).

## 2. Asset & media routing

- **Supplied project assets first:** Real photography, product renders, SVGs, and footage already in the repository or provided by the user are first-class inputs and require no external API keys.
- **Orqestria media & image tools:** Check the tools actually connected in the current run. When image or video generation is needed and Orqestria's built-in image tool or `orqestria_media` MCP (Flow video, Gemini) is available, prefer those over external keys.
- **Optional `kie.mjs`:** Upstream `scripts/kie.mjs` requires `KIE_AI_API_KEY`. Only use it when the user has configured `KIE_AI_API_KEY` and authorized generation spend. Never ask the user to paste secret API keys into chat, and never fail a landing-page build solely because `KIE_AI_API_KEY` is unset.
- **Scrubbing video encode:** When using video scrubbing (`data-sc="scrub"`), encode with dense keyframes (`scripts/encode.sh`) and strip audio tracks so frame seeking remains responsive on desktop and mobile.

## 3. Verification in Orqestria

- Verify desktop (`1440×900`), mobile (`390×844`), and `prefers-reduced-motion: reduce` across multiple scroll positions, not just the top of the page.
- If `scripts/shoot.mjs` and Playwright/Chrome are available in the environment, capture the scroll contact sheet and inspect `sheet.png` visually for dead scroll, contrast on bright frames, and peak prominence.
- Report observed checks and remaining device limitations honestly; never claim real-device iOS/Android verification from headless screenshots alone.
