# Jeck City

Open-World-Spiel in Köln (Repository-Name noch `nippes-nights`; Nippes, Neustadt-Nord, Altstadt-Nord, Altstadt-Süd, Neustadt-Süd): Alle Besucher sind gleichzeitig in derselben Stadt, zu Fuß, mit dem Rad oder im Auto. Los geht es auf der Domplatte. Vor dem Laden erklärt ein Intro-Screen das Spiel und warnt vor der Download-Größe (beim Build aus der erzeugten Welt gemessen).
TypeScript, Three.js, Rapier, Colyseus (Server), Vite.

## Entwickeln

```
npm ci
npm run pipeline     # erzeugt apps/client/public/world (~1,7 GB, nicht im Repository)
npm run dev          # Spielserver + Vite
npm test
npm run typecheck
```

`npm run pipeline` prüft zuerst `data/raw` gegen `data/raw.lock.json` und lädt, was fehlt oder nicht passt, aus dem
öffentlichen Spiegel (ohne Zugangsdaten; beim ersten Mal 328 MB, entpackt 1,9 GB). Overpass, opengeodata.nrw.de und
download.vrs.de fragt ein normaler Lauf nie. Laufzeiten (Entwicklungsrechner, Dezember 2026):

| Lauf | ruhiger Rechner | unter Last anderer Prozesse |
| --- | --- | --- |
| voll, ohne passende Vermerke (siehe „Nur Geändertes bauen“), Gebäude-Cache vorhanden | ≈ 7,8 min (466 s) | – |
| voll nach einer Änderung am Code der Pipeline (Gebäude-Cache wird mit neu gebaut) | – | ≈ 9,4 min (563 s) |
| ohne Änderung (baut keinen Chunk) | ≈ 3,5 min (209 s; gemessen an einem Lauf, der eine Kachel neu baute) | ≈ 4,9 min (294 s) |
| eine Laterne verschoben (baut eine Kachel) | – | ≈ 5,2 min (312 s) |

Er braucht höchstens 4 GB Arbeitsspeicher (gemessen 1,8–2,1 GB Spitze, mit `--bucket` bis ≈ 2,5 GB; Node läuft mit
`--max-old-space-size=4096`). Das Gelände liegt nie als ganzes Raster im Speicher: Seine Fassungen T0–T3 sind
Geländedateien (`terrain/file.ts`) in einem eigenen Arbeitsordner je Lauf (`data/cache/terrain/<pid>-<zufall>/`, am Ende des
Laufs gelöscht, auch bei einem Fehler; nach einem Abbruch räumt der nächste Lauf den Ordner weg), gelesen über kleine
Fenster und Punktabfragen. Der Arbeitsordner belegt während eines Laufs bis zu ≈ 0,3 GB auf der Platte (die vier
Geländefassungen zu je ≈ 75 MB beim heutigen Spielgebiet, danach nur noch T3; wächst linear mit der Fläche). Gebäude werden in `data/cache/buildings/`
zwischengespeichert und neu gebaut, sobald sich Rohdaten, Gelände oder der Code der Pipeline ändern; ebenso die
Fahrten aus dem Fahrplan (`data/cache/gtfs-trips.json`, auch abhängig vom Spielgebiet). Ist der Spiegel nicht
erreichbar, versucht es die Pipeline dreimal und bricht dann mit „mirror unreachable … try again later“ ab: später
erneut starten, **nicht** `npm run raw:update`. Die letzte Zeile eines Laufs nennt den Welt-Hash (`world hash …`).
Während eines Laufs hat der Zielordner keine `index.json`; ein abgebrochener Lauf hinterlässt keine. Die Dateien des
letzten Laufs bleiben liegen (unveränderte Chunks werden nicht neu geschrieben, siehe unten); was der Lauf nicht mehr
erzeugt – Chunk-, Modell- und Kartendateien, die es nicht mehr gibt, und die Dateien des Formats vor den Kacheln
(`collision.bin`, `terrain.bin`, `transit-collision.bin`, `map.json`, `manifest3.json`) –, löscht er am Ende, bevor er
die `index.json` schreibt.

```
npm run pipeline -- --out <ordner>                   # Welt woanders hin schreiben (unbekannte Argumente: Exit 2)
npm run pipeline -- --bucket                         # direkt in den Bucket bauen (siehe „Welt im Objektspeicher“)
npm run world:compare -- <ordnerA> <ordnerB>         # zwei Welten Datei für Datei vergleichen (Exit 0 = gleich)
node scripts/pipeline-peak.mjs [--max <MB>] --       # Pipeline mit Laufzeit und Spitzen-Speicher (Exit 1 über --max)
```

