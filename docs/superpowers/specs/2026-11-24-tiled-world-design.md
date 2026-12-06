# Kachelweise Welt – Design (Teil 2)

## Absicht

Die Spielwelt soll auf ganz Köln wachsen können und später darüber hinaus. Heute ist fast alles „eine Welt = ein
Stück“: Die Pipeline hält die ganze Stadt im Speicher, der Client lädt Gelände, Kollision und alle Objektlisten
komplett vor dem Start, und der Server baut die ganze Kollisionswelt und läuft in jedem Tick über alle Autos, Räder
und Laternen. Ein Versuch, zwei Stadtteile dazuzunehmen, ist am Speicher der Pipeline gescheitert.

Dieses Design baut das um: Nichts hält mehr die ganze Welt. Die Pipeline baut Kachel für Kachel, das Weltformat
besteht aus Kacheln, und Client und Server laden sie nach Position.

**Das Gebiet bleibt dabei, wie es ist.** Der Umbau wird so ausgelegt, dass er für ganz Köln trägt; bewiesen wird er
an der heutigen Welt, weil sich alt und neu dort direkt vergleichen lassen. Teil 1 (Auslieferung über Objektspeicher,
`index.json`, Welt-Hash) ist die Grundlage: `docs/superpowers/specs/2026-11-24-world-delivery-restart-design.md`.

## Ausgangslage (gemessen am 24.11.2026, Gebiet ≈ 37 km², 1015 Chunks)

| | heute |
|---|---|
| Spitzen-RAM der Pipeline | 7,3 GB (wächst linear mit der Fläche; Heap-Grenze 10 GB) |
| Größter Posten | 73 Mio. gedrapte Dreiecke gleichzeitig im Speicher (Straße 20,9 Mio., Grün 20,4 Mio. …) |
| `collision.bin` / `terrain.bin` | 100 MB / 75 MB, je eine Datei für die ganze Welt |
| `manifest.json` / `map.json` | 2,9 MB / 15,7 MB, je eine Datei |
| Server im Leerlauf | 1,9 GB RAM |
| IDs von Autos, Rädern, Laternen | Index ins Manifest; `int16` im Raum-Zustand (max. 32 767), `u16` im Snapshot |
| Räder in der Welt | 10 814 – bei dreifacher Fläche reißt `int16` |

Die vollständige Liste der Stellen, die heute die ganze Welt voraussetzen, steht im Anhang.

## Ziele

- **Pipeline mit begrenztem Speicher:** Der Speicherbedarf der Kachel-Stufe hängt nicht von der Fläche ab. Für das
  heutige Gebiet bleibt der ganze Lauf unter **4 GB** Spitzen-RAM (heute 7,3 GB).
- **Kachelformat:** Gelände, Kollision, Objekte und Karte liegen pro Kachel vor. Es gibt keine Datei mehr, deren
  Größe mit der Fläche wächst – außer den unter „Was global bleibt“ genannten.
- **Client lädt nach Position:** Vor dem Start lädt er nur, was er am Startpunkt braucht. Startzeit und Speicher
  hängen nicht von der Weltgröße ab.
- **Server lädt nach Spielern:** Kollision, Gelände und Objekte nur um Spieler herum; keine Schleife mehr über alle
  Objekte der Welt pro Tick. Speicher und Tick-Zeit hängen von der Spielerzahl ab, nicht von der Fläche.
- **Breitere IDs:** Autos, Räder und Laternen bekommen IDs, die für ganz Köln reichen.
- **Rohdaten im Bucket:** Die Pipeline hängt nicht mehr von Overpass und den Landesservern ab, und ein
  festgehaltener Rohdatenstand ergibt immer dieselbe Welt.
- **Nur Geändertes bauen:** Ein zweiter Lauf mit unveränderten Eingaben baut keine Kachel neu.
- **Bau auf dem GitHub-Runner:** Die CI baut die Welt weiterhin selbst (Entscheidung Daniel). Der Ablauf muss mit
  dessen Grenzen auskommen (≈ 14 GB Platte, 16 GB RAM, 4 Kerne, 6 h je Job, 10 GB Cache).
- **Spiel unverändert:** Wer spielt, merkt vom Umbau nichts – gleiche Stadt, gleiche Physik, gleiche Bedienung.

## Nicht-Ziele (jetzt)

- **Kein größeres Gebiet.** Ehrenfeld, Ossendorf und ganz Köln kommen danach, als eigene Schritte.
- **Kein Geometrie-Budget:** Das 1-m-Draping und die Download-Größe pro km² (≈ 40 MB) bleiben. Das ist der nächste
  große Hebel, aber ein eigenes Projekt.
- **Kein wandernder Ursprung:** Koordinaten bleiben float32 um den festen Ursprung. Für Köln (≤ ≈ 20 km) reicht das;
  für NRW nicht.
- **Kein Aufteilen auf mehrere Server:** Es bleibt bei einem Prozess und einem Raum.
- **Kein gekacheltes Bahnnetz, keine Fernstufen (LOD) für die Darstellung, kein hierarchischer Index.**
- Kein Erhalt des Spielzustands über einen Neustart.

## Anti-Ziele

- Client und Server dürfen aus denselben Kacheln nie Unterschiedliches berechnen (Vorhersage und Wiederholung
  vergleichen auf 1 cm).
- An Kachelgrenzen darf man nichts spüren: kein Ruck beim Gehen oder Fahren, kein Loch im Boden, kein Objekt doppelt
  oder gar nicht.
- Zugangsdaten dürfen für lokales Entwickeln und für ein volles Image nicht Pflicht werden: Ohne sie baut die
  Pipeline lokal eine vollständige Welt. Die Rohdaten liest sie dann aus dem öffentlich lesbaren Spiegel.
- Ein abgebrochener Lauf darf nie eine Welt hinterlassen, die als fertig gilt.

## Ansätze

**Umfang.** (A) Nur die Pipeline umbauen, Ausgabe bleibt wie heute: schnell, aber bei zwei- bis dreifacher Fläche
ist Schluss, weil Client und Server die großen Dateien weiter komplett laden. (B) Pipeline und Weltformat samt
Client und Server. **Gewählt: B** (Daniel). A ist dabei die erste Baustufe von B, siehe „Baustufen“.

**Wo wird gebaut.** (1) Lokal bauen und veröffentlichen, CI holt die Server-Dateien aus dem Bucket; (2) eigener
Build-Rechner; (3) GitHub-Runner. **Gewählt: 3** (Daniel). Folge: Für ganz Köln muss die Pipeline Kachel für Kachel
durchreichen (laden, bauen, hochladen, löschen) und sich im Bucket merken, was schon gebaut ist. Für das heutige
Gebiet ist das eine Beschleunigung, keine Voraussetzung.

**Rohdaten.** (1) Wie heute von Overpass und den Landesservern, mit Monats-Cache in der CI; (2) Spiegel im Bucket.
**Gewählt: 2** (Vorschlag Daniel), einschließlich des KVB-Fahrplans.

**Einheit der Kachel.** (1) Der 200-m-Chunk, den die Darstellung schon benutzt, auch für Gelände, Kollision und
Objekte; (2) gröbere Kacheln (z. B. 1 km) für die Simulationsdaten. **Gewählt: 1** – ein Raster, eine Zuordnung,
und Client und Server laden um einen Spieler nur wenige hundert Meter. *(Mein Vorschlag.)*

## Der Rohdaten-Spiegel

- Eigenes Verzeichnis **`raw/`** im Bucket, getrennt von `objects/` und `worlds/`. `world:prune` fasst es nie an.
- Inhalt: LoD2-Kacheln, DGM1-Kacheln, OSM-Auszug, Linien-Relationen, KVB-Fahrplan (GTFS). Komprimiert abgelegt
  (die Gebäudedaten sind XML und schrumpfen stark).
- **Rohdatenstand im Repository:** Eine Datei (Vorschlag `data/raw.lock.json`) nennt jede Rohdatei mit Inhalts-Hash.
  Die Pipeline arbeitet nur mit Dateien, deren Hash dazu passt. Ein neuer OSM-Stand ist ein eigener Befehl, der die
  Datei ändert, und ein eigener Commit – kein stiller Monatswechsel mehr.
- **Ein normaler Lauf holt nie frische Daten.** Er sucht jede Rohdatei erst lokal (`data/raw`), dann im Spiegel
  (ohne Zugangsdaten über dessen öffentliche Adresse) und prüft sie gegen den Hash im Rohdatenstand. Fehlt eine Datei
  an beiden Orten oder passt der Hash nicht, bricht er mit einer Meldung ab, die den Aktualisieren-Befehl nennt.
  *(Mein Vorschlag: Overpass liefert nie zweimal dasselbe; ein stiller Rückfall auf den Originalserver würde den
  festgehaltenen Stand unterlaufen.)*
- **Aktualisieren ist ein eigener Befehl** (Vorschlag `npm run raw:update`): holt von den Originalservern, legt die
  Dateien im Spiegel ab (braucht Schreibrecht) und schreibt den Rohdatenstand neu. Er ersetzt den Monats-Cache und
  den „Refresh OSM“-Schritt im Workflow.
- **Erstbefüllung** gehört zu Baustufe 1: Die heute lokal vorhandenen Rohdaten (der Stand, aus dem die Welt
  `43d9e34a3f1e` entstand) werden hochgeladen und als erster Rohdatenstand festgehalten.
- **Fahrplan:** Der KVB-Fahrplan wird gespiegelt (Entscheidung Daniel) und damit Pflichteingabe; ein Lauf ohne ihn
  bricht ab, statt still einen Behelfstakt zu bauen. Die Stichtage, aus denen die Fahrten gezogen werden, richten
  sich heute nach dem Tagesdatum; künftig stehen sie im Rohdatenstand, damit derselbe Stand immer dieselbe Welt
  ergibt und ein abgelaufener Feed keinen Bau bricht.
- **Lizenzhinweis** als Datei in `raw/`: Geobasis NRW (dl-de/zero-2.0), OpenStreetMap (ODbL, Namensnennung), KVB/VRS
  (Lizenztext des Feeds, soweit auffindbar). Das Verzeichnis ist öffentlich lesbar. Untersagen die Bedingungen des
  Feeds die Weitergabe ausdrücklich, wird das Daniel vor dem Hochladen gemeldet.

## Die Pipeline

Fünf Stufen. Jede schreibt ihr Ergebnis auf die Platte und gibt den Speicher frei. Die Reihenfolge ist logisch,
nicht zeitlich: Planen und Gelände greifen ineinander (siehe „Gelände in Durchgängen“).

