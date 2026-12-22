#let brand = json("brand.json")
#let ink = rgb(brand.primary)
#let accent = rgb(brand.accent)
#set document(title: "Tér a jó ötleteknek — PDF Stúdió", author: "Orqestria")
#set page(paper: "a4", margin: (x: 19mm, top: 17mm, bottom: 17mm), fill: rgb("#FAF8F3"))
#set text(font: brand.bodyFont, size: 10.5pt, fill: ink, lang: "hu")
#set par(leading: 0.65em)
#let label(body) = text(size: 8pt, tracking: 1.5pt, fill: accent, weight: "semibold", body)
#let title(body) = text(font: brand.headingFont, size: 52pt, body)
#grid(columns: (1fr, auto), label[PDF STÚDIÓ / MINTAKIADVÁNY], label[01 — 2026])
#v(7mm)
#line(length: 100%, stroke: 0.6pt + rgb("#C4CDC8"))
#v(8mm)
#title[Tér a jó \
ötleteknek.]
#v(4mm)
#text(size: 16pt)[Képekből, gondolatokból, adatokból — \
egységes vizuális történet.]
#v(7mm)
#image("hero.png", width: 100%, height: 78mm, fit: "cover")
#v(2mm)
#text(size: 7.5pt, fill: rgb("#64736C"))[AI-val készült szerkesztőségi illusztráció. Fiktív építészeti jelenet.]
#v(7mm)
#grid(columns: (1fr, 1fr, 1fr), gutter: 8mm,
  [#label[01 / ARÁNY] \
   #text(size: 17pt, font: brand.headingFont)[Tudatos tér.] \
   A fehér tér vezeti a tekintetet. A kép és a szöveg közösen teremti meg az oldal ritmusát.],
  [#label[02 / TARTALOM] \
   #text(size: 17pt, font: brand.headingFont)[Tiszta gondolat.] \
   Egy oldalon egy fő üzenet. Rövid magyarázatok, követhető összefüggések, pontos címkék.],
  [#label[03 / RÉSZLET] \
   #text(size: 17pt, font: brand.headingFont)[Saját karakter.] \
   Következetes színek, olvasható betűk és a témához választott illusztrációk.],
)
#pagebreak()
#grid(columns: (1fr, auto), label[A GONDOLATTÓL A KIADVÁNYIG], label[02])
#v(9mm)
#text(font: brand.headingFont, size: 36pt)[A jó forma \
a tartalommal kezdődik.]
#v(9mm)
#grid(columns: (1.1fr, 1fr), gutter: 12mm,
  [#text(size: 14pt)[Az első döntés mindig az, \
    hogy kinek mesélünk.]
   #v(4mm)
   Egy prospektus gyorsan teremt benyomást. Egy riport pontosan mutatja az adatokat. Egy kutatási összefoglaló a bizonyítékok és a következtetések közötti kapcsolatot teszi láthatóvá.
   #v(4mm)
   A szerkesztés mindhárom esetben a céllal indul: mit kell megértenie az olvasónak, milyen részletekre van szüksége, és mi legyen a következő lépése?
   #v(5mm)
   #label[EGYEDI ELRENDEZÉS]
   #v(2mm)
   A hasábok, kiemelések és képek szabadon alakíthatók. Ez a kiadvány egy lehetséges kompozíciót mutat be.],
  [#image("hero.png", width: 100%, height: 101mm, fit: "cover")
   #v(2mm)
   #text(size: 8pt, fill: rgb("#64736C"))[Azonos képi világ, eltérő kivágás és oldalritmus.]],
)
#v(13mm)
#block(width: 100%, fill: ink, inset: 8mm)[
  #set text(fill: white)
  #text(font: brand.headingFont, size: 23pt)[Összeáll. Ellenőrizhető. Továbbírható.]
  #v(3mm)
  A PDF mellé a szerkeszthető forrás és a felhasznált képek is átadhatók. Az oldalakat a tényleges PDF alapján kell ellenőrizni.
]
#v(7mm)
#text(size: 8pt, fill: rgb("#64736C"))[Bemutatókiadvány • A szöveg és az illusztráció a dokumentumkészítés lehetőségeit szemlélteti.]