Die Pipeline ist deterministisch: Dieselben Rohdaten ergeben Byte für Byte dieselbe Welt (denselben Welt-Hash). Die
Stadtbahn allein lässt sich nicht mehr neu bauen: Ihre Kollision steckt mit der der Stadt in den Kacheln, also immer
ein voller Lauf.

**Nur Geändertes bauen.** Jeder Chunk wird in `data/cache/builds/<Gebiet>.json` (eine Datei je Spielgebiet, Schlüssel
ist ein Hash der Grenze) mit dem Hash seiner Eingaben vermerkt, getrennt für die GLB (`glb <ix>_<iz>`) und für Kachel
samt Objektdatei (`tile <ix>_<iz>`), zusammen mit dem Hash jeder geschriebenen Datei. Stimmt der Hash und liegen die
Dateien mit genau diesen Hashes im Zielordner, wird der Chunk nicht gebaut (keine Gebäude geladen, nichts gedrapt,
nichts geschrieben). Eingaben der GLB: ihre Gebäude (Schlüssel des Gebäude-Caches), die flachen Straßendreiecke, die sie
drapt, Wasser, Brücken und Decks, die Geländezellen darunter, die Treppenöffnungen. Eingaben der Kachel: ihre geplanten
Objekte, ihre fertig zerlegte Kollision, ihr Gelände mit Rand und – wenn Räder oder Ständer darauf stehen – Kollision und
Gelände der acht Nachbarn. Dazu jeweils der Code der Pipeline und von `packages/shared`, die Abhängigkeiten laut Lock
(ohne die eigene Version) und die Formatversionen: Eine Code-Änderung baut alles neu. Ein Vermerk wird erst gesetzt,
wenn seine Dateien vollständig geschrieben sind. Die Planung und die Kollisionsschritte laufen weiter für die ganze
Welt (am längsten: das Platzieren von Ständern, Autos, Rädern und Rollern, 83–128 s, und die Verfeinerung der
Bordsteine samt Kollision, ≈ 65–70 s); ein Lauf ohne Änderung dauert deshalb noch ≈ 3,5 Minuten statt ≈ 8 (Zeiten
oben), und seine Speicherspitze ist dieselbe wie die eines vollen Laufs. Mit `--bucket` liegen die
Vermerke im Bucket (`builds/<Gebiet>.json`) und gelten für jeden Rechner, der dorthin baut (siehe „Welt im
Objektspeicher“).

### Die Welt

Die Stadt ist in Chunks von 200 × 200 m geteilt. Ein voller Lauf schreibt in den Weltordner:

- `manifest.json`: was für die ganze Welt gilt (Ursprung, Spawn, Grenze mit Höhen, Modelle, Stadtbahn, Karten-Kacheln)
  und das Chunk-Verzeichnis: je Chunk seine Dateien und die Zahl seiner Autos, Räder und Laternen (daraus die IDs);
- `sim_<ix>_<iz>.bin`: je Chunk die Kachel der Simulation – Gelände (mit 8 m Rand), Kollision (Stadt und Stadtbahn,
  fertig zerlegt), Laternen, Bäume, Autos, Räder, Ständer, Läden und Haltestellen mit ihrer fertigen Lage. Server und
  Client lesen dieselben Kacheln, beide nur die um die Spieler (der Server die um alle verbundenen Spieler). Zum
  Lesen braucht eine Kachel nichts außer sich selbst (das Gelände speichert seine eigene Grundhöhe); gebaut wird sie
  aus ihrem Chunk und – wenn Räder oder Ständer darauf stehen – aus Kollision und Gelände der acht Nachbarn (die Räder
  stehen auf deren Flächen);
- `obj_<ix>_<iz>.bin`: je Chunk mit etwas, das der Client aus den Kacheln zeichnet, nur diese Dinge (Laternen, Bäume,
  Ständer, Ladenschilder, Haltestellen) – ein paar KB statt der ganzen Kachel. Der Client lädt sie für Chunks, die er
  zeichnet, aber nicht simuliert; der Server liest sie nicht;
