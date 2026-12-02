# Tiled World Stage 2 (tile format, access layer, wide ids, client loads by position) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The world is delivered as one `sim_ix_iz.bin` per 200 m chunk (terrain, prepared collision, objects with final poses) plus map tiles; client and server read it through one shared layer; the client loads only its surroundings before the game starts.

**Architecture:** The pipeline keeps planning globally and writes per-chunk tiles from the finished terrain file, the global collision soup and the object lists. `packages/shared/src/world/` holds the tile codec, the chunk directory (ids), the tile source, the active set and a `TiledWorld` that adds and removes a chunk's heightfield, collision pieces and objects in the physics world. The server uses the same layer with "active = every chunk" (its behaviour does not change in this stage); the client uses it with an active set around the player.

**Tech Stack:** TypeScript, Rapier (`@dimforge/rapier3d-compat` 0.21), Colyseus schema, three.js, Vitest, Playwright check scripts.

**Spec:** `docs/superpowers/specs/2026-11-24-tiled-world-design.md` (sections "Das Weltformat", "Was global bleibt", "Gemeinsame Zugriffsschicht", "Client", "Server", "Baustufen" → Stufe 2, "Prüfungen und Budgets", appendix). Spike result: `packages/shared/src/physics/seam.test.ts` and its report (summarised under "Decisions").

## Global Constraints

- Chunk size 200 m (`CHUNK_SIZE`); terrain raster 1 m; heights quantised to 1 cm. **Decoded heights of a tile are bit-identical to today's `terrain.bin`** for the same cells.
- Collision pieces: no zero-area triangles, edges ≤ `TUNING.world.maxTriangleEdge` (32 m), at most 1500 triangles per piece (`MAX_PIECE_TRIANGLES`).
- Kerb/pavement collision stays within today's deviation from the draped terrain (tolerance 2 cm; today p99 ≈ 2 cm, max ≈ 11 cm).
- Active-set distances as `CityTiles` today: need 160 m, want 260 m, drop 400 m.
- A terrain query outside the loaded tiles is a programming error and throws; it is never clamped silently.
- Ids of cars, bikes and lamps are 32 bit on the wire and in the room state; players' map positions are 32 bit. `PROTOCOL_VERSION` becomes 7.
- Snapshot ranges stay: positions ±83 km, height ±327 m, terrain span 655 m.
- Client: no frame longer than 50 ms caused by loading, measured on the development machine.
- Server in this stage: loads every tile at start; tick loop and behaviour unchanged.
- The version in the root `package.json` is not changed (no release). No push, no CI run, no `WORLD_URL` change by a task.
- Agents never read `.env`, never touch `data/reference/world-0|world-1`, never kill processes by name, and use ports 2610–2619 for their own servers (2567/5173 belong to the user).
- Only one pipeline run at a time (`node scripts/pipeline-peak.mjs --max 4096 -- --out data/reference/<run>`); delete your run folder afterwards.

## Decisions (made while planning; record them in the spec in Task 11)

- **D1 Seam solution (from the spike).** Shared border samples alone jolt a car body on a seam (up to 18.7 cm / 178 mrad on real terrain) and depend on load order. What holds: each chunk's heightfield reaches **8 cells beyond the chunk on every side** (217 × 217 samples), and a contact-pair hook gives every dynamic body contacts with **one** field only — the field of the chunk its centre is in, switching 3 m past the border. `PhysicsWorld.step` passes an `EventQueue` and the hooks (rapier.js 0.21 ignores hooks without a queue).
- **D2 Tolerance.** The spec's 1 cm / 0.002 rad is not reachable in every case even without a seam (the same single field centred elsewhere deviates by up to 58.7 cm for the bike at 40 km/h). The permanent seam test passes a case within the tolerance or within twice the measured noise floor. What matters for the game is that client and server build the same fields — they do, from the same tiles.
- **D3 Terrain encoding.** A tile's terrain section stores the terrain file's `base` (float64) and uint16 cm exactly as `terrain.bin` does, so decoding is bit-identical by construction. The lattice is the absolute centimetre lattice already (`base` is a multiple of 1 cm); "absolute rounding" needs no change of values.
- **D4 Kerb refinement stays a global pipeline step** (the spec allows it); its triangles are distributed to chunks by centroid afterwards. The collision of the tiles is therefore the same triangle set as today.
- **D5 Prepared collision.** The preparation (`dropZeroAreaTriangles`, `subdivideLargeTriangles`, 100 m tiles, `splitDenseTiles`) moves out of `createPhysicsWorld` into a pure shared module that the pipeline calls; the pieces of all tiles together are the pieces `createPhysicsWorld` builds today.
- **D6 Object poses are computed in the pipeline** with the same shared functions the server uses today (`heightAt`, `parkedPose`, `surfaceBelow` against a Rapier world of the chunk and its eight neighbours).
- **D7 Ids.** Global id = sum of the counts of all chunks before it in the directory (sorted by `iz`, then `ix`) + index in the chunk. The cargo bike at the spawn is no longer `bikes[0]`: the manifest names it (`spawnBike`).
- **D8 Old and new files coexist** from Task 3 until Task 11 removes the old ones, so every task leaves a running game.