1. **Rohdaten** bereitstellen (Spiegel, siehe oben).
2. **Planen** – global, aber nur auf leichten Daten: OSM lesen; Gebäude­grundrisse aus den LoD2-Kacheln ziehen
   (Kachel für Kachel, Ergebnis pro Rohkachel zwischengespeichert); Straßenflächen flach erzeugen; Gehwegbreiten;
   Wasser, Brücken, Geländeeingriffe (Einschnitte unter Modellen, Flussbett, Rampen hinter Widerlagern) als
   Vektordaten; Stadtbahn; Platzierung von Laternen, Bäumen, Rädern, Autos, Läden. Kein gedraptes Netz, kein
   Gebäude-Netz und kein vollständiges Geländeraster liegt hier je im Speicher.
3. **Gelände** – pro Kachel mit Rand zur Nachbarkachel: DGM lesen, glätten, Eingriffe anwenden, auf 1 cm runden,
   ablegen. Globale Stufen, die Geländehöhen brauchen, fragen sie über eine Quelle ab, die Kacheln bei Bedarf lädt
   und nur wenige im Speicher hält.
4. **Kacheln bauen** – pro 200-m-Chunk, mehrere gleichzeitig: Gebäude-Netze der beteiligten LoD2-Kacheln, Draping
   der Straßenflächen dieses Chunks, Bodennetz, Kollision, Objekte mit ihren Höhen, Darstellungs-GLB. Schreiben,
   freigeben.
5. **Abschluss** – Manifest, Karte, `index.json` (wie in Teil 1 als letzte Datei).

**Gelände in Durchgängen.** Die heutige Pipeline benutzt nacheinander vier Fassungen des Geländes, und jede spätere
Stufe hängt an einer bestimmten: Gebäude stehen auf dem geglätteten Gelände *vor* den Einschnitten; Wasser wird
*nach* den Einschnitten gefunden; Brücken werden *nach* dem Ausheben des Flussbetts geplant; alles Weitere benutzt
das Gelände *nach* den Rampen hinter den Widerlagern. Diese Abhängigkeiten bleiben genau so. Jeder Durchgang ist für
sich kachelweise mit Rand berechenbar; die Planungsschritte dazwischen fragen die jeweils passende Fassung über die
nachladende Quelle ab.

**Rundung ohne Blick auf die ganze Welt.** Heute werden Höhen relativ zum tiefsten Punkt der ganzen Welt auf 1 cm
gerundet, und dieser Punkt ändert sich zwischen den Durchgängen. Künftig wird auf ganze Zentimeter absolut gerundet,
sodass eine Kachel nicht von der übrigen Welt abhängt. Rechnerisch ist das fast überall dasselbe; wo nicht, weicht
eine Höhe um höchstens 1 cm ab.

**Was vom Ganzen abhängen darf.** Der Wasserspiegel des Rheins wird je Rasterzeile über den ganzen Flussstreifen
gemittelt. Das bleibt so und ist ein Ergebnis der Planung; Flusskacheln können sich deshalb ändern, wenn das Gebiet
wächst. Für alle anderen Kacheln gilt: gleiche Eingaben, gleiche Datei.

**Nur Geändertes bauen.** Jede Kachel und jede zwischengespeicherte Zwischenstufe wird unter dem Hash ihrer
Eingaben vermerkt: Rohdateien, die für sie relevanten Plandaten, und der Stand des Pipeline-Codes. Stimmt der Hash,
wird sie nicht neu gebaut. Der Vermerk liegt lokal unter `data/cache/` und – mit Zugangsdaten – im Bucket unter
`builds/`. Eine Änderung am Pipeline-Code baut alles neu; das ist gewollt. *(Nachtrag 05.12.2026: In Stufe 3 sind nur
die Chunks vermerkt, je Chunk getrennt für GLB und Kachel; die globalen Schritte – Planen, Platzieren, Bordsteine,
Kollision – laufen bei jedem Lauf, siehe „Umgesetzt“ bei Stufe 3.)*

**Zwei Betriebsarten.**
- *Lokal* (ohne Zugangsdaten): vollständige Welt nach `apps/client/public/world`, wie heute.
- *Mit Bucket*: Fertige Kacheln werden sofort hochgeladen (nach den Regeln aus Teil 1: Inhalts-Hash,
  `worlds/<hash>.json` zuletzt); lokal bleiben nur die Dateien, die der Server braucht. Bereits gebaute Kacheln werden
  nicht heruntergeladen, außer den Server-Dateien.

**`--transit-only`** ist mit Stufe 2 entfallen (siehe dort): Die Kollision der Stadtbahn steckt mit der der Stadt
in den `sim`-Kacheln, ein Neubau der Stadtbahn allein müsste die ganze Kollision und das Gelände vorhalten.

## Das Weltformat

Pro 200-m-Chunk `(ix, iz)`:

| Datei | Inhalt | Wer lädt sie |
|---|---|---|
| `chunk_ix_iz.glb` | Darstellung, unverändert | Client |
| `sim_ix_iz.bin` | Gelände, Kollision, Objekte | Client und Server |
| `obj_ix_iz.bin` | nur die gezeichneten Objekte (seit Stufe 3) | Client, für Chunks, die er zeichnet, aber nicht simuliert |

Dazu Kartenkacheln in gröberem Raster (Vorschlag 1 km) plus eine Übersicht für die herausgezoomte große Karte, die
Modelle (Autos, Räder, Figuren, Ersatzgebäude, Stadtbahn) wie heute, `manifest.json` und `index.json`.

**`sim_ix_iz.bin`** (versioniert, Abschnitte überspringbar):
- **Gelände:** Höhen des Chunks im 1-m-Raster mit 8 Rasterpunkten Rand auf jeder Seite (217 × 217, D1 in Stufe 2),
  auf 1 cm quantisiert. Die dekodierten Höhen sind dieselben wie vorher in `terrain.bin`. *(Nachtrag 05.12.2026: seit
  Stufe 3 mit einer eigenen Grundhöhe je Kachel in ganzen Zentimetern; die Bytes hängen nicht mehr von der übrigen
  Welt ab, die dekodierten Höhen sind unverändert.)*
- **Kollision:** die Dreiecke dieses Chunks, fertig aufbereitet (ohne flächenlose Dreiecke, große unterteilt, in
  Stücke bis höchstens 1500 Dreiecke zerlegt – das erledigt heute `createPhysicsWorld` beim Laden für die ganze
  Stadt). Die Kollision der Stadtbahn ist enthalten; `transit-collision.bin` entfällt. *(Nachtrag 27.11.2026: „heute“
  ist der Stand vom 24.11.; seit Stufe 2 bereitet die Pipeline die Kollision mit `prepareCollision` aus
  `packages/shared` auf, `createPhysicsWorld` baut nur noch eine leere Welt.)*
  Bordsteine und Gehwege werden heute für die ganze Welt in einem Zug verfeinert, und die Verfeinerung kann sich
  über Chunk-Grenzen fortpflanzen. Pro Chunk gerechnet darf an den Grenzen keine spürbare Stufe entstehen: Die
  Abweichung der Kollisionsfläche vom gedrapten Gelände bleibt innerhalb der heutigen Werte (2 cm Toleranz; heute
  gemessen p99 ≈ 2 cm, Maximum ≈ 11 cm), und der Naht-Test (unten) gilt auch für Bordsteine. Wie das erreicht wird
  (Rechnen mit Rand, oder die Verfeinerung als leichter globaler Schritt in der Planung), entscheidet der
  Umsetzende.
- **Objekte:** Laternen, Bäume, geparkte Autos, Räder und Roller, Fahrradbügel, Läden mit Schildern, Haltestellen –
  jeweils mit **fertiger Höhe und Lage**. Heute berechnen Client und Server diese beim Laden für die ganze Welt
  (teils per Strahl gegen die Kollision), und der Client kommt dabei für Räder außerhalb seiner geladenen Umgebung
  zu einem anderen Ergebnis als der Server. Das entfällt.

**`manifest.json`** enthält nur noch Weltweites: Ursprung, Chunk-Größe, Startpunkt, Grenzverlauf (mit Höhen),
Modell-Listen, das Bahnnetz, Quellenangabe – und das **Chunk-Verzeichnis**: je Chunk Schlüssel, Dateigröße und die
Anzahl seiner Autos, Räder und Laternen (seit Stufe 3 auch seine Objektdatei, falls er eine hat).

**IDs.** Die ID eines Autos, Rads oder einer Laterne ist „Summe der Anzahlen aller Chunks davor + Index im Chunk“.
Das Verzeichnis im Manifest erlaubt beiden Seiten, von der ID auf den Chunk zu schließen und umgekehrt, ohne die
Kachel zu laden. Auf der Leitung und im Raum-Zustand werden die IDs 32 Bit breit. IDs gelten nur innerhalb eines
Weltstands (der Welt-Hash sichert das ab). Kartenpositionen der Spieler im Raum-Zustand werden ebenfalls 32 Bit.

**`index.json`** bleibt flach und nennt jede Datei. Für ganz Köln wären das rund 25 000 Einträge und gut 2 MB; das
ist vertretbar. Ein gestufter Index ist ein späterer Schritt.

## Was global bleibt (bewusst)

- Das **Bahnnetz** im Manifest samt Fahrplan, und die Züge als Körper für alle Abschnitte.
- Der **Grenzverlauf**. Wände und Leuchten an der Grenze entstehen nur noch nahe an Spielern.
- Die **Kartenübersicht**.
- `roadgraph.json` wird heute geschrieben, aber von niemandem gelesen; es bleibt unverändert.

Diese Daten wachsen mit der Fläche, aber langsam. Sie sind bei ganz Köln zu messen und gegebenenfalls ein eigener
Schritt.

## Gemeinsame Zugriffsschicht (`packages/shared`)

Eine Schicht, die Client und Server gleich benutzen, ersetzt `WorldAssets` (Manifest + ganze Kollision + ganzes
Gelände):

- **Kachelquelle:** liefert `sim`-Kacheln nach Chunk (Server: von der Platte; Client: über `WorldFiles`).
- **Aktive Menge:** die Chunks, die um eine Liste von Punkten (Spieler, Kamera) gebraucht werden, mit Abständen zum
  Laden und Freigeben (Hysterese wie heute bei `CityTiles`: nötig 160 m, gewünscht 260 m, freigeben 400 m).
- **Geländeabfrage** (`heightAt`, Normale) über die geladenen Kacheln. Eine Abfrage außerhalb der geladenen Menge ist
  ein Programmierfehler und wird als solcher gemeldet, nicht still geklemmt.
- **Physik:** je geladenem Chunk ein Höhenfeld und seine Kollisionsstücke; beim Freigeben werden sie entfernt.
  Stellen, die heute von genau einem Höhenfeld ausgehen (Ausnahme in Treppenschächten, Ragdoll-Kopie), arbeiten mit
  mehreren.
- **Objekte:** Laternen-, Baum- und Bügel-Collider sowie die Listen für Autos und Räder entstehen und verschwinden
  mit ihrem Chunk.

