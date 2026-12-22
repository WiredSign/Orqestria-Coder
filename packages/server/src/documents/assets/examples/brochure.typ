// Editorial brochure example. Add photos with asset and #image, then compose freely.
#set document(title: "Perspective — an editorial brochure")
#set text(font: "Source Sans 3", size: 11pt, fill: rgb("#163047"))
#set par(leading: 0.7em)
#set page(paper: "a4", margin: 20mm)
#text(size: 10pt, tracking: 2pt)[STUDIO / COLLECTION 01]
#v(16mm)
#text(font: "Libertinus Serif", size: 62pt)[A new \
perspective.]
#v(10mm)
#rect(width: 100%, height: 82mm, fill: gradient.linear(rgb("#163047"), rgb("#00A89B")), stroke: none,
  align(center + horizon, text(size: 58pt, fill: white)[01]))
#v(8mm)
#grid(columns: (2fr, 1fr), gutter: 12mm,
  [#text(size: 17pt)[A clear story. \
  A distinctive visual language.]],
  [Editorial layout demonstration. Replace this artwork with the supplied photograph or a generated illustration.],
)
#pagebreak()
#text(size: 10pt, tracking: 1pt, fill: rgb("#00877E"))[THE APPROACH]
#v(7mm)
#text(font: "Libertinus Serif", size: 36pt)[Space for the details \
that matter.]
#v(10mm)
#grid(columns: (1fr, 1fr), gutter: 10mm,
  block(fill: rgb("#EEF2F6"), inset: 7mm)[*01 / Purpose* \
    Build the brochure around the reader's question. Use specific benefits and grounded claims.],
  block(fill: rgb("#EAF5F2"), inset: 7mm)[*02 / Evidence* \
    Preserve the supplied logo and photography. Use diagrams when they explain relationships.],
)
#v(14mm)
#text(size: 20pt)[“Good composition gives the content room to breathe.”]
#v(10mm)
#columns(2, gutter: 10mm)[
  A brochure can combine large photographs, short sections, technical details and an explicit next step. The source is fully editable; the agent can introduce new page arrangements.
  #colbreak()
  Match colors, type and imagery to the brand. Inspect the final PDF at page level before delivery. Intentional whitespace is part of the design.
]