- `chunk_<ix>_<iz>.glb`, `model_*.glb`, `transit_<ix>_<iz>.glb`: was gezeichnet wird;
- `map_<kx>_<kz>.json` (1 km) und `map_overview.json`: die Karte (Minikarte, Straßenname, große Karte);
- die Fahrzeug-, Ständer- und Figurenmodelle, `roadgraph.json` und zuletzt `index.json` (Hash jeder Datei).

Gibt es Dateien des Formats vor den Kacheln noch in einem Weltordner, gehören sie zu einer alten Welt.

### Prüfungen im Browser

Die Skripte in `scripts/` steuern das Spiel in Chromium ohne Fenster gegen einen laufenden Dev-Server (`npm run dev`,
Basis-URL als erstes Argument, Standard `http://localhost:5173/`; Einzelheiten im Kopf jedes Skripts). Sie lesen
Spawn, Autos, Räder und Stadtbahn aus `manifest.json` und den Kacheln (`scripts/world-read.mjs`):
`drive-check`, `ride-check`, `heli-check`, `transit-check`, `ride-along-check`, `touch-check` (Telefon),
`pop-in-check` (Download vor dem Start, längster Frame beim Flug), `fly-teleport-check`, sowie mit dem Spielserver
`mp-check`, `chat-check` und `restart-check`. Auf dem Mac `NN_ANGLE=metal` setzen.

### Rohdaten

`data/raw.lock.json` (im Repository) legt alle Rohdateien über den Hash ihres Inhalts fest: `osm.json` und
`transit-routes.json` (OpenStreetMap über Overpass), 56 LoD2-Kacheln (`lod2/*.gml`) und 56 DGM1-Kacheln
(`dgm1/*.tif`) von opengeodata.nrw.de, `gtfs.zip` (Fahrplan des VRS), dazu die Adresse des Spiegels (`mirror`) und die
Fahrplantage (`gtfsDays`). Der Spiegel ist der Bucket `jeck-city` (`https://jeck-city.nbg1.your-objectstorage.com/`);
die Dateien liegen dort unter `raw/<hh>/<hash>.<ext>` (Brotli-komprimiert, wo kleiner) und werden nie überschrieben.
Lizenz und Quellen der Daten: `raw/LICENSE.txt` im Spiegel.

Neue Rohdaten holen:

```
npm run raw:update -- [osm] [tiles] [gtfs]     # ohne Angabe alle drei
```

Das lädt von den Ursprungsservern, legt im Spiegel ab, was dort noch fehlt, und schreibt `data/raw.lock.json` neu. Dafür
braucht es die `S3_*`-Zugangsdaten (z. B. in `.env`, siehe „Welt im Objektspeicher“); die öffentliche Adresse des
Spiegels kommt aus `RAW_MIRROR_URL` oder dem bisherigen Lock. Ohne Zugangsdaten wird nichts hochgeladen; dann nennt
die letzte Zeile, wie viele Dateien des neuen Locks im Spiegel fehlen – so ein Lock nicht committen. **Ein neuer OSM-Stand ist ein Commit:** die geänderte
`data/raw.lock.json` committen; erst damit bauen alle (auch die GitHub Action) dieselbe Welt. Der Fahrplan ist Pflicht:
Fehlt er im Lock, bricht die Pipeline ab und nennt `npm run raw:update -- gtfs`.

## Mehrspieler betreiben

Ein Docker-Image enthält Spielserver und fertigen Client auf einem Port (Standard 2567). Der Server liefert den Client selbst
aus (vorkomprimierte `.br`/`.gz`-Dateien) und bietet `/healthz`.

### Bauen

Die Welt liegt nicht im Repository. Vor dem Bauen im Repository-Wurzelverzeichnis erzeugen:

```
npm ci
npm run pipeline
docker build -f apps/server/Dockerfile -t nippes-nights .
```

Fehlt `apps/client/public/world/` (oder darin `index.json`, `manifest.json` oder die Kacheln `sim_*.bin`), bricht der
Build mit einer klaren Meldung ab. `.dockerignore` darf den Ordner nicht ausschließen.

Das Build-Argument `WORLD_FILES` bestimmt, wie viel Welt ins Image kommt:

- `full` (Standard): die ganze Welt; der Server liefert sie selbst unter `/world/` aus.
- `server`: nur die Dateien, die der Server lädt (`index.json`, `manifest.json` und je Chunk die Kachel
  `sim_<ix>_<iz>.bin`). Die Browser laden die Welt dann aus dem Objektspeicher (`WORLD_URL`, siehe
  „Welt im Objektspeicher“). Deutlich kleineres Image; ohne `WORLD_URL` startet es nicht (der Server meldet, dass
  Weltdateien aus `index.json` fehlen).