**Nahtlosigkeit ist die zentrale technische Unsicherheit.** Zwei benachbarte Höhenfelder teilen eine Kante; ob
Figur, Rad und Auto darüber ohne Ruck laufen, ist vor dem Rest zu klären: Ein Versuch am Anfang von Baustufe 2
fährt und geht aufgezeichnete Eingaben über Kachelgrenzen und vergleicht mit der heutigen Welt aus einem Höhenfeld.
Abweichung höchstens die Toleranz der Vorhersage (1 cm, 0,002 rad). Trägt die einfache Lösung nicht, entscheidet der
Umsetzende zwischen überlappenden Feldern und einem mitwandernden Fenster und hält das Ergebnis hier fest. *(Ergebnis
und geänderte Toleranz: „Umgesetzt“ bei Stufe 2, D1 und D2.)*

## Client

- Lädt vor dem Start: `index.json`, `manifest.json`, die `sim`- und Darstellungs-Chunks um den Startpunkt, die
  Kartenübersicht. Nicht mehr: ganze Kollision, ganzes Gelände, alle Objektlisten, ganze Karte.
- Darstellung der Objekte (Laternen, Bäume, Autos, Räder, Bügel, Schilder) entsteht pro geladenem Chunk; kein
  Puffer ist mehr nach der Weltzahl bemessen, kein Schild-Atlas für die ganze Welt.
- Die Chunk-Planung und alle Abfragen „in der Nähe“ laufen über ein räumliches Raster, nicht über alle Einträge.
- Dekodieren der `sim`-Kacheln und GLBs blockiert die Darstellung nicht spürbar (Worker oder Zeitscheiben –
  dem Umsetzenden überlassen; Maß: kein Einzelbild über 50 ms durch Laden, gemessen auf dem Entwicklungsrechner).
- Die Karte lädt Kacheln für den sichtbaren Ausschnitt; herausgezoomt zeigt sie die Übersicht.

## Server

- Beim Start: `index.json`, `manifest.json`, sonst nichts.
- **Aktive Menge** um alle verbundenen Spieler; Kacheln werden von der Platte geladen und in Zeitscheiben zu
  Collidern, sodass ein Tick dadurch nicht über sein Budget gerät.
- **Verstellte Objekte** (bewegte oder besetzte Autos und Räder, liegende Laternen) stehen wie heute dünn besetzt im
  Raum-Zustand – unabhängig davon, ob ihr Chunk geladen ist. Alles andere steht an seinem Platz aus der Kachel und
  kostet nichts, solange kein Spieler in der Nähe ist.
- **Keine Schleife über die Welt:** Zündung, Nähe-Prüfung, Rücksetz-Uhren, Abgleich des Raum-Zustands und
  Snapshot-Runde laufen über aktive oder verstellte Objekte. „Nächstes Auto/Rad“ bei Tastendruck fragt das Raster.
- Ein Spieler, der an eine beliebige Stelle gesetzt wird (Beitritt, Teleport im Entwicklungsmodus), wartet, bis
  seine Umgebung geladen ist, bevor er simuliert wird.
- **Niemand überholt das Laden.** Die Umgebung im „nötig“-Abstand eines Spielers wird sofort und vollständig
  geladen, auch wenn ein Tick dadurch länger dauert; nur der Bereich bis „gewünscht“ wird in Zeitscheiben vorgeladen.
  So arbeitet der Client heute schon, und beide Seiten tun dasselbe, damit die Vorhersage stimmt. Der schnellste
  Fall ist der Hubschrauber (38 m/s); der Lasttest muss zeigen, dass das Nachladen dabei im Tick-Budget bleibt, sonst
  werden die Abstände mit der Geschwindigkeit vergrößert. *(Mein Vorschlag.)*
- Ein verstelltes Objekt, dessen Chunk nicht geladen ist, hat keinen Körper und bleibt in seiner letzten Lage
  stehen – so wie heute schon Autos außerhalb von 200 m um jeden Spieler.

## Baustufen

Jede Stufe ist ein eigener Plan und ein eigener Pull Request, und nach jeder ist das Spiel lauffähig.

**Stufe 1 – Pipeline und Rohdaten-Spiegel, Ausgabe unverändert.**
Die schweren Daten (Gebäude-Netze, gedrapte Straßenflächen, Bodennetze) entstehen Chunk für Chunk und werden nach
dem Schreiben freigegeben; geplant wird global auf leichten Daten. Rohdaten kommen aus dem festgehaltenen Stand.
**Prüfstein: Die erzeugte Welt ist Datei für Datei bytegleich mit der Referenzwelt** – das ist die heutige Welt,
gebaut aus demselben Rohdatenstand, ergänzt um den Fahrplan mit festen Stichtagen. Spitzen-RAM unter 4 GB. Client
und Server ändern sich nicht. „Nur Geändertes bauen“ gehört noch nicht dazu (Stufe 3); `--transit-only` bleibt bis
dahin *(entfallen schon mit Stufe 2)*.

*Beim Planen geändert (24.11.2026):* In dieser Stufe bleiben das Gelände ein Raster im Speicher (152 MB beim
heutigen Gebiet) und die Kollision ein globaler Schritt. Die kachelweise Erzeugung des Geländes („Gelände in
Durchgängen“, „Rundung ohne Blick auf die ganze Welt“) ist der riskanteste Teil des Pipeline-Umbaus und bringt beim
heutigen Gebiet keinen messbaren Gewinn; sie wird **ein eigener Schritt vor der Gebietserweiterung** (unten
„Stufe 4“). Die übrigen Abhängigkeiten vom Ganzen (tiefster Punkt für die Rundung, Reihenfolge der Markierungsarten)
bleiben als ausdrückliche globale Vorberechnung erhalten, sodass Bytegleichheit ohne Änderung der Ergebnisse möglich
ist.

**Stufe 2 – Kachelformat, Zugriffsschicht, breitere IDs; Client lädt nach Position.**
Die Pipeline schreibt das neue Format; die alten Sammeldateien entfallen. Client und Server benutzen die gemeinsame
Schicht. Der Server lädt in dieser Stufe noch alle Kacheln beim Start (aktive Menge = alles) – so ändert sich sein
Verhalten nicht, und der Vergleich mit vorher bleibt möglich. Der Versuch zur Nahtlosigkeit steht am Anfang.

*Umgesetzt (27.11.2026):* Die Pipeline schreibt nur noch das Kachelformat: je Chunk `sim_<ix>_<iz>.bin` (Gelände,
Kollision samt Stadtbahn, Objekte mit fertiger Lage), Kartenkacheln `map_<kx>_<kz>.json` (1 km) und
`map_overview.json`, `manifest.json` in Version 3 mit dem Chunk-Verzeichnis. `collision.bin`, `terrain.bin`,
`transit-collision.bin` und `map.json` entfallen; ein voller Lauf löscht sie (und das Zwischen-`manifest3.json`) aus
einem alten Weltordner. Client und Server laufen nur noch auf den Kacheln über dieselbe Schicht (`TiledWorld`,
`TerrainFields`, Kachelquelle, aktive Menge); `WorldAssets`, das Manifest der Version 2, die Physikwelt aus einem
Höhenfeld und `CityTiles` sind entfernt, ein Test prüft das an den Quellen. Der Server lädt alle Kacheln beim Start
*(seit Stufe 3 nur noch die um die Spieler; `NN_ACTIVE=all` behält dieses Verhalten)*.
`--transit-only` ist entfallen: Die Kollision der Stadtbahn wird mit der der Stadt gemeinsam aufbereitet und auf die
Kacheln verteilt; ein korrekter Neubau der Stadtbahn allein müsste die ganze Kollision und das Gelände
zwischenspeichern – genau die Dateien dieser Stufe – und jede berührte Kachel neu schreiben (der alte Modus war schon
nicht bytegleich mit einem vollen Lauf). Entscheidungen:
- **D1 Nähte:** Gemeinsame Randpunkte allein genügen nicht (ein Autoboden über der Naht ruckt bis 18,7 cm / 178 mrad,
  abhängig von der Ladereihenfolge). Jedes Höhenfeld reicht 8 Rasterpunkte über seinen Chunk hinaus (217 × 217), und
  jeder bewegliche Körper hat Kontakt mit genau einem Feld: dem des Chunks seines Mittelpunkts, gewechselt 3 m hinter
  der Grenze (Kontakt-Hook; `PhysicsWorld.step` übergibt dafür eine Ereignis-Queue).
- **D2 Toleranz:** 1 cm / 0,002 rad sind auch ohne Naht nicht in jedem Fall erreichbar (dasselbe eine Feld, anders
  zentriert, weicht beim Rad mit 40 km/h bis 58,7 cm ab). Der bleibende Naht-Test lässt einen Fall innerhalb der
  Toleranz oder innerhalb des doppelten gemessenen Rauschbodens zu. Entscheidend ist, dass Client und Server dieselben
  Felder bauen – aus denselben Kacheln.
- **D3 Geländekodierung:** Eine Kachel speichert den `base` der Geländedatei (float64) und uint16 cm wie vorher
  `terrain.bin`; die Höhen dekodieren also bitgleich. Das Raster ist schon das absolute Zentimeterraster. Die Bytes
  einer Kachel hängen damit vom globalen `base` ab; „Unabhängigkeit von der Fläche“ gilt für die dekodierte Kachel.
  Ein `base` je Kachel (Bytestabilität fürs inkrementelle Bauen) entscheidet Stufe 3. *(Nachtrag 05.12.2026: In
  Stufe 3 so umgesetzt, int32-Zentimeter je Kachel; siehe dort.)*
- **D4** Die Verfeinerung der Bordsteine bleibt ein globaler Schritt; ihre Dreiecke kommen danach nach Schwerpunkt in
  die Chunks. **D5** Die Aufbereitung der Kollision (flächenlose Dreiecke weg, große unterteilt, 100-m-Stücke, dichte
  geteilt) ist ein reines Modul in `packages/shared`, das die Pipeline aufruft. 260 von 5,5 Mio. Dreiecken werden erst
  durch die 1-cm-Rundung der Kachel flächenlos und entfallen; Client und Server lesen beide die Kacheln.
- **D6** Die Lage der Objekte rechnet die Pipeline mit denselben Funktionen wie vorher der Server (`heightAt`,
  `parkedPose`, `surfaceBelow` gegen eine Rapier-Welt aus dem Chunk und seinen acht Nachbarn). Positionen stehen in
  Millimetern (int32), Winkel als float32.
- **D7 IDs:** Summe der Anzahlen aller Chunks davor im Verzeichnis (nach `iz`, dann `ix`) plus Index im Chunk; das
  Lastenrad am Spawn nennt das Manifest (`spawnBike`). Eine ID, deren Chunk nicht geladen und deren Objekt nicht
  verstellt ist, ist „unbekannt“ (nicht die Lage aus der Kachel); unbekannte verstellte Objekte holt der Client über
  ihre Heimatkachel: gestreamte und die der eigenen Korrektur, und ruhende aus dem Raum-Zustand (ein Auto oder Rad,
  das ein anderer Spieler abgestellt hat), sobald ihre Lage auf hier geladenem Boden liegt; ein ruhendes Objekt
  außerhalb davon wird gesetzt, sobald seine Heimatkachel geladen wird. Eine liegende Laterne in einem hier nicht
  geladenen Chunk wird erst mit diesem Chunk umgelegt. (Bis zur letzten Korrektur galt das nur für gestreamte Objekte
  und Korrekturen; ein ruhendes fehlte, wo es stand, und stand an seiner Heimat.)