## Review Focus

- A player or camera placed far from every loaded tile (join, dev teleport, respawn, a server correction): the game waits for the surroundings instead of falling through the ground or throwing.
- A tile download that fails or arrives late while the player moves on: retried, the player is not simulated on missing ground, no endless spinner.
- An object id from the server whose chunk is not loaded on the client (a displaced car, a ridden bike, a fallen lamp): drawn from the server's pose, never an index error.
- A chunk at the edge of the world or with no objects, no collision or no neighbours (ring samples beyond the terrain): tile still valid, counts zero.
- A world with more than 65 535 objects of one kind, and ids above 32 767: encoded and decoded exactly (no silent clamping as the u16 writer does today).

---

### Task 1: Tile codec and chunk directory

**Files:**
- Create: `packages/shared/src/world/simtile.ts`, `packages/shared/src/world/directory.ts`, tests beside them
- Modify: `packages/shared/src/assets/manifest.ts` (manifest version 3 type and parser, alongside version 2), `packages/shared/src/index.ts`

**Interfaces — Produces:**
- `SIM_TILE_VERSION = 1`, `TERRAIN_RING = 8`, `simTileFile(ix: number, iz: number): string` → `sim_<ix>_<iz>.bin`
- `type SimTile = { ix: number; iz: number; terrain: TerrainGrid /* 217×217 where the world has cells, x0 = ix*200-8 */; pieces: Piece[]; vertices: Float32Array; objects: TileObjects }`
- `type TileObjects = { lamps: { x; y; z }[]; trees: { x; y; z }[]; parked: { x; y; z; qx; qy; qz; qw; heading; color; type }[]; bikes: { x; y; z; heading; type; color; down }[]; racks: { x; y; z; heading; kind }[]; shops: WorldManifest['shops']; tramStops: { name; x; y; z; heading }[] }`
- `encodeSimTile(t: SimTile, base: number): ArrayBuffer`, `decodeSimTile(buf: ArrayBuffer): SimTile` — magic `NNS1`, version, section table (id, offset, length) so unknown sections are skipped; terrain as `base` float64 + uint16 cm; collision vertices int32 cm delta-coded as `collision.bin`; pieces as (x0, z0, size, index count, indices).
- `type ChunkEntry = { key: string; ix: number; iz: number; glb: { file; bytes } | null; sim: { file; bytes }; cars: number; bikes: number; lamps: number }`
- `class ChunkDirectory { constructor(chunks: readonly ChunkEntry[]); readonly chunks; entry(key): ChunkEntry | undefined; firstId(kind: 'car' | 'bike' | 'lamp', key: string): number; locate(kind, id: number): { key: string; index: number }; total(kind): number; near(x, z, radius): ChunkEntry[] /* spatial lookup, not a scan */ }`
- `WorldManifestV3`: `version: 3`, global fields as today (origin, chunkSize, spawn, boundary **with heights** `[x, y, z][]`, model lists, `transit`, `datum`, `farGroundY`, `attribution`, `models`), `chunks: ChunkEntry[]`, `spawnBike: number | null`, `mapTiles: { size: 1000; tiles: { key; file; bytes }[]; overview: { file; bytes } }`; no `lamps/trees/parked/bikes/bikeRacks/shops/tramStops/terrain/transitCollision`. `parseManifest` accepts 2 and 3 (discriminated on `version`).