```
docker build -f apps/server/Dockerfile --build-arg WORLD_FILES=server -t nippes-nights .
```

Ein anderer Wert bricht den Build ab.

### Starten

```
docker run -d --name nippes --restart unless-stopped -p 127.0.0.1:2567:2567 -e MAX_PLAYERS=60 nippes-nights
curl localhost:2567/healthz
```

Solange der Server die Welt lädt, antwortet `/healthz` mit HTTP 503 und `"loading": true`; danach mit 200. Beim Start
liest er nur `index.json` und `manifest.json` (unter einer Sekunde); die Kacheln lädt er erst, wenn Spieler in der Nähe
sind (bis 160 m sofort, bis 260 m in Zeitscheiben von 3 ms je Tick), und gibt sie wieder frei, wenn niemand mehr
innerhalb von 400 m ist. Ein Spieler, der beitritt oder (im Entwicklungsmodus) teleportiert wird, erscheint erst, wenn
der Boden um ihn geladen ist. Kommt der nicht binnen 30 s (eine Kachel, deren Lesen hängt), wird der Beitritt abgelehnt
(der Client zeigt seinen Verbindungsfehler und versucht es erneut) und ein Teleport verworfen; eine Kachel, die sich nicht
lesen lässt, lehnt den Beitritt sofort ab.

**Den Weltordner nie unter einem laufenden Server ändern.** Der Server liest `index.json` nur beim Start und prüft jede
später gelesene Kachel gegen deren Hash. Wird der Ordner überschrieben, während er läuft (`npm run pipeline` neben
`npm run dev`, ein neu synchronisiertes `NN_WORLD_DIR`), scheitert jede Kachel, die er danach erst lädt, an dieser
Prüfung (`failing`, Log `tile failed`): Beitritte dort werden abgelehnt, Spieler in der Nähe stehen still – bis zum
Neustart. Nach einer neuen Welt also den Server neu starten (die Pipeline schreibt `index.json` zuletzt; erst danach ist
der Ordner wieder vollständig).

Felder in `/healthz` dazu:

- `chunks`: gerade geladene Chunks;
- `needLoads`: Chunks, die ein Tick für einen Spieler sofort selbst laden musste, weil das Vorladen nicht nachkam
  (sollte 0 bleiben);
- `failing`: Chunks, deren Kachel gerade nicht gelesen oder gebaut werden kann (Hash passt nicht, Datei fehlt; neuer
  Versuch nach 1, 3, dann alle 10 s, Log `tile failed`); `held`: Spieler, die deshalb stillstehen (nur wer einem solchen
  Chunk näher als 70 m kommt; der Client erfährt davon nichts und springt zurück);
- `stateCars`, `stateBikes`, `stateLamps`: verschobene oder besetzte Autos und Räder und liegende Laternen im
  Raum-Zustand (das bekommt jeder Client);
- `rssMb`, `heapUsedMb`, `externalMb`, `arrayBuffersMb`, `wasmMb`: Speicher des Prozesses, des JS-Heaps, außerhalb davon,
  davon in ArrayBuffern, und der Physik (Rapier, WebAssembly);
- `tickP95Ms`, `tickMaxMs`, `dropped`: Tick-Zeit und verworfene Schritte der letzten 600 Ticks.

Speicher nach Spielern (heutige Welt, Entwicklungsrechner): leer ≈ 0,2 GB (physischer Speicher, `footprint`; RSS
≈ 0,4 GB), mit 60 Spielern um den Spawn ≈ 40 Chunks und ≈ 0,4–0,5 GB (RSS bis ≈ 0,8 GB), 60 Spieler in fünf Gruppen
über 3 km ≈ 136 Chunks und ≈ 0,6 GB. **Der Speicher der Physik (`wasmMb`) wächst nur:** Gehen die Spieler, kommen
JS-Heap und Raum-Zustand zurück, der Physik-Speicher bleibt auf seinem Höchststand (nach 60 Bots ≈ 0,4 statt 0,2 GB).
Wie hoch der wird, hängt davon ab, wie viele Chunks gleichzeitig geladen waren – bei Spielern überall in der Stadt bis
zum Bedarf der ganzen Welt (wie `NN_ACTIVE=all`, ≈ 1,8 GB). Ein Neustart setzt ihn zurück.