- **D8** Altes und neues Format standen von Aufgabe 3 bis zur letzten Aufgabe nebeneinander, sodass das Spiel nach
  jeder Aufgabe lief.
- Chunks jenseits des Geländes bekommen Kacheln mit 0 × 0-Gelände (30 nur mit Laternen, einer nur mit Kollision).
  Die Grenzwände entstehen je Chunk aus dessen Gelände (Höhen nur an den Ringpunkten ließen Lücken bis 2,75 m).
  `GROUND_MARGIN` 70 m (schnellstes Fahrzeug × längste Wiederholung + Reichweite + Aussteigen, dazu 21,3 m, so weit
  ein Kollisionsdreieck – Kanten ≤ 32 m, nach Schwerpunkt verteilt – aus seinem Chunk ragt; bis zur letzten Korrektur
  48 m ohne diesen Anteil), Zeitlimit eines Kachel-Downloads 20 s, `/healthz` antwortet mit 503 und `loading: true`,
  bis die Welt geladen ist. Ein Teleport im Entwicklungsmodus an eine Stelle ohne Gelände wird ignoriert
  (`WorldSim.canPlace`); eine Kachel, die geladen, aber nicht gebaut werden kann, gilt als fehlgeschlagen (Hinweis,
  Wartezeit wie beim Download); eine beim Start fehlgeschlagene Kachel am Spawn wird nach der Wartezeit erneut
  versucht, statt den Start abzubrechen.
- Client: Gezeichnet werden die Chunks, deren GLB geladen ist; für ihre Objekte wird die ganze Kachel geholt (die
  Objekte sind ≈ 2 % davon; eine eigene Objektdatei je Chunk ist ein Vorschlag für später – *mit Stufe 3 umgesetzt,
  `obj_*.bin`*). Die Kartenübersicht
  enthält alle befahrbaren Straßen, Grünflächen und Plätze (keine Gebäude und Fußwege); die große Karte wechselt ab
  0,5 px/m auf die Kacheln.
- Bekannt und bis Stufe 3 hingenommen: `syncState` des Raums prüft jeden dritten Tick jede Auto- und Rad-ID und ist
  über die nach ID geführten Pools langsamer. Das steht am Anfang von Stufe 3 („keine Schleife über die Welt“). Die
  Tick-Zeit des Servers ist **schlechter als vorher**, im Leerlauf und unter Last (Zahlen unten); das Budget „nicht
  mehr als 10 % schlechter“ ist nicht nachgewiesen eingehalten. *(Nachtrag 05.12.2026: Beides in Stufe 3 behoben,
  siehe dort.)*
- Tests: Rund 90 direkte Aufrufe von `testWorld` in 9 Testdateien (mit den Hilfsfunktionen, die es aufrufen, zählte
  die Durchsicht ≈ 130 Aufrufstellen: Rad, Straßenmöbel, geparkte Räder, `physics.test`, Teile von `cars.test`,
  Ragdoll) laufen auf einer Testwelt mit einem einzigen Höhenfeld über das ganze Raster; das Spiel baut eine solche
  Welt nirgends mehr. Das Verhalten auf Kacheln prüfen `seam.test.ts`, `fields.test.ts`, `tiled-world.test.ts` und die
  Kachel-Suiten der Simulation (`world-sim-tiled.test.ts`, die Kachel-Fälle von `online-session.test.ts`).
- Die Gleichheitstests auf der echten Welt (`realWorld()`, `haveRealWorld`) laufen nur, wo `data/reference/world-s2`
  (oder `NN_TILE_WORLD`) liegt, also auf dem Entwicklungsrechner. In der CI liegt dort keine Welt; dort werden sie
  übersprungen, und „Gleichheit von Client und Server“ stützt sich dort nur auf die Testwelten.

Gemessen (Entwicklungsrechner; „vorher“ = Stand vor Stufe 2, aus den Berichten der Aufgaben übernommen, nicht neu
gemessen, wo nicht anders gesagt): Download vor dem Start (Weltdateien) ≈ 216 MB → 41 MB. JS-Heap nach dem Flug
(38 m/s, nach einer Speicherbereinigung) 272–276 MB bei niedriger Qualität, 387–388 MB bei hoher; zwei Flüge
nacheinander über dieselbe Strecke wachsen nicht (276 → 272 MB, 388 → 387 MB). Server: Start 6,2–6,6 s → 6,4 s, RSS
im Leerlauf ≈ 1,8 GB → 1,70 GB. Pipeline ≈ 2,1 GB / 350–400 s → 2,33 GB / 446 s. Welt 1166 Dateien / 1664 MiB → 2290
Dateien / 1686 MiB (davon 1046 `sim`-Kacheln 192 MiB, 82 Kartendateien 19 MiB); Welt-Hash `3803f144a4b7`. Alle
Chunk-, Modell- und Stadtbahn-GLBs sind bytegleich mit der letzten Welt im alten Format (`4f2df36c7e41`).

*Tick-Zeit des Servers.* Leerlauf (ohne Spieler), Tick-p95: zu Beginn der Stufe 6,3–7,1 ms, am Ende 8,8–9,0 ms. Unter
Last ein gepaarter Vergleich (27.11.2026, derselbe Rechner): abwechselnd A = `main` (34500fc, alte Welt) und B = diese
Stufe (de8bd30, Welt `3803f144a4b7`), je 60 Bots, 4 min, Seed 1, immer nur ein Server; der Rechner stand dabei unter
Speicherdruck (Auslagerung durchgehend in Gebrauch, 4,6–4,8 von 6 GB). Tick-p95 (p95 der 10-s-Fenster):

| Paar | A | B | B gegen A |
|---|---|---|---|
| 1 | 11,07 ms | 14,96 ms | +35 % |
| 2 | 10,86 ms | 15,48 ms | +43 % |
| 3 | 11,53 ms | 12,26 ms | +6,3 % |

Mittel A 11,15 ms (Streuung 0,67 ms), B 14,23 ms (Streuung 3,22 ms). Die beiden großen Abstände fallen mit dem
Auslagern des Server-Speichers durch das System zusammen (RSS fiel in B1 von 1155 auf 787 MB, in B2 von 1092 auf
397 MB); nur Paar 3 lief ohne. Der Median der 10-s-Fenster ist in jedem Paar höher, im Mittel um 15 %. Im Leerlauf mit
beiden Servern gleichzeitig: 3,7 ms (A) gegen 7,0 ms (B). Ein CPU-Profil unter Last zeigt im Mittel gleich lange Ticks
(8,23 gegen 8,29 ms), weil die Bots andere Fahrzeuge bekommen (die IDs sind neu nummeriert) und dadurch weniger
Fahrzeug-Arbeit anfiel. Die eigenen Mehrkosten der Stufe sind ≈ +0,75 ms je Tick: Physikschritt mit Kontakt-Hook und
Ereignis-Queue +0,26, `syncState` +0,19, Entfernen der Körper geparkter Räder +0,11 und Rapiers
`unmapRemovedColliders` +0,13, Zuordnung der Geländefelder +0,08 ms. Ergebnis: **Das Budget „Tick-Zeit nicht mehr als
10 % schlechter“ ist nicht nachgewiesen eingehalten.** Die gemessenen Mehrkosten sind ≈ 9 % des mittleren Ticks; der
saubere Vergleich (Paar 3) liegt bei +6,3 %, die beiden anderen weit darüber; ein Paar ist keine Streuung. Alle Anteile
liegen in Code, den Stufe 3 umbaut (keine Durchläufe über die Welt in `syncState`, Körper nur nahe an Spielern).
Bericht: `.superpowers/sdd/2026-11-27-tiled-world-stage-2-tiles/ab-loadtest.md`. (Bis dahin stand hier „unter Last
kein Rückschritt“ und 11,80 → 13,2 / 13,9 ms aus zwei ungepaarten Läufen; das war nicht haltbar.)

*Bildzeiten im Client.* **Das Maß „kein Einzelbild über 50 ms durch Laden“ ist nicht erreicht.** Ein Flug bei
niedriger Qualität (38 m/s, 50 s) hat auf dem unbelasteten Rechner ein Bild über 50 ms: ≈ 65 ms beim ersten Zeichnen
eines neu geladenen Stadt-GLBs. Das gab es schon vor dieser Stufe, es ist aber durch Laden verursacht. Unter Last des
Rechners (andere Läufe nebenher) hatten 7 Bilder über 50 ms, 4 davon mit einem Kachelbau, bis 55 ms. Nach einem
Teleport oder Neustart werden die nötigen Chunks in einem Bild gebaut, nicht in Zeitscheiben (Entscheidung T8-b);
dieses Bild kann weit über 50 ms liegen. Bei hoher Qualität zeichnet der Headless-Browser nur ≈ 11 Bilder/s; dort ist
das Maß nicht gemessen und nicht auswertbar.

*Für Daniel zur Bestätigung* (in dieser Stufe entschieden, ändern Aussagen dieser Spezifikation):
- **D1** Nähte: 8 Rasterpunkte Rand (217 × 217 statt 201 × 201) und genau ein Feld je Körper (Hysterese 3 m).
- **D2** Toleranz des Naht-Tests: innerhalb 1 cm / 0,002 rad *oder* innerhalb des doppelten gemessenen
  Rauschbodens – schwächt das Anti-Ziel „vergleichen auf 1 cm“ für diesen Test ab.
- **T3-c** Die Bytes einer Kachel hängen vom globalen `base` ab (D3); „Unabhängigkeit von der Fläche“ gilt für die
  dekodierte Kachel, nicht für die Datei („erhält dieselbe Datei“ ist so nicht erfüllt). Ein `base` je Kachel
  entscheidet Stufe 3. *(Erledigt in Stufe 3.)*
- **T7-a / T7-b** Tick-Zeit: im Leerlauf +1,7…2,7 ms (6,3–7,1 → 8,8–9,0 ms), unter Last das 10-%-Budget nicht
  nachgewiesen (A/B oben: +35 / +43 / +6,3 %, Mehrkosten ≈ 9 %), hingenommen bis Stufe 3. Kosten bis dahin: ≈ 0,75 ms
  weniger Spielraum je Tick von 16,7 ms und mehr Empfindlichkeit auf einem Rechner mit knappem Speicher.
- **T8-b** Ausnahme vom 50-ms-Maß: nach Teleport und Neustart werden die nötigen Chunks in einem Bild gebaut.
- **`--transit-only`** ist schon in Stufe 2 entfallen (geplant war „bleibt bis Stufe 3“), Begründung oben.

