---
name: document-poster-art
description: Use for PDF cover, poster, magazine-front and purposeful illustration design or critique. Includes concept, typography and conditional print handoff; ordinary report text, data charts and tables remain native Typst.
---

# Document poster art

Work as an editorial art director: give an idea visual form, rather than adding
decoration. Use the existing `document_studio` image and document operations.

## Read only the guidance the task needs

- Before a new editorial concept or substantial redesign, read
  [design principles](references/design-principles.md) through
  `document_studio {action:"help",topic:"editorial"}`. It defines the brief,
  creative exploration, three distinct directions and composition method.
- For editorial critique or print handoff, read
  [production and critique](references/production-and-critique.md) through
  `document_studio {action:"help",topic:"prepress"}`. It defines the four review
  lenses, evidence-based scoring and conditional production checks.
- For a small correction to an accepted design, preserve its direction and
  apply only the relevant checks. For a simple image request, let the image
  dominate the response; do not repeat a full design exercise.

These references are available through MCP even when the agent cannot read the
runtime's resource directory. Do not create another overlapping skill or repeat
their complete instructions in each tool call.

## Decide where art belongs

Before requesting images, sketch the page roles and their reader-facing purpose.
The user's brief decides the structure; do not impose a fixed page count or ratio.

| Page role | Treatment |
| --- | --- |
| Optional cover | A typographic focal point or one purposeful image; establish the subject and brand. A short memo may need no cover or image. |
| Purposeful illustration page | A visual explanation, scene, supplied product photo or section-opening image that contributes to the story; add a native caption and context. |
| Ordinary report, evidence or methodology page | Native paragraphs, tables and vector charts. Add a small relevant figure only when it explains something; do not turn the page into a poster. |
| Other justified use | Record the specific page and why poster treatment helps its reader, such as an explicitly requested photo essay or visual case study. This is a deliberate exception, not permission to decorate every page. |

Never default to one generated image per page. Even when images dominate a
requested publication, its titles, captions, data and source notes remain
selectable Typst text. Never generate factual chart values, axes, table cells or
report paragraphs inside a bitmap. Use `help(topic:"charts")` for data graphics.

## Shape the image brief

Translate the chosen concept into one focal subject, a palette and lighting/style
direction, and the image's actual placed shape. Keep essential features away from
trim/crop edges. Reuse the supplied topic, photos and brand references.

Reserve a plain band or side area for overlaid text, or put text in a separate
Typst panel if the supplied image has no quiet area. The image prompt should
request **no text, letters, numbers, labels, logos or watermarks**. Typeset the
real title and details afterward; place the supplied logo separately. Do not
invent brand marks or regenerate a factual product photo just to make it match.

Treat a generated scene as illustration, not evidence that an event, building or
product exists. The selected concept determines its visual treatment.

## Use the existing tools

- **Supplied photo or logo:** import unchanged with
  `asset {name, attachmentId}` or `asset {name, path}` inside the project.
- **New illustration:** request GPT image generation through
  `asset {name, generate:{prompt, shape, references}}`. PDF Studio uses the
  existing Images integration, which calls Codex's built-in `image_gen` through
  ChatGPT sign-in. It requires enabled, available Images; no Beatra account or
  separate API key is needed. The provider determines the available image model;
  this tool does not promise or select a particular GPT Image model version.
- **Reference-led illustration:** use the same generate route, with references
  ordered and explained in the prompt (subject first, then style/brand). Valid
  references are accessible image attachment IDs or allowed local paths. This
  generates a new image; it is not a guaranteed pixel-preserving edit operation.
- **Accepted artwork:** reuse its asset ID. Revise cropping, type or page layout
  in Typst first. Request another generation only if the artwork itself needs a
  change within the person's instructions. Do not regenerate every revision.

`shape` is `portrait`, `landscape` or `square`. Choose it for the placed image,
which may occupy only part of an A4 page. Request one asset at a time and inspect
its actual resolution before claiming print quality. If Images is unavailable,
keep supplied assets and native layout usable and report the limitation; do not
silently switch providers, create an account, or claim an image was generated.

For example, for a cover whose subject is an architectural courtyard:

```json
{"action":"asset","name":"cover.png","generate":{"prompt":"Editorial illustration of a fictional coastal courtyard. One sculptural stone arch as the focal subject, warm natural light, restrained sand and navy palette. Keep the top third quiet for a later headline and all essential features inside the crop. No text, letters, numbers, labels, logos or watermarks.","shape":"landscape"}}
```

Use the returned `assetId` in `render.assets` as
`{"images/hero.png":"<returned assetId>"}` and place
`#image("images/hero.png", width: 100%)` in the source. The `poster-report.typ`
example returned alongside this skill needs that asset path; it demonstrates a
cover, native data page and illustration page, not a required document structure.
`asset.generate` is not an idempotent operation: reuse successful asset IDs and
inspect an uncertain result before issuing another image request.

## Review and handoff

Render and inspect every actual PDF page, including ordinary data pages. Apply
the relevant critique lenses to that output, not just its source. Fix defects,
reuse accepted artwork, re-render and review the changed revision. Record concise
content and visual evidence in `deliver.review`; do not invent observations or
present a successful compile as a design or production certificate.

For substantial design work, return a short brief, three directions, the chosen
visual specification and its rationale, the requested artifact and the review's
open issues. For an existing design, lead with diagnosis and prioritized changes.
Keep the detailed specification useful: size, exact copy, grid, type scale,
colors, image treatment and variants. The production reference defines when
`deliver(stage:"draft")` is required and separates digital final from print-ready.
Do not add video, account registration or unrelated upsells to PDF work.

## Provenance

Adapted from `beatra-ai/ai-poster-maker-skill`, Poster Design Studio v0.2.6,
commit `f6d657f320e45b0d05bd0bd432d293f4b5fa7379` (MIT-0; see `LICENSE`).
Retained concepts: focal subject, hierarchy, reserved text space, crop resilience
and reference-led styling. Account/client/billing/video workflows are replaced
by the existing Orqestria tools and document-specific selection rules above.
The user's `design-editorial-posters` brief is consolidated into the two linked
references. Named designers are interpretive lenses, not verified quotations.
