#set document(title: "Research brief")
#set page(paper: "a4", margin: 23mm, numbering: "1")
#set text(font: "Libertinus Serif", size: 11pt)
#set par(justify: true, leading: 0.65em)
#show heading: set text(font: "Source Sans 3", fill: rgb("#163047"))
= Research brief
#text(font: "Source Sans 3", size: 12pt)[Question, evidence and limitations]
#v(7mm)
== Executive abstract
Summarize the question, the evidence inspected and what follows from it. This is a layout demonstration; replace the prose with cited research.
#outline()
#pagebreak()
== Method
#columns(2, gutter: 9mm)[
  Define the population, period, inclusion criteria and measurement method. Keep observed results separate from assumptions and recommendations.
  #colbreak()
  Explain missing data and the practical limits of the analysis. Figures and tables should state their units, sample size and source.
]
#v(8mm)
== Findings
#table(columns: (1fr, 2fr), inset: 4mm,
  table.header([*Question*], [*Evidence required*]),
  [What changed?], [A comparable series with a defined period.],
  [Why did it change?], [Evidence that distinguishes competing explanations.],
  [What should happen next?], [An action with an owner and observable acceptance criteria.],
)
#pagebreak()
== Limitations and sources
List the actual sources, dates and limitations. Do not fabricate citations or fill missing evidence with plausible-sounding text.
#text(size: 10pt)[Magyar: mérési eredmények, ő és ű. Deutsch: Größen und Änderungen.]