**Stufe 3 – Server lädt nach Spielern; nur Geändertes bauen.**
Aktive Menge um Spieler, keine Schleifen über die Welt, Laden in Zeitscheiben. Die Pipeline überspringt Gebautes
anhand der Vermerke (lokal und im Bucket) und lädt Kacheln beim Bau hoch; die CI nutzt das, wenn `WORLD_URL`
gesetzt ist.

*Umgesetzt (05.12.2026):* Der Server lädt nur noch die Chunks um die verbundenen Spieler, und kein Schritt pro Tick,
Abgleich oder Snapshot-Runde läuft mehr über alle Objekte oder Chunks der Welt. Die Kachel hängt nicht mehr von der
übrigen Welt ab, der Client holt für nur gezeichnete Chunks eine kleine Objektdatei, und die Pipeline baut nur Chunks
neu, deren Eingaben sich geändert haben, auf Wunsch direkt in den Bucket. Im Einzelnen:
- **Keine Schleife über die Welt.** Die Pools der Autos, Räder und Laternen führen ihre verstellten Objekte
  fortlaufend (`displaced()`, sortiert) und die seit dem letzten Abgleich geänderten (`takeChanged()`); „in der Nähe“
  (Körper geparkter Autos und Räder, Einsteigen, „nächstes Rad“, Spawn-Prüfung) fragt ein räumliches Raster
  (`SpatialGrid`). Die Rücksetz-Uhren laufen über die verstellten Objekte, der Abgleich des Raum-Zustands über dessen
  Einträge und die Änderungen, die Zuordnung der Geländefelder und das Zur-Ruhe-Kommen der Laternen nur über wache
  oder von außen berührte Körper (`watchBodies` beobachtet die Setter von Rapier und bricht beim Start ab, wenn einer
  fehlt). Ein Zähltest mit 50 000 Autos und 50 000 Rädern belegt es (angefasste Einträge vorher → nachher: ein Tick
  300 032 → 205, eine Rücksetz-Runde 200 005 → 29, Einsteigen 150 022 → 28, Spawn-Prüfung 200 031 → 195, Abgleich
  350 009 → 59). Ergebnisse unverändert, festgehalten durch einen Digest über Ereignisse, Lagen, verstellte Mengen
  und Snapshot-Bytes. Leerlauf-Tick-p95 bei ganz geladener Welt: 6,1–8,4 → 0,4–1,2 ms.
- **Server lädt nach Spielern** (`NN_ACTIVE=players`, Standard; `all` lädt wie vorher alles beim Start, als Vergleich
  und Notausgang). Beim Start liest er nur `index.json` und `manifest.json`. Punkte sind die Spieler (Figur, gefahrenes
  oder mitgefahrenes Auto, Rad, Hubschrauber); die Abstände bleiben 160 / 260 / 400 m. Der „nötig“-Ring eines Spielers
  wird im selben Tick vollständig gebaut, notfalls mit synchronem Lesen der Kachel (`needLoads` zählt das); bis
  „gewünscht“ wird mit **3 ms je Tick** vorgeladen (`LOAD_BUDGET_MS`), ein Kollisionsstück je Schritt als
  abgeschalteter Collider, freigeschaltet erst mit dem fertigen Chunk; Freigeben teilt sich dasselbe Budget (mindestens
  ein Chunk je Tick). Kacheln werden asynchron gelesen, Hash-Prüfung und Dekodieren laufen zwischen den Ticks (≈ 0,5 ms
  je Kachel; kein Worker). Beitritt und Teleport warten (`readyAround`), bis der Ring am Zielort steht – beim Beitritt
  auch am Platz, den `findSpawn` dann wählt –, und der Raum tickt für alle anderen weiter; höchstens 30 s
  (`GROUND_WAIT_MS`, für ein Lesen, das nie endet), dann wird der Beitritt abgelehnt (503) und der Teleport verworfen. Eine Kachel, die nicht
  gelesen oder gebaut werden kann, wird nach 1, 3 und dann alle 10 s erneut versucht; `/healthz` meldet `chunks`,
  `needLoads`, `failing`, `held`, die Einträge des Raum-Zustands und den Speicher nach Art (V8-Heap, extern,
  ArrayBuffer, WebAssembly). Verstellte Objekte in nicht geladenen Chunks behalten Lage und Zustand ohne Körper; ihre
  Rücksetz-Uhr läuft weiter, und nach Ablauf gehen sie nach Hause, ohne dass ihre Kachel gelesen wird.
- **Lasttest** (`apps/server/src/bots/loadtest.ts`): `--bots` über 60 (Server im Entwicklungsmodus mit
  `NN_MAX_PLAYERS`, bis 250), `--spread <m>` verteilt Gruppen über die Stadt, `--heli <Anteil>` lässt Bots im
  Hubschrauber gerade Linien fliegen; neues Kriterium: auch der **schlechteste einzelne Client** muss unter 50 KB/s
  bleiben (vorher nur das p95 über die Sekunden aller Clients); berichtet werden außerdem geladene Chunks, höchster
  RSS, Median und p99 der Fenster, längster Tick und `needLoads`.
- **Kacheln unabhängig von der Welt.** Der Geländeabschnitt der `sim`-Kachel (Version 2) speichert seine eigene Grundhöhe
  als ganze Zentimeter (int32); eine Höhe dekodiert als `Float32((base + cm) / 100)`. Die dekodierten Höhen sind
  bitgleich mit Stufe 2 (alle 1046 Kacheln, 44 087 940 Rasterpunkte, keiner verschieden), jede Kachel ist 4 Byte
  kleiner, und ein Test baut dieselbe Kachel in einer kleinen und einer großen Welt (mit einer 12 m tieferen Senke
  anderswo) und erhält dieselben Bytes. Damit ist T3-c erledigt.
- **Objektdatei je Chunk** `obj_<ix>_<iz>.bin` (Version 1, eigene Kennung): Laternen, Bäume, Ständer, Läden mit Schild,
  Haltestellen – was der Client aus den Kacheln zeichnet, ohne geparkte Autos und Räder. 922 Dateien, zusammen 0,8 MiB
  (Median 392 B, größte 9 KB); das Chunk-Verzeichnis nennt sie (`obj`), der Server liest sie nicht. Der Client holt sie
  für Chunks, die er zeichnet, aber nicht simuliert; einen Chunk, dessen `sim`-Kachel gerade geladen wird, bedient
  deren Dekodieren.
- **Nur Geändertes bauen.** Je Chunk zwei Vermerke in `data/cache/builds/<Gebiet>.json`: `glb <ix>_<iz>` (Eingaben:
  Gebäude über den Schlüssel des Gebäude-Caches, die gedrapten Quelldreiecke, Wasser, Brücken, Decks, Geländezellen
  darunter, Treppenöffnungen) und `tile <ix>_<iz>` für Kachel und Objektdatei (ungeplante Objekte, fertig zerlegte
  Kollision, Gelände mit Rand, bei Rädern oder Ständern auch Kollision und Gelände der acht Nachbarn); dazu jeweils
  der Code von Pipeline und `packages/shared`, die Abhängigkeiten laut Lock ohne die eigene Version, Node und die
  Formatversionen. Ein Chunk wird nur übersprungen, wenn der Hash stimmt **und** jede vermerkte Datei mit genau ihrem
  Inhalts-Hash vorliegt; der Hash wird vor jeder Arbeit am Chunk gebildet (kein Gebäude geladen, nichts gedrapt). Ein
  Vermerk entsteht erst, wenn seine Dateien ganz geschrieben sind. Am Ende löscht der Lauf Weltdateien, die er nicht
  mehr erzeugt (nur genau benannte Muster im Zielordner). Der Gebäude-Cache hängt an den Abhängigkeiten laut Lock statt
  an den Bytes der Lock-Datei, sodass ein Release (`npm version`) nichts neu baut.
- **In den Bucket bauen** (`npm run pipeline -- --bucket`): Jede fertige Datei wird während des Laufs unter ihrem
  Inhalts-Hash hochgeladen (bis zu acht zugleich, vorher gegen den Hash geprüft; was der Bucket hat, nicht noch einmal).
  Die Vermerke liegen im Bucket unter `builds/<Gebiet>.json` und nennen nur Objekte, die der Bucket nachweislich hat;
  die lokalen Vermerke gelten nur für Chunks ohne Vermerk im Bucket und bleiben unverändert. `worlds/<hash>.json` wird
  erst nach einer letzten Auflistung geschrieben, die jedes Objekt der Welt findet, die lokale `index.json` danach.
  Lokal bleiben nur `index.json`, `manifest.json` und die `sim`-Kacheln; Kacheln, die nicht gebaut werden, holt der Lauf
  dafür aus dem Bucket, alle anderen Dateien eines früheren lokalen Laufs entfernt er aus dem Ordner. Ein Ordner als
  Ersatz-Bucket (`NN_PIPELINE_FAKE_BUCKET`) dient nur Entwicklung und Tests und ist mit gesetzten `S3_*` gesperrt.
- **CI:** Mit gesetzter Repository-Variable `WORLD_URL` laufen Typprüfung und Tests zuerst, dann baut die Action mit
  `--bucket` (weiter mit der 4-GB-Prüfung), dann laufen die Tests noch einmal mit der gebauten Welt, dann folgt das
  schlanke Image; der Schritt `world:publish` entfällt dort. Ohne die Variable baut sie unverändert das volle Image.

Entscheidungen:
- **S1 Laden in Zeitscheiben:** 3 ms je Tick plus höchstens eine Einheit (ein Kollisionsstück: Median 0,14 ms,
  höchstens 0,76 ms); ein ganzer Chunk am Stück kostet im Median 5,9 ms, höchstens 34 ms. Neu geplant wird nur, wenn
  sich ein Punkt um mindestens 8 m bewegt hat oder sich die Zahl der Punkte ändert (`REPLAN_M`); der „nötig“-Ring
  reicht damit mindestens 152 statt 160 m, weit über `GROUND_MARGIN` (70 m). Eine Wiederholung nach einem verspäteten
  Tick lädt nicht noch einmal (sonst das dreifache Budget).
- **T2-b Festhalten:** Ein Spieler wird nur festgehalten, solange ein Chunk innerhalb von `GROUND_MARGIN` um ihn fehlt
  (nicht schon im ganzen 160-m-Ring). Ein festgehaltener Spieler steht still (Eingaben ignoriert, sein Auto gesperrt,
  sein Rad bleibt stehen), wird nicht umgefahren, und ein Zug trägt ihn weiter. Der Client erfährt davon nichts (keine
  Änderung am Protokoll): Eine Kachel, die der Server nicht lesen kann, ist ein Betriebsfehler, der geloggt und in
  `/healthz` gezeigt wird; der betroffene Client springt zurück, bis sie behoben ist.