Umgebungsvariablen:

| Variable | Standard | Bedeutung |
| --- | --- | --- |
| `PORT` | 2567 | Port im Container |
| `MAX_PLAYERS` | 60 | gleichzeitige Spieler; bis 100 möglich, 100 nur auf einem schnelleren Einzelkern |
| `NN_MAX_PLAYERS` | – | nur Entwicklungsmodus: Spielerzahl für Lasttests über 100 hinaus (bis 250); gilt statt `MAX_PLAYERS` |
| `PUBLIC_URL` | – | nur nötig, wenn die Spiel-Verbindung über eine andere Adresse laufen soll als die Seite (z. B. `spiel.example.org`); ohne Angabe nutzt der Client die Adresse der Seite |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |
| `WORLD_URL` | – | öffentliche Adresse der Welt im Objektspeicher (z. B. `https://jeck-city.nbg1.your-objectstorage.com/`); die Browser laden die Welt dann von dort, der Server prüft beim Start im Hintergrund, ob sie dort liegt (`worldPublished` in `/healthz`). Ohne Angabe liefert der Server die Welt selbst aus (Image mit `WORLD_FILES=full`) |
| `RESTART_NOTICE_S` | 60 (Entwicklung: 0) | Sekunden Countdown, den Spieler vor einem Neustart sehen (0–600). Bei `SIGTERM` (`docker stop`) kündigt der Server den Neustart an und beendet sich erst danach; ohne Spieler sofort |
| `NN_ACTIVE` | `players` | `players`: nur die Chunks um die verbundenen Spieler; `all`: alle Chunks ab dem Start, wie vor dem Laden nach Spielern (Vergleiche, Notausgang; braucht etwa 1,7 GB und einige Sekunden Start) |
| `NN_WEATHER` | `live` | `live`: alle 15 min von Open-Meteo; `off`: kein Abruf, klares Wetter; im Entwicklungsmodus auch ein festes Wetter: `clear`, `cloudy`, `mist`, `fog`, `drizzle`, `rain`, `heavyrain`, `snow` |

Ohne Docker: ein bloßes `npm start` ohne `NODE_ENV=production` startet den Server im Entwicklungsmodus (Teleport, Fliegen, Schreib-Hooks für Tests). In Produktion immer `NODE_ENV=production` setzen; das Docker-Image tut das.

Mindestgröße: 2 dedizierte vCPU mit hohem Einzelkern-Takt und 2 GB RAM für 60 Spieler; weil der Physik-Speicher bei weit
verteilten Spielern bis ≈ 1,8 GB wachsen kann (siehe oben), besser 4 GB. Die Simulation läuft auf einem Kern; Messwerte und Lasttest:
`docs/superpowers/notes/2026-11-15-multiplayer-loadtest.md` (`npm run loadtest`).

Lasttest (`apps/server/src/bots/loadtest.ts`) gegen einen Server im Entwicklungsmodus, der mit `NN_JOIN_PER_MIN=10000`
gestartet ist (alle Bots kommen von einer Adresse) und dieselbe Welt liest (`NN_WORLD_DIR`):

```sh
npm run loadtest -- --url ws://localhost:2567 --bots 60 --minutes 4 --seed 1 [--spread 300] [--heli 0]
```

- `--bots`: mehr als 60 Bots braucht einen Server mit `NN_MAX_PLAYERS=<n>` (nur im Entwicklungsmodus, bis 250; in
  Produktion bleibt es bei `MAX_PLAYERS`, höchstens 100).
- `--spread <Meter>`: bis 300 eine Gruppe um den Spawn (wie bisher, dieselben Bots und Fahrzeuge); größer verteilt der
  Lasttest die Bots gleichmäßig auf mindestens Spread/600 Gruppen um Chunks mit Autos und Rädern im Umkreis von Spread
  Metern um den Spawn (aus dem Seed gewählt, möglichst 600 m auseinander).
- `--heli <Anteil>`: dieser Anteil der Bots steigt in einen Hubschrauber, steigt auf und fliegt gerade Linien über die
  Karte, an der Weltgrenze kehrt er um. Es gibt nur so viele Flieger wie geparkte Hubschrauber (in der Welt einer);
  die übrigen fahren Auto. Die Auswertung sagt, wie viele wirklich geflogen sind.