- [ ] Tests first: round trip of a tile with all sections; a tile with empty sections; decoded terrain bit-identical to `decodeTerrain` of the same cells (property test over random uint16 and several `base` values); an unknown section is skipped; truncated and wrong-magic buffers throw with the file name in the message; directory `firstId`/`locate` inverse of each other over random counts including zero-count chunks and totals above 65 535; `locate` with an id ≥ total throws; `near` equals a brute-force scan.
- [ ] Implement, run `npx vitest run packages/shared/src/world packages/shared/src/assets`, `npm run typecheck`, commit.

### Task 2: Collision preparation as a pure shared module

**Files:**
- Create: `packages/shared/src/world/prepare.ts` (+ test)
- Modify: `packages/shared/src/physics/world.ts` (calls the module; behaviour unchanged)

**Interfaces — Produces:**
- `prepareCollision(vertices: Float32Array, indices: Uint32Array): { vertices: Float32Array; pieces: Piece[] }` — exactly today's sequence from `createPhysicsWorld`.
- `chunkPieces(prepared, ix, iz): { vertices: Float32Array; pieces: Piece[] }` — the pieces whose 100 m tile lies in the chunk, vertices compacted.
- `Piece`, `Tile`, `COLLISION_TILE`, `MAX_PIECE_TRIANGLES` exported from here.

- [ ] Tests first: on a synthetic mesh spanning several chunks, the union of `chunkPieces` over all chunks equals `prepareCollision`'s pieces (same triangles, each in exactly one chunk — "nichts doppelt, nichts verloren"); a triangle whose centroid lies exactly on a chunk line goes to one chunk; `createPhysicsWorld` builds the same number of colliders with the same triangle counts as before (pin against the current code before changing it).
- [ ] Implement by moving code, no behaviour change; `npx vitest run packages/shared/src/physics packages/shared/src/world`; commit.

### Task 3: Pipeline writes tiles, directory and map tiles (old files stay)

**Files:**
- Create: `packages/pipeline/src/tiles/simtiles.ts`, `packages/pipeline/src/tiles/objects.ts`, `packages/pipeline/src/tiles/maptiles.ts` (+ tests)
- Modify: `packages/pipeline/src/main.ts`, `packages/pipeline/src/worldindex.ts` (`beginWorldWrite` also removes `sim_*.bin` and `map_*.json`), `packages/pipeline/src/compare/compare.ts` (explain `sim_*.bin`)

**Interfaces — Consumes:** Task 1 codec, Task 2 `prepareCollision`/`chunkPieces`; the T3 `TerrainFile` (`window`), the global collision (`buildCollision` result merged with the transit collision), the object lists `main.ts` puts into the manifest today.
**Produces:** in the world folder, besides today's files: `sim_<ix>_<iz>.bin` for every chunk of the directory (every chunk that has a GLB, collision or an object), `map_<kx>_<kz>.json` (1 km, same item shapes as `map.json`, an item is in every tile its bounding box touches) and `map_overview.json` (boundary, water, tram, tram stops, roads of the kinds drawn when zoomed out), and `manifest3.json` (the version 3 manifest; `manifest.json` stays version 2 until Task 11).

- [ ] Tests first (small synthetic world through the real functions): the terrain section of chunk (ix, iz) equals `file.window` of its cells plus ring, clipped at the terrain's edge; the sum of every object count over all tiles equals the planned lists; an object exactly on a chunk line is in one tile; object heights equal what the server computes today (`heightAt` for lamps/trees, `parkedPose` for cars, `surfaceBelow` for bikes and racks) — for bikes and racks on a fixture with a kerb and a deck above ground; a chunk at the edge with no neighbours works; building the same chunk in a small and in a larger synthetic world gives the same bytes ("Unabhängigkeit von der Fläche"); every map item of `map.json` appears in at least one tile.
- [ ] Implement. Object poses per chunk: one Rapier world from the pieces of the chunk and its eight neighbours and their terrain windows; free it before the next chunk. Memory must stay under the 4 GB bound.
- [ ] One full run (`--out data/reference/run-s2-t3`): `world:compare` against `data/reference/world-1` must report the old files identical (`chunk_*.glb`, `collision.bin`, `terrain.bin`, `map.json`, `manifest.json` …) and only new files added; report peak RSS, run time, total size and count of the new files, and the largest `sim_*.bin`. Copy the result to `apps/client/public/world` only if the user's dev server is not running from it — otherwise leave it in the run folder and say so.
- [ ] Commit.