- **T2-a Ruhende Körper nicht sperren (zurückgenommen).** Geparkte Autos und Räder, die einen Körper bekommen, setzen
  sich oft ein paar Zentimeter, rutschen an steilen Stellen oder schieben sich im Ständer auseinander; dann zählen sie
  als bewegt (5 cm / 2°) und stehen bis zum Zurücksetzen nach 600 s im Raum-Zustand, den jeder Client bekommt. Das gab
  es schon auf `main` und im Modus `all`. Ein Versuch, ruhende Körper bis zur ersten Berührung zu sperren, halbierte die
  Einträge, änderte aber die Physik für alle (geworfene Figuren trafen gesperrte Räder, die Wiederholung im Client hob
  die Sperre nur dort auf, verschobene Objekte wurden in der Luft gesperrt) und hob den Nachweis aus Stufe 3 Aufgabe 1
  auf (Digest). Er ist mit `git revert` vollständig zurückgenommen.
- **Körper geparkter Objekte nach 3-D-Abstand.** Stattdessen bekommt ein geparktes Auto oder Rad seinen Körper nach dem
  Abstand im Raum zu einem Spieler (Räder 60/80 m, Autos 150/200 m, wie bisher), nicht mehr nur waagerecht: Ein
  Hubschrauber 120 m hoch weckt die Straße unter sich nicht mehr (kinematischer Flug 60 s: 55 Räder verstellt → 0;
  echter Flug des Lasttests: 17 Räder / 2 Autos → 0 / 2). Am Boden ändert sich nichts (Digest unverändert); beim Landen
  ist der Körper eines Rads mindestens 7 s vor einer Berührung da.
- **Ein fester Körper je Chunk.** Die Ursache der hohen Bandbreite mit einem Hubschrauber war nicht der Flug, sondern
  diese Stufe: Alle Böden hingen seit Stufe 2 an wenigen gemeinsamen festen Körpern (`TiledWorld`, `TerrainFields`,
  Laternen- und Baumpfosten, Ständer). In Rapier 0.21 weckt jedes Hinzufügen oder Entfernen eines Colliders an einem
  festen Körper alle Körper, die auf dessen übrigen Collidern ruhen – auch einem abgeschalteten 3 km entfernt, auch mit
  `wakeUp = false` (mit einem Skript gegen Rapier geprüft). Solange alles beim Start geladen wurde, war das harmlos; mit
  Laden nach Spielern weckte jeder Chunk irgendwo alle ruhenden Autos, Räder und Laternen (Snapshot 713 → ≈ 1310 Byte,
  liegende Laternen 11-mal je Sekunde gelöscht und neu angelegt). Jetzt hat jeder Chunk eigene feste Körper für
  Kollision und Wände, Höhenfeld, Pfosten und Ständer, die mit ihm entstehen und mit `removeRigidBody` verschwinden
  (`removeBody` überspringt dabei Rapiers Durchlauf über alle Collider: 1,16 → 0,05 ms je Chunk; seit der letzten
  Korrektur für jeden Körper, auch Autos, Räder, Laternen und Figuren: ≈ 0,5 → 0,002 ms je Körper). Ein Test belegt,
  dass ruhende Körper bei einem Spieler schlafen bleiben, während 1 km entfernt Chunks gebaut und entfernt werden. Der Digest aus
  Aufgabe 1 wurde neu aufgenommen, weil er absolute Körper-Handles enthält; mit Rängen statt Handles ist er vorher und
  nachher gleich. Bleibt lokal: Ein umgefahrener oder wieder aufgestellter Pfosten weckt, was auf den Pfosten und
  Bäumen *seines* Chunks ruht.
- **S2 Vermerke je Dateiart** statt eines Hashes je Chunk: GLB und Kachel hängen von verschiedenen Eingaben ab, die zu
  verschiedenen Zeitpunkten des Laufs vorliegen. Abhängigkeiten sind bewusst großzügig (eine Kachel mit Rädern hängt an
  der ganzen Kollision ihrer Nachbarn; eine Änderung nahe einer Chunk-Grenze baut bis zu neun Kacheln). Die globalen
  Schritte (Planung, Platzieren, Bordsteine, Kollision) werden **nicht** vermerkt und laufen bei jedem Lauf.
- **S3 Bucket:** Hochladen im Hintergrund, Vermerke erst nach bestätigtem Hochladen, `worlds/<hash>.json` wird auch
  bei einem Lauf ohne Änderung neu geschrieben (wie bei `world:publish`; markiert die Welt als neueste für
  `world:prune`). Zwei Läufe zugleich sind harmlos (gleiche Objekte, gleiche Schlüssel; die Vermerke sind nur
  Behauptungen, geprüft gegen die Auflistung). `world:prune` darf nicht während eines `--bucket`-Laufs laufen.
- **S4 CI-Reihenfolge:** Tests vor dem Bau in den Bucket, damit ein Code-Fehler nie eine Welt hochlädt; die Tests, die
  eine gebaute Welt lesen, laufen danach noch einmal. Eine Welt, die erst diese zweiten Tests nicht besteht, steht dann
  schon im Bucket (ohne ein Image, das sie nennt) und zählt bei `world:prune` unter den letzten fünf mit.

Gemessen (Entwicklungsrechner, 8 Kerne, mit den Programmen des Besitzers geteilt; jeder Lauf gegen das
Schlaf-Protokoll geprüft, Läufe mit Schlaf darin verworfen; Welt `ba862ea42890`, vorher `3803f144a4b7`, gleiche
Objekte):

*Server, Start und Speicher.* Start bis `/healthz` 200: ≈ 6 s (Modus `all`, Stufe 2: 6,4 s) → 0,85 s. Leerlauf ohne Spieler
(physischer Speicher, `footprint`): 195–222 MB statt 1,46–1,63 GB (`main`) bzw. ≈ 1,8 GB (`all`); RSS ≈ 0,4 GB. Mit 60
Bots am Spawn 38–43 Chunks geladen, höchstens ≈ 0,4–0,5 GB Footprint und 0,6–0,8 GB RSS (`main`: 1,65–1,78 / 1,7–1,9 GB).
Verlassen 60 Spieler den Server auf einmal, dauert der längste Tick 48–53 ms (`all`: 0,8–1,0 s); seit `removeBody`
auch bewegliche Körper ohne den Durchlauf entfernt, höchstens 9,7 ms (ein Lauf, 05.12.; derselbe Stand ohne das am selben
Tag: 33,6 ms). Zum Abschluss (siehe
unten): Start 0,80–1,01 s, Leerlauf 206–222 MB Footprint.

*Tick-Zeit unter Last, gepaart gegen `main`* (02.12.2026, wie in Stufe 2: abwechselnd A = `main` 34500fc mit alter
Welt und B = diese Stufe, je 60 Bots, 4 min, Seed 1, immer nur ein Server; Auslagerung durchgehend 3,1–3,2 von 4 GB):

| Paar | A | B | B gegen A |
|---|---|---|---|
| 1 | 11,15 ms | 15,25 ms | +36,8 % |
| 2 | 11,37 ms | 9,17 ms | −19,3 % |
| 3 | 9,96 ms | 9,16 ms | −8,0 % |
| (4, nachgereicht, zählt nicht) | 11,07 ms | 10,36 ms | −6,4 % |

**Ergebnis: B ist nicht nachweislich schlechter als A.** B liegt in 2 von 3 Paaren darunter; im Mittel A 10,83 ms,
B 11,19 ms (+3,3 %), innerhalb der Streuung von B (6,1 ms). Paar 1 schreibe ich dem Speicherdruck zu (B1s RSS fiel von
592 auf 319 MB bei gleichem Footprint, danach Einzelticks von 68–187 ms) – eine Erklärung, kein Beweis. Der Median der
10-s-Fenster ist für B in allen vier Paaren niedriger (im Mittel −6,5 %). Leerlauf-Tick-p95: A 4,3–5,1 ms, B 2,5–3,0 ms.
Damit ist der Rückstand aus Stufe 2 (+28 % im Mittel, T7-a/T7-b) aufgeholt. Der gepaarte Lauf wurde auf dem Endstand
nicht wiederholt; die Änderungen danach (3-D-Nähe, Körper je Chunk, Festhalten) sind im Modus `players` mit eigenen
Läufen gemessen: auf ruhigem Rechner (04.12.) 60 Bots 8,94 / 8,29 ms, mit `--heli 0.2` 9,07 / 9,04 ms, alle Kriterien
erfüllt.

*Weitere Lasten* (02.12., Stand vor den Korrekturen): 120 Bots am Spawn Tick-p95 15,85 ms, 0,021 % verworfene
Schritte, 39 Chunks, knapp im Budget (5 % Luft; nur 33–35 der 48 geplanten Fahrer fanden ein Auto); 60 Bots in fünf
Gruppen über 3 km verteilt 14,32 ms, 136 Chunks, 0,8 GB RSS. `needLoads` blieb in jedem Lauf 0: Niemand überholte das
Laden, auch nicht der Hubschrauber mit 38 m/s (9,5 km in 4 min) – **für einen Flieger** gezeigt, die Welt hat nur einen
Hubschrauber. Isoliert gemessen (Flug mit 38 m/s, 60 s): Laden je Tick höchstens 3,2 ms, kein Tick über 6 ms.

*Bandbreite mit Hubschrauber* (`--heli 0.2`, 60 Bots): vor dem Körper je Chunk 47,4 KB/s über alle Clients /
56,1 KB/s schlechtester Client (über dem Limit von 50), Snapshot ≈ 1300 Byte; danach 18,0 / 22,2 KB/s, Snapshot
640–660 Byte, Änderungen an Autos im Raum-Zustand 18/s → 0,19/s – so viel wie ohne Flieger (17,5–18,4 / 21,4–22,1)
und wie mit ganz geladener Welt (19,0 / 22,8).

*Abschluss* (05.12.2026, Endstand dieser Stufe, Welt `ba862ea42890`, Modus `players`, je ein frischer Server, 4 min,
Seed 1; am Netzteil, kein Ruhezustand in einem Lauf; Last beim Start des Lasttests 5,8 / 1,7 / 1,9, Auslagerung
5,8 von 6 GB belegt, ein Systemdienst hielt einen Kern voll; kein Paar gegen `main` – das gilt aus dem Lauf vom 02.12.):

| Lauf | Tick-p95 (Median der Fenster) | längster Tick | verworfen | KB/s alle / schlechtester | Chunks | RSS / Footprint max | nach 120 s ohne Spieler | Ergebnis |
|---|---|---|---|---|---|---|---|---|
| 60 Bots am Spawn | 9,13 ms (8,14) | 20,6 ms | 0 | 18,5 / 21,7 | 39 | 629 / 459 MB | 0 Chunks, 409 MB, Rapier 86 MB | alle Kriterien |
| 60 Bots, `--heli 0.2` (1 Flieger, 9,5 km) | 10,40 ms (8,87) | 16,8 ms | 0 | 18,3 / 22,3 | 60 | 656 / 494 MB | 0 Chunks, 450 MB, Rapier 118 MB | alle Kriterien |
| 120 Bots am Spawn | 15,08 ms (13,34) | 19,7 ms | 0 | 35,8 / 40,3 | 40 | 626 / 430 MB | 0 Chunks, 398 MB, Rapier 86 MB | alle Kriterien, 9 % Luft |