- Die Auswertung nennt neben den Kriterien (Tick-p95, verworfene Ticks, Bandbreite – p95 über die Sekunden aller
  Clients zusammen und p95 des schlechtesten Clients, beide unter 50 KB/s –, RSS-Wachstum, alle verbunden und
  `needLoads` = 0 ab dem Ende der Beitritte; „n/a“ gegen einen Server ohne dieses Feld) den Median und p99 der
  10-s-Fenster, den längsten Tick (`tickMaxMs`), die meisten geladenen Chunks und den höchsten RSS.

Zum Vergleich (Entwicklungsrechner, 05.12.2026, heutige Welt): 60 Bots Tick-p95 9,1 ms, 39 Chunks, 18,5 / 21,7 KB/s;
mit `--heli 0.2` 10,4 ms, 60 Chunks, 18,3 / 22,3 KB/s; 120 Bots 15,1 ms (Budget 16,7 ms), 35,8 / 40,3 KB/s; in jedem
Lauf `needLoads` 0 und höchstens ≈ 0,65 GB RSS.

Logs enthalten keine Klartext-IP, sondern einen gesalzenen SHA-256-Präfix.

### Welt im Objektspeicher

Die Welt (über 1 GB) muss nicht im Image liegen: Sie liegt in einem S3-kompatiblen Bucket (Hetzner Object Storage),
das Image enthält nur die Server-Dateien (`WORLD_FILES=server`), und mit `WORLD_URL` laden die Browser die Welt direkt
aus dem Bucket. Die GitHub Action tut das nur, wenn die Repository-Variable `WORLD_URL` gesetzt ist: Dann baut sie die
Welt direkt in den Bucket (`--bucket`, siehe unten) und baut das schlanke Image. Ohne die Variable baut sie wie bisher
das Image mit der ganzen Welt (`WORLD_FILES=full`) und veröffentlicht nichts. Die Objekte heißen nach dem Hash ihres
Inhalts (`objects/<hh>/<hash>.<ext>`) und werden nie überschrieben; unveränderte Dateien lädt der Browser also aus seinem
Cache, und ein neues Veröffentlichen lädt nur geänderte Dateien hoch. `worlds/<welt-hash>.json` wird zuletzt geschrieben.

Einrichten:

1. Bucket anlegen und **öffentlich lesbar** machen.
2. CORS-Regel setzen, sonst dürfen Browser die Welt nicht vom Bucket laden (`deploy/object-storage-cors.json`, erlaubt
   `GET`/`HEAD` von jeder Herkunft), z. B. mit der AWS CLI:
   ```
   aws s3api put-bucket-cors --bucket <bucket> --cors-configuration file://deploy/object-storage-cors.json --endpoint-url <S3_ENDPOINT>
   ```
   oder mit s3cmd und derselben Regel als XML: `s3cmd setcors deploy/object-storage-cors.xml s3://<bucket>`.
   **Stand:** Beim Hetzner-Bucket `jeck-city` wurde das Setzen mit `AccessDenied` abgelehnt (Schlüssel des Projekts) –
   noch offen. Solange die Regel fehlt, können Browser die Welt nicht aus dem Bucket laden: `WORLD_URL` weder in
   Produktion noch als Repository-Variable setzen; die Action baut dann das volle Image.
3. Zugangsdaten zum Veröffentlichen: lokal in `.env` im Repository-Wurzelverzeichnis (nicht im Repository), in der
   GitHub Action als Secrets gleichen Namens; die öffentliche Adresse als Repository-Variable `WORLD_URL`:
   ```
   S3_ENDPOINT=https://nbg1.your-objectstorage.com
   S3_REGION=nbg1
   S3_BUCKET=jeck-city
   S3_ACCESS_KEY_ID=…
   S3_SECRET_ACCESS_KEY=…
   ```
4. Auf das schlanke Image umstellen, in dieser Reihenfolge:
   1. Zuerst auf dem Server `WORLD_URL` in `deploy/.env` setzen und `docker compose up -d game` (die Welt des
      laufenden Images muss dann schon im Bucket liegen: vorher `npm run world:publish` oder
      `npm run pipeline -- --bucket`; `/healthz` zeigt
      `"worldPublished":true`).
   2. Erst danach die Repository-Variable `WORLD_URL` setzen: Ab dann baut die Action schlanke Images
      (`WORLD_FILES=server`). Ein schlankes Image ohne `WORLD_URL` verweigert den Start – deshalb muss der Server die
      Adresse schon haben, bevor das erste schlanke Image kommt.

