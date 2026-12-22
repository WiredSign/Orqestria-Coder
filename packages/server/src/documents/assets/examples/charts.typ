#import "@preview/cetz:0.3.4": canvas, draw
#import "@preview/fletcher:0.5.7" as f
#set text(font: "Source Sans 3", size: 11pt)
#set page(paper: "a4", margin: 22mm)
= Vector infographics
#canvas({
  import draw: *
  for (i, value) in (20, 40, 60).enumerate() {
    rect((0, -i * 1.3), (value / 10, -i * 1.3 - 0.7), fill: rgb("#00A89B"), stroke: none)
    content((value / 10 + 0.3, -i * 1.3 - 0.35), str(value), anchor: "west")
  }
})
Sample values: 20, 40, 60. Demonstration data only.
#v(12mm)
== From evidence to decision
#f.diagram(node-stroke: 0.7pt + rgb("#163047"), spacing: (17mm, 12mm),
  f.node((0, 0), [Evidence]),
  f.node((1, 0), [Analysis]),
  f.node((2, 0), [Decision]),
  f.edge((0, 0), (1, 0), "->"),
  f.edge((1, 0), (2, 0), "->"),
)