Start bis `/healthz` 200: 1,01 / 0,80 / 0,81 s; Leerlauf 30 s nach dem Start 222 / 206 / 206 MB Footprint, RSS
391–404 MB, Rapier 18–19 MB, Leerlauf-Tick-p95 1,95 ms. `needLoads` in jedem Lauf 0.

*Client.* Auf dem Flug mit 38 m/s (1900 m in 50 s) holt der Client 29 statt 47 (niedrige Qualität) bzw. 94 (hohe)
`sim`-Kacheln (8,3 statt 12,8 / 21,3 MB) und dazu 35 / 57 Objektdateien (44 / 68 KB); was er zeichnet, kostet also
statt ≈ 4,5 / 13 MB nur noch einige zehn KB. Geschätzter Download vor dem Start 99,4 → 92,7 MB (unkomprimiert).
Bildzeiten (`pop-in-check`, niedrige Qualität, 05.12.2026, Last ≈ 2,3, kein anderer Lauf): 60 Bilder/s, **ein**
Bild über 50 ms (55 ms, ohne Kachelbau darin), alle 45 Chunks rechtzeitig geladen, Bau einer `sim`-Kachel im Median
2,5 ms, höchstens 9,9 ms; JS-Heap nach dem Flug 278 MB.

*Browser-Prüfungen* (Endstand, 05.12.2026, `NN_ANGLE=metal`, je Online-Prüfung ein frischer Server): bestanden
`drive-check`, `ride-check`, `transit-check` (offline), `heli-check` (offline und `--online`), `touch-check`,
`fly-teleport-check`, `pop-in-check`, `mp-check`, `ride-along-check`, `restart-check`; `transit-check` online erst im
dritten Versuch (vorher einmal 7,6 m vor der Tür, als der Zug abfuhr, einmal kam in 200 s kein Zug – dasselbe auch
mit `NN_ACTIVE=all`, also nicht durch das Laden nach Spielern). **`chat-check` scheitert** an Schritt 4: Die Zeile, die
der Telefon-Client über das Chat-Blatt schickt, erreicht den Server nie; alle übrigen Schritte bestehen. Das ist
ebenso mit `NN_ACTIVE=all` und mit dem Client-Stand vor der letzten Korrektur so; den Chat-Code (Client und
Raum) und die Touch-Steuerung hat diese Stufe nicht geändert. Ursache nicht gefunden (offen).

*Pipeline* (lokal, Standardordner): voller Lauf ohne passende Vermerke 466 s mit vorhandenem Gebäude-Cache (ruhig),
563 s samt Neubau des Gebäude-Caches (unter Last), Spitze 1,8–2,1 GB; zweiter Lauf ohne Änderung **0 Chunks gebaut**,
keine Chunk-Datei auch nur neu geschrieben, Welt gleich, 294 s unter Last; eine Laterne verschoben: genau
`sim_1_12.bin` und `obj_1_12.bin` neu (kein GLB, Manifest unverändert), 312 s unter Last; der Lauf danach, der sie
zurücksetzte (also eine Kachel neu baute), 209 s ruhig – ein ruhiger Lauf ganz ohne Änderung ist nicht gemessen, er
dürfte kaum schneller sein (eine Kachel kostet unter einer Sekunde). Die Schleife über die Chunks
fällt dabei von ≈ 190 s auf 4 s (1106 Eingabe-Hashes, 1,4 GB Dateien gelesen und geprüft). In den Bucket (Ersatz-Bucket
auf der Platte): leerer Bucket 398 s, 3211 Objekte, 1,08 GB wie abgelegt, Spitze 2,47 GB; zweiter Lauf auf leerem
Ordner: nichts gebaut, nichts hochgeladen, nur die 1046 `sim`-Kacheln geholt (54 MB), 231 s Rechenzeit (die Wanduhr
war durch Ruhezustände verfälscht). **Gegen den echten Bucket** (Hetzner, 05.12.): erster Lauf Welt `ba862ea42890`,
2051 Objekte hochgeladen (59 MB), 1160 schon vorhanden, Spitze 2,3 GB; ein Lauf auf leerem Ordner mit stabilem Code:
0 GLBs und 0 Kacheln gebaut, 0 Objekte hochgeladen, 1046 Server-Dateien geholt (54 MB), `index.json` gleich der
lokalen Welt, Spitze 2,2 GB.

Nicht erreicht oder nicht gemessen:
- **Speicher nach Spielern nur zum Teil.** V8-Heap, ArrayBuffer und Raum-Zustand gehen zurück, wenn Spieler gehen, der
  Speicher von Rapier (WebAssembly) aber nicht: Er wächst nur und bleibt auf dem Höchststand (Footprint 198 → 396 MB
  nach 60 Bots; WebAssembly 22 → 200 MB). Der Höchststand hängt von den meisten gleichzeitig geladenen Chunks und Körpern
  ab, also davon, wie weit die Spieler verteilt sind – bei Spielern überall in der Stadt bis zum Bedarf der ganzen Welt
  (wie `all`, ≈ 1,8 GB). Die Aussage „Speicher hängt von der Spielerzahl ab, nicht von der Fläche“ gilt für den Moment,
  nicht für den Höchststand.
- **Pipeline:** Die globalen Schritte laufen jedes Mal (200–290 s; Platzieren von Ständern, Autos, Rädern und Rollern
  83–128 s, Bordsteine und Kollision ≈ 65–70 s, Straßengeometrie ≈ 40 s), und die Speicherspitze eines Laufs ohne
  Änderung ist dieselbe wie die eines vollen (≈ 2,0–2,1 GB): Sie liegt in diesen Schritten, nicht in der Chunk-Schleife.
  „Jede zwischengespeicherte Zwischenstufe wird vermerkt“ (oben, „Nur Geändertes bauen“) ist damit nur für die Chunks
  umgesetzt. Mit `--bucket` liegt die Spitze ≈ 0,4 GB höher (bis 2,5 GB; nicht untersucht). Ein Lauf ohne Änderung in
  den Bucket wurde nicht ohne Ruhezustand gemessen (nur Rechenzeit), die Action mit `--bucket` nicht ausgeführt.
- **Bildzeiten** des Clients: Das Maß „kein Einzelbild über 50 ms durch Laden“ bleibt knapp verfehlt wie in Stufe 2
  (ein Bild mit 55 ms auf dem Flug; dass Laden es verursacht, ist nicht gezeigt – in ihm wurde keine Kachel gebaut).
  Nur bei niedriger Qualität gemessen.
- **Nur ein Flieger:** Die Welt hat einen Hubschrauber; mehrere schnelle Spieler zugleich sind nicht gemessen.
- **250 Spieler** (`NN_MAX_PLAYERS` erlaubt es im Entwicklungsmodus) sind nicht getestet; gemessen bis 120.
- **Verstellte geparkte Objekte durch Bodenverkehr** (siehe T2-a): ≈ 24 Räder je gefahrenem Kilometer auf Straßenhöhe
  (Messung mit 38 m/s über 2,3 km), dazu in jedem Lasttest ≈ 40 Autos und 100–140 Räder je 4 min, die die Bots selbst
  stehen lassen oder anstoßen; den Anteil des Setzens daran konnte ich nicht trennen. Alles wie auf `main`.
- Ein entfernter Fahrer, dessen Heimat-Chunk der Client nur zeichnet, erscheint bis zum Laden seiner Heimatkachel in
  Standardtyp und -farbe (die Objektdatei enthält keine geparkten Autos und Räder; vorher war das nur der Fall, solange
  auch die gezeichnete Kachel fehlte).

Folgeschritte außerhalb dieser Stufe:
- **Setzen geparkter Körper** (T2-a), drei Wege: (1) einen Körper nur *an seinem Heimatplatz* sperren, bis ihn etwas
  berührt, mit einer Entsperrung, die die Kollisionsgruppen kennt (ruhende wecken sich nicht gegenseitig, geworfene
  Figuren und Ragdolls sehen sie, die Wiederholung im Client behält die Sperre, verschobene werden nie gesperrt);
  (2) „bewegt“ messen gegen die Lage, in der der Körper nach dem Entstehen zur Ruhe kam, oder erst nach Berührung durch
  einen Beweger; (3) die Lagen in der Pipeline einmal setzen lassen (mit Nachbarn und Ständern), sodass die Kachel
  schon die Ruhelage enthält – deterministisch für beide Seiten, ohne Regel zur Laufzeit.
- **Höchststand des Rapier-Speichers:** nur durch Neuaufbau der Physikwelt (z. B. leer, ohne Spieler) oder durch eine
  Obergrenze für gleichzeitig geladene Chunks zu senken; nicht untersucht.
- **Globale Pipeline-Schritte vermerken:** Platzieren (Hash über OSM, Gebäudedaten, Code), Bordstein-Verfeinerung
  (Hash über die flachen Bordstein- und Gehwegnetze, T3 und Öffnungen), Straßengeometrie; damit fiele ein Lauf ohne
  Änderung unter ≈ 2 Minuten. Die Speicherspitze bliebe davon unberührt, solange diese Schritte bei einer Änderung
  ganz laufen.
- Typ und Farbe geparkter Autos und Räder in die Objektdatei (≈ 5 Byte je Objekt, neue Formatversion, neue Welt), damit
  entfernte Fahrzeuge in nur gezeichneten Chunks gleich richtig erscheinen.

*Für Daniel zur Bestätigung* (in dieser Stufe entschieden, ändern Aussagen oder Budgets dieser Spezifikation):
- **Budget Tick-Zeit:** „nicht schlechter als `main`“ ist als „nicht nachweislich schlechter“ belegt (2 von 3 Paaren
  besser, Mittel +3,3 % innerhalb der Streuung, ein Paar unter Speicherdruck), nicht als sicher gleich oder besser.
- **Speicher-Ziel** nur für den Moment erfüllt: Der Rapier-Speicher bleibt auf seinem Höchststand, der mit der
  Verteilung der Spieler wächst, bis zur ganzen Welt.
- **T2-a** Die Sperre ruhender Körper ist zurückgenommen; verstellte Einträge durch Bodenverkehr bleiben wie auf `main`
  (Folgeschritt).
- **3-D-Nähe** für Körper geparkter Objekte: eine Verhaltensänderung für Flieger (Räder unter einem Hubschrauber über
  60 m bekommen keinen Körper mehr).
