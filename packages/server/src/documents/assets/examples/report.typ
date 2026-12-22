// Fictional demonstration data. Replace with the user's verified data and source.
#import "@preview/lilaq:0.3.0" as lq
#set document(title: "Quarterly perspective")
#set page(paper: "a4", margin: (x: 20mm, y: 19mm), numbering: "01")
#set text(font: "Source Sans 3", size: 10.5pt, fill: rgb("#163047"))
#set par(leading: 0.65em)
#show heading.where(level: 1): set text(size: 28pt, weight: "bold")
#text(size: 9pt, tracking: 1.5pt, fill: rgb("#00877E"))[ANALYTICAL REPORT / DEMONSTRATION]
= Quarterly perspective
#text(size: 15pt)[Clear decisions begin with legible evidence.]
#v(8mm)
#grid(columns: (1fr, 1fr, 1fr), gutter: 5mm,
  block(fill: rgb("#EAF5F2"), inset: 5mm, width: 100%, height: 25mm)[#text(size: 26pt, weight: "bold")[42] \
Illustrative index],
  block(fill: rgb("#EEF2F6"), inset: 5mm, width: 100%, height: 25mm)[#text(size: 26pt, weight: "bold")[73] \
Sample observations],
  block(fill: rgb("#F5F1E9"), inset: 5mm, width: 100%, height: 25mm)[#text(size: 26pt, weight: "bold")[4] \
Reporting periods],
)
#v(7mm)
== A visible pattern
#lq.diagram(width: 170mm, height: 65mm,
  xlabel: [Period], ylabel: [Illustrative units],
  xaxis: (ticks: (1, 2, 3, 4), subticks: none), yaxis: (lim: (0, 60)),
  lq.plot((1, 2, 3, 4), (20, 38, 31, 52), stroke: 1.2pt + rgb("#00877E"), label: [Example series]),
)
#text(size: 8pt, fill: rgb("#536776"))[Source: explicitly fictional demonstration data; not a business result.]
#v(6mm)
#columns(2, gutter: 8mm)[
  *Interpretation* \
  Describe what the supplied series actually supports. Explain uncertainty and separate observations from proposed actions.
  #colbreak()
  *Next decision* \
  State the action, its owner and the evidence needed to decide. Avoid claims that the data cannot establish.
]
#pagebreak()
= Evidence and context
#table(columns: (1fr, 1fr, 2fr), inset: 4mm, stroke: (bottom: 0.5pt + rgb("#D9E2E7")),
  table.header([*Period*], [*Units*], [*Source*]),
  [1], [20], [Demonstration], [2], [38], [Demonstration],
  [3], [31], [Demonstration], [4], [52], [Demonstration],
)
#v(8mm)
== Reading the report
Keep narrative close to its evidence. Give every chart a meaningful label, readable units and a source. Use this freeform source as a starting point and change the composition to match the request.
#v(8mm)
#block(inset: 6mm, fill: rgb("#EAF5F2"), width: 100%)[
  *Language check* \
  English: quarterly overview. \
  Magyar: Árvíztűrő tükörfúrógép; áttekintés és eredmények. \
  Deutsch: Überblick, Größe und zuverlässige Prüfung.
]