Veröffentlichen, am besten gleich beim Bauen (so tut es die Action bei gesetzter Repository-Variable `WORLD_URL`):

```
npm run pipeline -- --bucket
```

Jede fertige Datei wird noch während des Laufs unter ihrem Inhalts-Hash hochgeladen (bis zu acht zugleich; was der
Bucket schon hat, nicht noch einmal), mit derselben Kodierung wie bei `world:publish` (Brotli, wo kleiner). Die
Vermerke, welcher Chunk aus welchen Eingaben gebaut wurde, liegen im Bucket unter `builds/<Gebiet>.json`: Ein Lauf auf
einem frischen Rechner (der Action) baut keinen Chunk, den der Bucket schon hat. Ein Vermerk wird erst in den Bucket
geschrieben, wenn alle Dateien, die er nennt, dort liegen; `worlds/<welt-hash>.json` zuletzt, nachdem eine letzte
Auflistung jedes Objekt der Welt gefunden hat. Lokal (Standard `apps/client/public/world`, oder `--out`) bleiben nur die
Dateien, die der Server liest: `index.json`, `manifest.json` und die `sim_*.bin` – Kacheln, die nicht neu gebaut
werden, werden dafür aus dem Bucket geholt, sonst nichts. Alle anderen Weltdateien eines früheren lokalen Laufs
löscht der Lauf am Ende aus dem Ordner (sie passten nicht mehr zur neuen `index.json`). **Ohne `--out` ist das der
Standardordner:** `apps/client/public/world` verliert dabei alle Chunk-GLBs, Modelle, Objekt- und Kartendateien, und
ein Entwicklungs-Stack ohne `WORLD_URL` (`npm run dev`) zeichnet keine Stadt mehr, bis ein lokaler Lauf ohne
`--bucket` sie wieder schreibt. Wer die lokale Welt behalten will, baut mit `--bucket --out <anderer Ordner>`.
Ein abgebrochener Lauf hinterlässt höchstens Objekte, die keine Welt nennt (`world:prune` räumt sie auf); der nächste
Lauf lädt nur hoch, was fehlt. Die Zugangsdaten kommen aus der Umgebung oder aus `.env`. Die Vermerke in
`data/cache/builds/` gelten dabei nur für Chunks, zu denen der Bucket keinen Vermerk hat, und werden nicht verändert.

Gemessen (Dezember 2026, heutiges Spielgebiet): Der erste Lauf in einen leeren Bucket lädt 3211 Objekte hoch (≈ 1,08 GB
wie abgelegt; 398 s gegen einen Test-Bucket auf der Platte, Spitze 2,5 GB). Ein zweiter Lauf auf einem leeren Ordner
gegen den vollen Bucket baut keinen Chunk, lädt nichts hoch und holt nur die 1046 `sim`-Kacheln (54 MB wie abgelegt;
≈ 4 min Rechenzeit) – auch gegen den echten Bucket so geprüft.

Eine vorhandene Welt nachträglich veröffentlichen geht weiterhin:

```
npm run pipeline         # oder eine vorhandene Welt
npm run world:index      # nur für einen Weltordner ohne index.json (die Pipeline schreibt ihn selbst)
npm run world:publish
```

Alte Welten aufräumen: behält die laufende Welt (aus `/healthz` des Live-Servers) und die letzten fünf. Erst ohne
`--delete` ansehen, was entfernt würde, dann mit `--delete` löschen; nicht während eines Veröffentlichens oder eines
Laufs mit `--bucket` laufen lassen (dieser könnte sonst vor `worlds/<welt-hash>.json` abbrechen). Die Vermerke unter `builds/`
bleiben; nennt einer ein entferntes Objekt, wird sein Chunk beim nächsten Lauf neu gebaut.
Objekte, die jünger als 24 Stunden sind, bleiben in jedem Fall liegen (ein Veröffentlichen könnte sie gerade brauchen);
die Ausgabe listet sie gesondert.

```
npm run world:prune -- --live https://<domain>/healthz
npm run world:prune -- --live https://<domain>/healthz --delete
```

### Reverse Proxy