### Task 4: Tiled terrain in the physics world

**Files:**
- Create: `packages/shared/src/world/fields.ts` (+ test); move the proven parts of `physics/seam.test-util.ts` here
- Modify: `packages/shared/src/physics/world.ts` (`PhysicsWorld.terrain` becomes `{ isField(handle: number): boolean; open(x, z): boolean }`, `step` with event queue and hooks), `physics/character.ts`, `physics/bike.ts`, `apps/client/src/camera.ts`, `apps/client/src/ragdoll.ts`

**Interfaces — Produces:**
- `class TerrainFields { constructor(pw: PhysicsWorld); add(ix, iz, terrain: TerrainGrid): void; remove(ix, iz): void; has(ix, iz): boolean; heightAt(x, z): number /* throws outside */; normalAt(x, z); gridAt(x, z): TerrainGrid }` — heights and normals are read from the tile that owns the cell (not from a ring), so two tiles never disagree.
- The one-field rule as a physics hook installed by `TerrainFields` (owner by the body's centre, 3 m hysteresis).

- [ ] Tests first: `seam.test.ts` runs against `TerrainFields` instead of the spike helper (all 79 cases, D2's criterion); adding fields in reverse order changes a prediction window by at most 1 cm; `heightAt` over fields equals `heightAt` on the whole grid for random points including on chunk lines and corners; a query in a chunk that is not loaded throws naming the chunk; the stairwell exemption works with a character walking down an opening that straddles a chunk line; after `remove` no collider of the chunk remains (collider count back to the start).
- [ ] Implement; existing physics tests stay green with the single-field path untouched (`createPhysicsWorld(c, terrain)` keeps working until Task 11). Commit.

### Task 5: Wide ids on the wire and in the room state

**Files:** `packages/shared/src/net/codec.ts`, `packages/shared/src/net/constants.ts`, `apps/server/src/state.ts`, their tests, `packages/shared/src/plates.ts`

- [ ] Tests first: snapshot round trip with car, bike and lamp ids 70 000 and 2 147 483 647 in every place an id occurs (own state, cars, riders, bikes, lamps, lamp event); a list of 70 000 lamps down is not cut at 65 535; a value outside its range throws instead of clamping (ids and counts; positions keep their clamping); room state `carId`, `bikeId`, `mapX`, `mapZ` hold 100 000; `plateText` is defined for ids above 10 000 (still four digits; duplicates are acceptable and documented).
- [ ] Implement: ids u32, list counts u32 where a list can exceed 65 535, schema `int32`; `PROTOCOL_VERSION = 7`. Report the snapshot size change for a typical round (bytes per car, bike, lamp). Commit.

### Task 6: Chunk-wise objects in the simulation

**Files:**
- Create: `packages/shared/src/world/tiled-world.ts`, `packages/shared/src/world/source.ts`, `packages/shared/src/world/active.ts` (+ tests)
- Modify: `packages/shared/src/physics/props.ts`, `packages/shared/src/sim/cars.ts`, `packages/shared/src/physics/parkedbikes.ts`, `packages/shared/src/sim/world-sim.ts`, `sim/resets.ts`, `sim/snapshot.ts`, `sim/assets.ts`, `sim/fixture.test-util.ts`

**Interfaces — Consumes:** Tasks 1, 2, 4. **Produces:**
- `interface TileSource { load(key: string): Promise<SimTile> }`; `memorySource(tiles)`, `fileSource(read: (file) => Promise<ArrayBuffer>, dir: ChunkDirectory)`.
- `class ActiveSet { constructor(dir: ChunkDirectory, o?: { need: 160; want: 260; drop: 400 }); plan(points: readonly XZ[]): { need: string[]; want: string[]; drop: string[] } }` — by chunk rectangle distance, through `dir.near`.
- `class TiledWorld { static create(pw, manifest: WorldManifestV3, source: TileSource): TiledWorld; addChunk(tile: SimTile): void; removeChunk(key: string): void; loaded(key): boolean; readonly fields: TerrainFields; ensure(points, budgetMs): Promise<void> /* need: all now; want: within budget */; onChunk: (key, added: boolean) => void }`
- `StreetProps`, `CarPool`, `ParkedBikes`, `BikeRacks` get `addChunk(firstId, objects)` / `removeChunk(firstId, count)`; they are keyed by global id and hold only loaded chunks plus displaced objects (a car that is occupied or moved, a ridden or moved bike, a fallen lamp keeps its state when its chunk unloads and has no body).
- `WorldSim.create(world: { manifest: WorldManifestV3; source: TileSource }, opts: { active: 'all' | 'players'; … })`; `WorldAssets` and the version 2 path remain until Task 11.
- `fixtureWorld()` in `fixture.test-util.ts`: the fixture as tiles (same content as `fixtureAssets()`).

- [ ] Tests first: every existing sim suite (`world-sim`, `cars`, `world-sim-bikes`, `resets`, `snapshot`, `replay`, `collisions`, `spawn`) runs on `fixtureWorld()` with `active: 'all'` and, where the real world exists, on the real tiles — same expectations as today; with `active: 'players'` a car that drove away from its chunk keeps its pose after the chunk unloads and gets its body back when a player comes near; a removed and re-added chunk restores exactly the undisplaced objects; an id whose chunk is not loaded is answered from the displaced state or the tile's home pose, never an exception; `addPlayer` at a point without loaded tiles resolves only after `ensure`; a tile that fails to load rejects with the chunk key and leaves the world consistent.
- [ ] Prediction parity: the replay/prediction tests pass with client-style (`players`) and server-style (`all`) worlds side by side.
- [ ] Implement. No per-tick loop over all objects is added; loops that exist today may stay in this stage (Stage 3 removes them) but must iterate loaded and displaced objects only where the data structure already allows it. Commit.

### Task 7: Server on the tile layer

**Files:** `apps/server/src/server.ts`, `room.ts`, `world-complete.ts`, `config.ts`, `apps/server/Dockerfile`, `packages/shared/src/assets/world-index.ts` (`SERVER_WORLD_FILES` becomes `isServerWorldFile(name)`: `index.json`, the manifest, `sim_*.bin`), `apps/server/src/bots/loadtest.ts`, tests

- [ ] Tests first: `room.test.ts` on the tile world (join, teleport, snapshot, world hash from `index.json`); start fails with a clear message when a tile named in the directory is missing or its hash differs; `isServerWorldFile` keeps exactly the files the server reads; `/healthz` unchanged.
- [ ] Implement: start reads `index.json`, the version 3 manifest and every tile (`active: 'all'`), in time slices so the event loop stays responsive; log start time and RSS.
- [ ] Measure on the real world against the previous commit: start time, idle RSS, tick p95 with the load test (`npm run loadtest -- --bots 60 --minutes 3` against a server on port 2610). Budget: not worse than before by more than 10 %; report the numbers. Commit.

### Task 8: Client loads tiles around the player

**Files:** `apps/client/src/boot.ts`, `apps/client/src/world-files.ts`, `apps/client/src/downloads.ts`, `apps/client/build/download-size.ts`, new `apps/client/src/sim-tiles.ts` (source over `WorldFiles`, decode in a worker), `apps/client/src/net/online-session.ts`, `apps/client/src/session.ts`, `packages/shared/src/sim/world-sim.ts` (reconcile waits), tests

- [ ] Tests first: boot fetches `index.json`, the manifest, the tiles and GLBs around the start and the map overview — and not `collision.bin`, `terrain.bin`, `transit-collision.bin`, `map.json` (assert on the recorded fetch list); the intro's start size counts `sim_*.bin` and `map_*.json` as streamed, the chunks around the spawn as start; a server correction or teleport to a far place holds the local simulation until `ensure` resolved and then continues without a jump back; a tile that fails is retried with the loader's backoff (5/15/45 s) and the player stops at the edge of loaded ground with a visible notice instead of falling; `heightAt` call sites of the client go through `TerrainFields` and tolerate "not loaded" where they are cosmetic (underground factor, light heights) by skipping the frame.
- [ ] Implement; tiles decode in a worker (transferables), collision pieces are built in time slices as today.
- [ ] Measure with `scripts/pop-in-check.mjs` (extend it: longest frame, and bytes fetched before `__nnReady`): download before the start (today ≈ 216 MB) and the longest frame during a 38 m/s flight. Budget: longest frame ≤ 50 ms caused by loading; report the start download. Commit.

### Task 9: Client draws objects per chunk

**Files:** `apps/client/src/props.ts`, `car.ts` (`ParkedCars`), `bikes/parked.ts` (`BikeView`), `lighting.ts`, `boundary-glow.ts`, `loader.ts` (chunk planning through `ChunkDirectory.near`), `game.ts` (`nearestStop`), tests

- [ ] Tests first: lamp, tree, rack, car and bike instances exist exactly for loaded chunks (plus displaced objects) and are released when the chunk unloads — buffers grow and shrink, none is sized by a world total (assert capacities after loading 9 chunks of a 1000-chunk directory); shop signs get one atlas per chunk, disposed with it; the nearest-lamp search for the light pool, `nearestStop`, and the chunk planning ask a spatial index (counting stub: no call visits more entries than the neighbourhood holds); the boundary glow and the boundary walls exist only near the camera/players; a fallen lamp from the server whose chunk is not loaded is ignored until the chunk arrives and then drawn fallen.
- [ ] Implement. Run the browser checks that touch these (`drive-check`, `ride-check`, `heli-check`, `car-shots`, `board-shots` — adapt them to read spawn, cars and bikes from the version 3 manifest and tiles through one helper `scripts/world-read.mjs`). Commit.

### Task 10: Map tiles in the client

**Files:** `apps/client/src/map/*` (`MapGrid` over loaded tiles, `BigMap`, `Minimap`, `StreetTracker`, labels), `packages/shared/src/assets/map.ts`, tests

- [ ] Tests first: the minimap and the street name work from the tiles around the player only; the big map draws the overview when zoomed out and requests the tiles of the visible rectangle when zoomed in (recorded requests equal the tiles the rectangle touches); an item that lies in several tiles is drawn once; a tile that is still loading shows the overview underneath instead of a hole; `map.json` is never requested.
- [ ] Implement; map tiles are cached while the big map is open and dropped with distance. Commit.

### Task 11: Remove the old format; docs; whole-stage checks

**Files:** pipeline `main.ts` (no `collision.bin`, `terrain.bin`, `transit-collision.bin`, `map.json`; the version 3 manifest is written as `manifest.json`; `--transit-only` reads and rewrites tiles or is removed if it cannot stay correct — say which and why), `packages/shared` (remove `WorldAssets`, the version 2 manifest parser, the single-heightfield path of `createPhysicsWorld`, `withTransitCollision`), `scripts/*.mjs`, `README.md`, the spec (note "Umgesetzt" for Stufe 2 with D1–D8 and the measured numbers), Dockerfile presence check, `compare.ts`

- [ ] Tests: no source file references the removed files or types (a guard test greps the tree, as `nogrid.test.ts` does); the seam test, the prediction tests and `room.test.ts` run on tiles only.
- [ ] One full pipeline run; report peak RSS, time, world size, file count, world hash; publish nothing.
- [ ] All browser checks against a dev server on ports 2610/5210: `drive-check`, `ride-check`, `mp-check`, `transit-check`, `chat-check`, `heli-check`, `ride-along-check`, `touch-check`, `restart-check`, `pop-in-check`, `fly-teleport-check`. Report each result.
- [ ] Final numbers against the start of the stage: download before the start, client memory after two minutes of flying, server start time, idle RSS and tick p95. Commit.
