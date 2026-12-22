# PDF Studio resources

Third-party fonts and packages are unmodified and remain under their own licenses. `manifest.json` records their fetched URLs, versions and SHA-256 digests. Rendering uses only these local resources and never downloads a package or a font.

- Source Sans 3, Adobe: SIL Open Font License 1.1 (`fonts/SourceSans3-LICENSE.md`).
- Libertinus Serif: SIL Open Font License 1.1 (`fonts/Libertinus-OFL.txt`).
- DejaVu Sans Mono: Bitstream Vera / public domain additions (`fonts/DejaVu-LICENSE`).
- New Computer Modern Math: GUST Font License, as identified in the bundled font's own copyright metadata (`fonts/NewCM-GUST-LICENSE.txt`).
- CeTZ 0.3.4: LGPL-3.0-or-later. Its complete, replaceable Typst source and license are supplied under `packages/preview/cetz/0.3.4`. Orqestria calls that library without modifying it.
- Lilaq 0.3.0, Fletcher 0.5.7 and their dependencies: see each package's `typst.toml` and included license. Full sources are retained in `packages/preview`.
- Typst WebAssembly / typst.ts 0.7.0 and PDF.js 6.4.299: Apache-2.0, distributed as separate npm resources with their license files.

The examples in `examples/` are Orqestria-authored starting points. Their numbers are explicitly fictional demonstrations. They do not constrain the document layout.

`skills/document-poster-art/SKILL.md` adapts the composition and routing concepts
from [Beatra Poster Design Studio v0.2.6](https://github.com/beatra-ai/ai-poster-maker-skill/tree/f6d657f320e45b0d05bd0bd432d293f4b5fa7379),
commit `f6d657f320e45b0d05bd0bd432d293f4b5fa7379`, under MIT-0. Its original license
is supplied alongside the adapted skill. The adaptation limits poster treatment
to purposeful document pages and uses Orqestria's existing image tools. It does
not include Beatra's client code, account operations, billing or video workflows.
The linked editorial-design and production/critique references consolidate the
user-supplied `design-editorial-posters` brief. Designer names are interpretive
lenses, not quoted or independently verified historical rules. These additions
are separate from the upstream Beatra material and retain the existing skill's
image and document operations.

Research informed the architecture: Typst supplies freeform composition; beautiful-pdf-mcp inspired page-level previews; ai-pdf-builder informed the brand profile workflow. No code from kimi-skills is redistributed. Marp is not needed for this document engine. The previously suggested vladkens/macaw repository could not be verified and is not a dependency.