- **T2-b** Festhalten nur innerhalb von 70 m um einen fehlenden Chunk, ohne Nachricht an den Client (statt „wartet, bis
  die Umgebung geladen ist“ für den ganzen 160-m-Ring während des Spiels; für Beitritt und Teleport gilt der ganze Ring).
- **S1** Neu geplant erst nach 8 m Bewegung: Der „nötig“-Ring reicht mindestens 152 m statt 160 m.
- **S2** Vermerke nur je Chunk (GLB, Kachel), keine für globale Zwischenstufen; der Gebäude-Cache ignoriert die
  Release-Version.
- **S4** Mit `WORLD_URL` steht eine Welt schon im Bucket, bevor die Tests mit der gebauten Welt gelaufen sind.
- **Ein `--bucket`-Lauf leert den Zielordner** bis auf die Dateien des Servers – ohne `--out` auch
  `apps/client/public/world`.
- **Objektdatei** `obj_*.bin` als neue Weltdatei (ohne geparkte Autos und Räder) und eigener `base` je Kachel
  (T3-c erledigt: „erhält dieselbe Datei“ gilt jetzt).
- **Lasttest:** neues Kriterium „schlechtester Client unter 50 KB/s“; `NN_MAX_PLAYERS` bis 250 nur im
  Entwicklungsmodus (ungetestet über 120).

**Stufe 4 – Gelände kachelweise erzeugen (vor der Gebietserweiterung).**
Gelände in Durchgängen pro Kachel mit Rand, nachladende Quelle für die globalen Schritte, Wasser und Brücken auf
Fenstern, absolute Rundung. Erst damit hängt der Speicherbedarf der ganzen Pipeline nicht mehr von der Fläche ab. Bis
dahin schneiden die Stufen 2 und 3 das Gelände der `sim`-Kacheln aus dem Raster im Speicher.

*Beim Planen geändert (25.11.2026):* Stufe 4 wird auf Daniels Wunsch direkt nach Stufe 1 gebaut. Die Rundung bleibt
dabei wie heute relativ zum tiefsten Punkt der jeweiligen Geländefassung (als ausdrückliche globale Vorberechnung),
damit der Bytevergleich mit der Referenzwelt erhalten bleibt; die absolute Rundung kommt mit dem Kachelformat in
Stufe 2. Plan: `docs/superpowers/plans/2026-11-25-tiled-world-stage-4-terrain.md`.

*Umgesetzt (25.11.2026):* Kein Pipeline-Code legt mehr ein Feld mit einem Eintrag je Rasterpunkt an (ein Test prüft
das an den Quellen). Die Fassungen T0–T3 sind Dateien im Format von `terrain.bin` in einem Arbeitsordner je Lauf
*(Nachtrag 27.11.2026: `terrain.bin` ist mit Stufe 2 als Weltdatei entfallen; das Format besteht für diese
Arbeitsdateien der Pipeline fort)*;
T0 entsteht Band für Band aus den DGM-Kacheln, Einschnitte, Flussbett und Aufschüttungen sind dünne Änderungen, die
beim Schreiben der nächsten Fassung eingerechnet werden, Wasser liegt in dünnen Rastern, und jeder Leser holt sich
Fenster (höchstens 4 Mio. Punkte, sonst Fehler) oder Punktabfragen über einen Block-Cache. Die Welt bleibt bytegleich
mit der Referenz (`4f2df36c7e41`). Gemessen mit vorhandenem Gebäude-Cache: 350 s, Spitzen-RSS ≈ 2,07 GB (vorher
≈ 414 s und ≈ 2,9 GB); RSS nach den Geländefassungen ≈ 1,26 GB (vorher ≈ 1,7 GB nach der Geländephase). Weiter mit
der Fläche wachsen: das Planen auf den Vektordaten der ganzen Stadt, der globale Kollisionsschritt (`followTerrain`
über alle Bordsteine und `buildCollision`, zusammen ≈ 54 s und der größte Speicherbedarf des Laufs), die dünnen
Wasser-Raster entlang des Flusses, der Arbeitsordner auf der Platte (8 Byte je Rasterpunkt für T0–T3, 6 Byte,
solange die Zwischendatei von T0 besteht), das DGM-Band beim Bau von T0 (wächst mit der BREITE des Rasters: eine
Kachelzeile plus die Zeilen der Unschärfe), und die Höhen werden weiter relativ zum globalen tiefsten Punkt jeder
Fassung gerundet (absolute Rundung mit dem Kachelformat in Stufe 2). Die Aussage über Speicher und Laufzeit ist an
nur einer Weltgröße gemessen. Zur Abnahme durch Daniel, drei Abweichungen vom Plan: Arbeitsordner je Lauf, deren
Reste toter Läufe der nächste Lauf wegräumt (statt „zu Beginn jedes Laufs geleert“), Fenster in Zellkoordinaten des
ganzen Rasters ausgewertet (R3), und 256 Cache-Blöcke für den Kollisionsschritt (R5).

## Prüfungen und Budgets

- **Parität (Stufe 1):** Bytevergleich alt gegen neu, als Befehl im Repository, solange die alte Pipeline existiert.
  Die alte Pipeline wird am Ende von Stufe 1 entfernt.
- **Speicher:** Spitzen-RAM des Pipeline-Laufs wird gemessen und in der CI gegen 4 GB geprüft.
- **Unabhängigkeit von der Fläche:** Ein Test baut dieselbe Kachel einmal in einer kleinen und einmal in einer
  großen Welt und erhält dieselbe Datei.
- **Nichts doppelt, nichts verloren:** Summe der Objekte über alle Kacheln = Zahl in der Planung; jedes Dreieck der
  Kollision liegt in genau einer Kachel.
- **Nahtlosigkeit:** der Versuch aus „Gemeinsame Zugriffsschicht“ als bleibender Test.
- **Gleichheit von Client und Server:** bestehende Vorhersage- und Wiederholungstests laufen auf dem Kachelformat.
- **Server-Budget (Stufe 3):** Leerlauf-RAM und Tick-Zeit mit dem bestehenden Lasttest; Leerlauf-RAM deutlich unter
  den heutigen 1,9 GB, und ein Test belegt, dass kein Schritt pro Tick über alle Objekte der Welt läuft.
- **Bestehende Browser-Prüfungen** (`drive-check`, `ride-check`, `mp-check`, `transit-check`, `restart-check`,
  `chat-check` …) laufen nach jeder Stufe.

## Dem Umsetzenden überlassen

- Das Binärformat der `sim`-Kachel im Einzelnen, Raster und Inhalt der Kartenkacheln und der Übersicht.
- Wie die Kachel-Stufe parallelisiert (Prozesse oder Threads) und wie Zwischenstände auf der Platte liegen.
- Wie der Stand des Pipeline-Codes in den Eingabe-Hash eingeht.
- Worker oder Zeitscheiben im Client.
- Die Lösung für nahtlose Höhenfelder, innerhalb der genannten Toleranz.

## Offen bei Daniel

- **CORS am Bucket.** Für das heutige Gebiet nicht nötig; für ein Köln-Image (nur noch schlank sinnvoll)
  Voraussetzung.
- **GitHub-Secrets `S3_*`** werden erst für Stufe 3 gebraucht (Hochladen beim Bau, Vermerke im Bucket). Die
  Rohdaten liest die CI ohne Zugangsdaten aus dem öffentlichen Spiegel. *(Nachtrag 05.12.2026: Seit Stufe 3 baut die
  Action mit `--bucket`, sobald die Repository-Variable `WORLD_URL` gesetzt ist, und braucht dann die Secrets; die
  Variable bleibt ungesetzt, solange die CORS-Regel fehlt.)*

## Anhang: Was heute die ganze Welt voraussetzt

*(Bestandsaufnahme vom 24.11.2026; Zeilenangaben können sich verschieben.)*

**Gelände.** Ein `TerrainGrid` und genau ein Rapier-Höhenfeld (`packages/shared/src/physics/world.ts`). Beim Laden
für die ganze Welt: Höhe jeder Laterne und jedes Baums (`physics/props.ts`), Lage jedes geparkten Autos
(`sim/cars.ts`, `sim/rules.ts`), Höhe jedes Rads und jedes Bügels per Strahl (`physics/parkedbikes.ts`), Wände entlang
der ganzen Grenze (`world.ts`), Leuchten entlang der ganzen Grenze (Client). Ein einzelner Höhenfeld-Verweis wird in
Treppenschächten ausgenommen (`character.ts`, `bike.ts`, `vehicle.ts`, Client-Kamera); die Ragdoll-Welt kopiert das
Höhenfeld.

**Kollision.** `createPhysicsWorld` bereitet das ganze Netz auf (flächenlose Dreiecke entfernen, große unterteilen,
100-m-Kacheln, dichte Kacheln teilen). Der Server baut alle Stücke; der Client nur nahe am Spieler, hält aber alle
Daten und durchsucht nach 8 m Bewegung alle Stücke.

**Objekte.** Feste Listen und Rapier-Collider für alle Laternen, Bäume und Bügel; Felder für alle Autos und Räder;
im Client `InstancedMesh`-Puffer nach Weltzahl und ein Schild-Atlas für alle Läden. Schleifen über alle: Zündung
(jeder Tick), Nähe-Prüfung (alle 30 Ticks), Rücksetz-Uhren (alle 60), Abgleich des Raum-Zustands (alle 3),
Snapshot-Runde, „nächstes Auto/Rad“ bei Tastendruck; im Client pro Bild u. a. `ParkedCars.always()` und die
Chunk-Planung über alle Chunks, alle 10–20 m die nächsten Laternen, Bäume, Autos, Räder.

**IDs und Breiten.** Index ins Manifest für Autos, Räder, Laternen; `u16` im Snapshot, `int16` im Raum-Zustand
(`carId`, `bikeId`, `driver`, `rider`), Kartenposition `int16` Meter. Das Kennzeichen eines Autos leitet sich aus
seiner ID ab. Positionen im Snapshot ±83 km, Höhe ±327 m, Geländespanne 655 m – bleiben unverändert.

**Sonstiges.** `map.json` wird ganz geladen und indiziert; Bahnnetz und Züge entstehen ganz; die Kommentarzeile in
`sim/assets.ts` nennt noch `manifest.json` als Quelle des Welt-Hashs.

**Tests und Skripte am Weltformat.** `packages/shared/src/sim/fixture.test-util.ts` und seine Nutzer,
`physics/physics.test.ts` (Höhenfeld gegen `heightAt`), `physics/tiles.test.ts`, `packages/pipeline/src/spawn.test.ts`,
`apps/server/src/room.test.ts`, der Lasttest; Skripte, die `spawn`, `parked`, `bikes`, `transit` aus dem Manifest
lesen (`drive-check`, `ride-check`, `mp-check`, `ride-along-check`, `heli-check`, `board-shots`, `car-shots`,
`transit-check`, `make-announcements`); `SERVER_WORLD_FILES`, das Dockerfile, `downloads.ts`, das README.