Den Container-Port nur lokal oder im privaten Netz veröffentlichen (`-p 127.0.0.1:2567:2567`) und TLS in einem Reverse Proxy
beenden. Der Server nimmt die Adresse des Spielers für die Beitrittsgrenze (5 pro Minute und Adresse) aus `X-Forwarded-For`/`X-Real-IP`.
Wäre der Port direkt erreichbar, könnte jeder diesen Header fälschen und die Grenze umgehen.
Beispiel mit Caddy: `deploy/Caddyfile.example`. WebSockets laufen ohne weitere Einstellung durch.

### Mit Docker Compose und Caddy (empfohlen)

`deploy/` enthält eine fertige Kombination aus Spiel-Container und Caddy, der HTTPS-Zertifikate von Let's Encrypt
automatisch holt und erneuert. Der Spiel-Container veröffentlicht keinen Port, nur Caddy erreicht ihn.

Voraussetzungen auf dem Server: Docker mit Compose-Plugin, ein DNS-Eintrag (A/AAAA) der Domain auf den Server, Ports
80 und 443 (TCP, für HTTP/3 auch 443/UDP) offen.

1. `deploy/` auf den Server kopieren (`docker-compose.yml`, `Caddyfile`, `.env.example`), z. B. nach `/opt/nippes`.
2. Einstellungen anlegen und anpassen:
   ```
   cd /opt/nippes
   cp .env.example .env
   nano .env            # DOMAIN=spiel.example.org, IMAGE=ghcr.io/dnl-jst/nippes-nights:latest, MAX_PLAYERS=60,
                        # WORLD_URL (siehe „Welt im Objektspeicher“), RESTART_NOTICE_S=60
   ```
3. Ist das Image privat, einmal bei der GitHub Container Registry anmelden (Token mit `read:packages`):
   ```
   echo <TOKEN> | docker login ghcr.io -u <github-name> --password-stdin
   ```
4. Starten und prüfen:
   ```
   docker compose up -d
   docker compose logs -f caddy      # Zertifikat geholt? ("certificate obtained successfully")
   curl https://spiel.example.org/healthz
   ```

Aktualisieren auf ein neues Image (gebaut von der GitHub Action `.github/workflows/docker-image.yml` für jeden Tag
`v*` – Image-Tags `1.2.3` und `1.2` – und bei manuellem Start unter Actions → Docker image → Run workflow; ein
manueller Lauf auf `main` setzt `latest`, nicht jeder Push auf `main`):

```
docker compose pull game && docker compose up -d game
```

Compose gibt dem alten Container 90 s (`stop_grace_period`): Spieler sehen vorher 60 s lang einen Countdown
(`RESTART_NOTICE_S`), und ihre Seite lädt nach dem Neustart von selbst neu.

Das Volume `caddy_data` enthält die Zertifikate: nicht löschen, sonst holt Caddy neue und läuft bei häufigen Neustarts in
die Rate-Limits von Let's Encrypt. Lokal ausprobieren lässt sich alles mit `DOMAIN=localhost` (Caddy stellt dann ein
eigenes Zertifikat aus, der Browser warnt einmal).

### Aktualisieren

Neues Image bauen (`npm run pipeline` nur, wenn sich die Welt geändert hat), dann den Container ersetzen:

```
docker build -f apps/server/Dockerfile -t nippes-nights .
docker stop -t 90 nippes && docker rm nippes
docker run -d --name nippes --restart unless-stopped -p 127.0.0.1:2567:2567 -e MAX_PLAYERS=60 nippes-nights
```

`docker stop` schickt `SIGTERM`: Der Server kündigt den Neustart an, die Spieler sehen 60 s lang (`RESTART_NOTICE_S`)
einen Countdown, danach beendet er sich. `-t 90` lässt ihm dafür Zeit (der Standard von 10 s würde ihn vorher
abbrechen); ohne Spieler beendet er sich sofort. Nach dem Neustart lädt ein offener Client die Seite von selbst neu.
`RESTART_NOTICE_S` muss kleiner bleiben als diese Wartezeit (`-t` bzw. `stop_grace_period`), sonst bricht Docker den
Countdown ab.

**Umstieg mit Docker Compose:** Vor dem ersten Image mit Countdown die neue `deploy/docker-compose.yml`
(`stop_grace_period: 90s`) auf den Server kopieren. Mit der alten Datei gibt Docker dem Container nur die
Standard-Wartezeit von 10 s und beendet den Server 10 s nach Beginn des 60-s-Countdowns hart.
