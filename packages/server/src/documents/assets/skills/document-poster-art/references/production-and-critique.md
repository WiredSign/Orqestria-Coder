# Production and four-lens critique

Separate a useful design judgment from a production claim. Apply the critique
lenses to editorial work; apply print requirements only to a print deliverable.
A digital-only report does not require paper, binding, a spine or a printer's ICC
profile. Mark non-applicable checks as such instead of inventing missing needs.

## Four perspectives, one evidence-based review

Use these as distinct thinking roles within the review. They do not require
launching four agents or claiming independent expert approval.

| Perspective | Inspect | Report |
| --- | --- | --- |
| Concept critic | Message accuracy, useful metaphor, originality and genre clichés | The specific mismatch or weak idea and a concrete conceptual correction |
| Typographer | Exact characters, accents, spacing, line rhythm, breaks and optical alignment | The location of each defect and the typographic adjustment |
| Reading/accessibility reviewer | Hierarchy, tone contrast, key information at small size and intended distance; 1/5/30-second reading priorities | What actually remains readable, what competes, and a correction; distinguish observed tests from estimates |
| Production checker | Applicable dimensions, source files, usage permissions, profiles and proofs | Verified inputs, unresolved requirements and the evidence still needed |

Inspect the rendered artifact, not only the source. Identify the page or element
for each finding and prioritize by effect on the reader. For a clean aspect, say
what was checked; do not fabricate an error to fill a role. Mark unavailable
thumbnail, grayscale, blur, color-vision or physical-distance tests **unverified**.
Visual impressions do not establish a measured contrast ratio or accessibility
conformance.

## Quality record

Use rows with **criterion | score 1–5 or unverified/N/A | observed evidence |
specific correction** for these six criteria:

- message accuracy;
- originality;
- typography;
- visual hierarchy;
- compositional coherence;
- fitness for the intended medium.

These are reasoned design judgments, not instrument measurements. Every score
needs actual evidence; do not assign a score before seeing the relevant output.
For every score below 3, specify and perform a concrete revision when possible,
then inspect again. A high average cannot offset a critical typo, unreadable key
information, unresolved usage permission or missing required production data.
Preserve these blockers explicitly, even when the overall composition is strong.

## Print-production branch

For requested print output, gather or verify the printer's actual requirements:

- Finished dimensions, orientation, stock/material, printer, run size and binding.
- Bleed and safe area from the printer, not a universal guessed millimeter value.
  A full book wrap needs exact page count, paper and binding specifications before
  spine width can be established. A front-only concept does not prove wrap fit.
- Requested CMYK/spot behavior, ICC profile, black construction, total ink
  coverage and overprint. A screen preview cannot verify these properties.
- Effective raster resolution at the placed/cropped print size, vector content,
  actual font embedding and the printer's required PDF/X variant or other output
  standard. Pixel dimensions divided by placed inches give effective PPI for
  that span; compare with the specified requirement, not a universal default.
- Exact spelling, URLs, dates, ISBN and publisher-required text when applicable;
  image/font provenance and permissions for the intended use. Missing text is
  not filled with plausible invented data.
- A physical proof where required, and the relevant mobile/thumbnail rendition.
  Record which proof was actually inspected, by whom and for which revision.

Do not assert a profile conversion, PDF/X conformance, ink limit, overprint state,
font-embedding audit or print-resolution pass without evidence from the actual
file and appropriate verification. PDF Studio's current renderer and `inspect`
show pages and extracted text; they do not perform this production preflight.
The bundled font licenses are available, but a rendered page alone is not an
embedding or usage-rights audit.

## Handoff state and the existing tool contract

- **Concept or unresolved critical defect:** use `deliver(stage:"draft")` and
  name the defect or missing input. A requested print deliverable with unresolved
  production requirements is a concept, not a print-ready file. Do not invent
  dimensions, certificates or permissions to advance its state.
- **Checked digital output:** after actual content and page review, use the
  existing final-delivery workflow. Explicitly describe the checked digital scope;
  unrelated print inputs do not block it.
- **Claimed print-ready output:** requires the complete applicable requirements
  above and revision-specific preflight/proof evidence. If the needed checks or
  tooling are unavailable, retain concept status and list the next required
  evidence. Do not imply the current tool supplies a print-certification feature.

`deliver(stage:"final")` records author review of an inspected revision. It is
not an independent sign-off, a PDF/X certificate or a substitute for printer
acceptance. Preserve review evidence in the normal content/visual review fields
and the handoff notes; separate confirmed properties from open questions.
