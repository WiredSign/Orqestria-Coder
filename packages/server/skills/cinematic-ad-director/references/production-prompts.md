> Optional creative guidance adapted from the supplied ZIP. Use the relevant ideas; the current brief determines scope, number of variants and deliverables.

# Gyártási és promptcsomag

## Meglévő anyag

Készíts assetjegyzéket: forrásfájlnév/ID, időkód ha hozzáférhető, képtartalom, képarány, minőség, mozgás, hang, használhatóság. Tartsd meg a forrás és a vágási sor kapcsolatát. Vizsgálj mozgóképet tényleges lejátszással vagy megfelelően sűrű képkockamintával; képkockából ne állíts hangot vagy pontos mozgást.

Újravágásnál soronként add meg: célidő / forrás és be-ki pont / kivágás / sebesség / grafika / hang / átmenet. Csak meglévő anyag engedélyezése esetén ne tervezz be új felvételt szükséges elemként. A hiányzó ajánlatkártyát külön grafikai rétegként jelöld, ne létező snittként. Ne találj ki pontos forrásidőkódot, ha nincs hozzá adat.

## Vizuális biblia és folytonosság

Rögzíts állandó karakter-, jelmez-, helyszín-, kellék-, fény- és termékleírást. Használj stabil azonosítókat, például CHAR_A, SET_01, UI_REAL_01. Az azonosító önmagában kevés: az önálló promptban ismételd a szükséges leírást vagy hivatkozz ténylegesen csatolt referenciaassetre. Jelöld a referencia célját: karakter, kompozíció, termék, arculat vagy előző snitt záróképe.

## Snittprompt sablon

**SHOT_03 — 4 másodperc**
- Cél: mit ért/érez itt a néző?
- Input: pontos referenciaassetek, első/záró képkocka ha létezik.
- Kép: szereplő, helyszín, egy domináns cselekvés, kezdő kompozíció.
- Optika/kamera: képméret, egyenértékű gyújtótávolság, kameratávolság/nagyságrend, fókusz, egy fő mozgás, záró kompozíció.
- Fény/látvány: motivált fényirány, lágyság, árnyék, paletta, anyag.
- Folytonosság: mozgásirány, kellék, tekintet és előző/következő snitt kapcsolata.
- Korlát: csak releváns hibák kizárása, például logó átírása, arc/jelmez változása, indokolatlan háttérmozgás.
- Utómunka: pontos UI, felirat, logó, ár, hang, vágás; ezeket ne bízd automatikusan a videómodellre.

Ha másolóbarát promptot kérnek, adj egy összefüggő promptot snittenként, ne csak kitöltetlen sablont. Magyar magyarázat mellé angol generálási prompt adható, a márkaszöveget és narrációt az eredeti nyelven tartsd. A modell hivatalos támogatása szerint add meg a hosszt, képarányt és inputot. Ne feltételezz seed-, negative-prompt-, hang-, referenciakép- vagy kameravezérlés-támogatást ellenőrzés nélkül.

## Hossz- és képarányváltozatok

Ne egyszerű gyorsítással készíts rövid változatot. Tervezz új nyitást és tömörített oksági ívet. Tartsd meg a termékbizonyítékot és CTA-t. Példa szerkezetek, brief szerint módosítva:
- 6 s: egyetlen világos ígéret + termék + márka.
- 15 s: hook + rövid demonstráció + CTA.
- 30 s: probléma + fordulat + demonstráció + ajánlat.
- 60–90 s: karakter/történet + bizonyíték + kifogáskezelés + ajánlat.

Platformformátumhoz készíts külön kompozíciós tervet, például 9:16 mobil, 4:5 feed, 16:9 széles. A felirat/logó biztonsági területét a konkrét placement aktuális előírásai alapján állítsd be. Néma lejátszásnál a képből és rövid feliratokból is legyen érthető a fő üzenet.

## Kivitelezési realitás

Jelöld, mi készül forgatással, animációval, AI-generálással, screen recordinggal és kompozitálással. Osztályozd a megoldást egyszerű/közepes/összetett gyártási igény szerint; árat vagy határidőt csak ismert adatokból adj. A jogilag engedélyezett zene-, stock-, arc- és logóhasználatot kezeld tényleges assetfeltételként, ne késznek feltételezett jogosultságként.

Ha csak tervezési eszközök állnak rendelkezésre, a tervet add át; ne mondd, hogy videófájl készült. Tényleges vágás/generálás után nézd meg a kimenetet és ellenőrizd a feliratot, logót, képi hibákat, folytonosságot, hosszt, hangot és mobilos olvashatóságot. Nem ellenőrizhető szempontot jelölj ellenőrizetlenként.
