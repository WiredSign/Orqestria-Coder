// Editable example, not a fixed template. Import images/hero.png with asset.
// Page plan: 1 cover establishes the theme; 2 native evidence; 3 illustration
// explains the architectural composition. All numbers are fictional examples.
#import "@preview/lilaq:0.3.0" as lq
#let ink = rgb("#163047")
#let accent = rgb("#A85434")
#let paper = rgb("#FAF8F3")
#let muted = rgb("#596D76")
#set document(title: "Tér és bizonyíték — szerkesztőségi mintariport", author: "Orqestria")
#set text(font: "Source Sans 3", size: 10.5pt, fill: ink, lang: "hu")
#set par(leading: 0.65em)
#set page(paper: "a4", margin: 19mm, fill: paper)
#let label(body) = text(size: 8pt, tracking: 1.3pt, weight: "semibold", body)
#let heading(body) = text(font: "Libertinus Serif", size: 35pt, body)

// Poster treatment is confined to this cover. The title is live PDF text.
#page(fill: ink, background: align(bottom,
  image("images/hero.png", width: 210mm, height: 150mm, fit: "cover")),
)[
  #set text(fill: white)
  #grid(columns: (1fr, auto), label[SZERKESZTŐSÉGI MINTARIPORT], label[01 / 03])
  #v(13mm)
  #text(font: "Libertinus Serif", size: 56pt)[Tér és \
  bizonyíték.]
  #v(5mm)
  #text(size: 15pt)[A képek megnyitják a történetet. \
  Az adatok adják a tartalmát.]
  #place(bottom, block(width: 100%, fill: ink, inset: 4mm)[
    #text(size: 8pt)[Demonstrációs kiadvány · A kép szemléltető illusztráció.]
  ])
]

// Ordinary report page: vector chart, native labels and table, no poster image.
#page[
  #grid(columns: (1fr, auto), label[ADATOK ÉS ÖSSZEFÜGGÉSEK], label[02 / 03])
  #v(10mm)
  #heading[A bizonyíték kapja \
  a főszerepet.]
  #v(4mm)
  Négy időszak, egy áttekinthető adatsor. A diagram és a táblázat azonos
  értékeket mutat; minden felirat és szám valódi PDF-szöveg.
  #v(7mm)
  #lq.diagram(width: 168mm, height: 62mm,
    xlabel: [Időszak], ylabel: [Szemléltető egység],
    xaxis: (ticks: (1, 2, 3, 4), subticks: none), yaxis: (lim: (0, 60)),
    lq.plot((1, 2, 3, 4), (20, 38, 31, 52), stroke: 1.5pt + accent),
  )
  #v(3mm)
  #text(size: 8pt, fill: muted)[Forrás: fiktív demonstrációs adatok; nem üzleti eredmények.]
  #v(6mm)
  #table(columns: (1fr, 1fr, 2fr), inset: 3mm,
    stroke: (top: none, left: none, right: none, bottom: 0.5pt + rgb("#CCD4D4")),
    table.header([*Időszak*], [*Érték*], [*Adatminőség*]),
    [1], [20], [Demonstráció], [2], [38], [Demonstráció],
    [3], [31], [Demonstráció], [4], [52], [Demonstráció],
  )
  #v(7mm)
  #grid(columns: (1fr, 1fr), gutter: 9mm,
    [*Ami megfigyelhető* \
     A példa második és harmadik időszaka között csökkenés látható.
     Az utolsó érték nagyobb az elsőnél.],
    [*Ami nem következik belőle* \
     A sor önmagában nem bizonyít ok-okozati kapcsolatot.
     Valós döntéshez ellenőrzött adat és módszertan szükséges.],
  )
]

// Purposeful illustration: the scene explains proportion, light and materials.
#page[
  #grid(columns: (1fr, auto), label[ILLUSZTRÁCIÓ / ÉPÍTÉSZETI KOMPOZÍCIÓ], label[03 / 03])
  #v(10mm)
  #heading[Amikor a kép \
  maga a magyarázat.]
  #v(6mm)
  #image("images/hero.png", width: 100%, height: 114mm, fit: "cover")
  #v(3mm)
  #text(size: 8pt, fill: muted)[Szemléltető kép. A mintához használt jelenet AI-illusztráció, nem dokumentált helyszín.]
  #v(7mm)
  #grid(columns: (1fr, 1fr), gutter: 10mm,
    [#label[01 / ARÁNY ÉS FÓKUSZ] \
     A hangsúlyos kőív szervezi a kompozíciót. A környező tér segít
     megérteni a tömegek viszonyát.],
    [#label[02 / FÉNY ÉS ANYAG] \
     A meleg fény és a víz tükröződése láthatóvá teszi az anyagok
     eltérő felületeit. A kép ezt a fogalmat szemlélteti.],
  )
  #v(9mm)
  #text(size: 9pt, fill: muted)[A külön képes oldal indoka: a kompozíció és az anyaghatás vizuális
  bemutatása. A riport adatai az előző oldalon maradnak összehasonlíthatók.]
]
