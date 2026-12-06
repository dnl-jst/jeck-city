# Tiled World Stage 3 (server loads by players, no loops over the world, build only what changed) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The server's memory, start time and tick time depend on where players are, not on the size of the world; the pipeline rebuilds only chunks whose inputs changed and can upload tiles while building.

**Architecture:** Stage 2 left one shared tile layer (`packages/shared/src/world/`) that the server uses with `active: 'all'`. This stage first removes every per-tick or per-event pass over all objects (change sets and spatial indexes in the pools, the room syncing only displaced objects), then switches the server to `active: 'players'` with time-sliced loading. The pipeline gets a per-chunk note (hash of the chunk's inputs → its output files) kept locally and, with credentials, in the bucket; chunks whose note matches are not rebuilt.

**Tech Stack:** TypeScript, Rapier 0.21, Colyseus, Vitest, the existing load test (`apps/server/src/bots`), S3 store in `packages/pipeline/src/publish`.

**Spec:** `docs/superpowers/specs/2026-11-24-tiled-world-design.md` — sections "Server", "Die Pipeline" ("Nur Geändertes bauen", "Zwei Betriebsarten"), "Baustufen" → Stufe 3, "Prüfungen und Budgets", and the "Umgesetzt" note of Stufe 2 (what is still O(world), the A/B load test).

## Global Constraints

- Active-set distances: need 160 m, want 260 m, drop 400 m. Need is loaded immediately and completely, even if a tick takes longer; only need→want is preloaded in time slices. Nobody outruns the loading (helicopter 38 m/s); if the load test shows otherwise the distances grow with speed.
- Displaced objects (moved or occupied cars and bikes, lying lamps) stay in the room state whether or not their chunk is loaded; an object whose chunk is not loaded has no body and keeps its last pose.
- No step per tick, per sync, per snapshot round or per key press runs over all objects or all chunks of the world. A test proves it.
- A player placed anywhere (join, dev teleport, respawn) waits until the surroundings are loaded before being simulated.
- Budgets: idle RSS clearly below 1.9 GB (target: below 600 MB with no player); tick p95 under 60 bots not worse than `main` at 34500fc in a paired run on one machine (stage 2 measured ≈ +9 % mean cost — this stage must win it back); the load test also runs with 120 bots and reports the result.
- Client and server reach the same simulation result from the same tiles: every existing prediction and parity test stays green.
- Pipeline: same inputs, same file. A change of pipeline code rebuilds everything (intended). The world index stays flat and is written last; `worlds/<hash>.json` is uploaded last.
- Root `package.json` version unchanged. No push, no CI run, no `WORLD_URL` change by a task. Agents never read `.env`; steps that need bucket credentials are run by the controller.
- Agents' own servers: ports 2610–2619 / 5210–5219, stopped by pid; never kill by name; one pipeline run at a time; never touch `data/reference/world-0|world-1`.

## Review Focus

- A player who travels fast through chunks nobody else is in (helicopter, tram): ground and collision are there before they arrive, on the server and on their client alike; no fall-through, no tick over budget for long.
- Two players far apart, one leaves: the chunks only they needed are released (memory returns), displaced objects there keep their state, and a player arriving later finds them where they were left.
- A displaced object in an unloaded chunk whose reset timer expires, or that another player's client asks about: handled without loading the chunk or without a throw.
- A join or teleport while the target's tiles are still loading, followed immediately by a leave, a second teleport, or a kick: no figure without a seat, no seat without a figure.
- An interrupted or partly uploaded pipeline run in bucket mode: the bucket never names a world whose files are missing; the next run continues instead of starting over.

---

### Task 1: No passes over the world in the simulation and the room

**Files:** `packages/shared/src/sim/cars.ts`, `physics/parkedbikes.ts`, `physics/props.ts`, `sim/resets.ts`, `sim/world-sim.ts`, `sim/snapshot.ts`, `world/fields.ts`, `apps/server/src/room.ts`, tests; new `packages/shared/src/world/grid.ts`

**Interfaces — Produces:**
- `class SpatialGrid<T extends number> { constructor(cell: number); set(id, x, z): void; delete(id): void; near(x, z, r): T[] }` used by the pools for "near" queries.
- Pools: `displaced(): readonly number[]` (ids that are occupied/ridden/moved/down — maintained incrementally, sorted), `takeChanged(): number[]` (ids whose displaced state or pose bucket changed since the last call).
- `WorldSim.displaced(): { cars: readonly number[]; bikes: readonly number[]; lamps: readonly number[] }`.

- [ ] Tests first: a counting fixture world with 50 000 synthetic parked cars and bikes in loaded chunks — one tick, one `syncState`, one snapshot round, one `getIn`, one spawn test and one reset pass each touch fewer than 500 object entries (instrument the pools' accessors); results equal the current implementation on the existing fixtures (same displaced sets, same snapshot bytes, same `getIn` choice, same reset times); `assignOwners` and `settle` visit awake dynamic bodies only; `isParkedBike` is O(1).
- [ ] Implement: `updateProximity` through the grid around foci; `ResetTimers` over displaced ids; `room.syncState` over `displaced()` and `takeChanged()` instead of every id; `candidates`/`nearest`/`spawnTaken` through the grid; `lampsDown` kept sorted incrementally.
- [ ] Measure with the method of the stage 2 A/B (`.superpowers/.../ab-loadtest.md` is gone after stage 2 — the method is in the spec's Stufe 2 note): idle tick p95 and `syncState` ms per call before/after on the real world. Commit.

### Task 2: The server loads by players

**Files:** `apps/server/src/room.ts`, `server.ts`, `config.ts`, `packages/shared/src/world/tiled-world.ts`, `sim/world-sim.ts`, `apps/server/src/bots/*`, tests

- [ ] Tests first (strip world and fixture tiles): start loads the manifest and no tile; a join loads the need ring before the figure exists and the room keeps ticking for others meanwhile; two players 1 km apart — only their rings are loaded; one leaves — after the drop distance/time their chunks are gone (collider count and pool sizes back), displaced objects there keep pose and state, and a player arriving later sees them; a helicopter at 38 m/s for 60 s never stands on unloaded ground (server-side assertion each tick) and no tick exceeds 2× the budget; reset of a displaced object in an unloaded chunk; join-then-leave and teleport-then-teleport while loading (Review Focus); `/healthz` reports loaded chunk count.
- [ ] Implement: `active: 'players'` on the server with a per-tick loading budget (need now, want sliced); tile reads from disk are async and never block a tick for more than the need ring; trains and the boundary stay global.
- [ ] Measure: start time, idle RSS with 0 players, RSS and tick p95 with 60 bots around the spawn. Commit.

### Task 3: Load test for a streamed server

**Files:** `apps/server/src/bots/loadtest.ts`, `bots/bot.ts`, `bots/world.ts`, README section

- [ ] `--spread <metres>` places bot groups around several centres across the world (default 300 = today), `--bots` accepts more than 60 (raise the dev-mode join limits it needs), a `--heli` share flies straight lines; the report adds loaded chunks (max), RSS max, tick p95/p99 and the longest tick.
- [ ] Runs to report (paired, sequential, fresh server each, load average noted): 60 bots at the spawn — `main` 34500fc (temp worktree outside the repo, removed afterwards) vs this branch, three pairs; this branch with 120 bots, and with 60 bots spread over 3 km. State plainly whether the budgets hold. Commit.

### Task 4: Tiles that do not depend on the rest of the world; an objects file for drawing

**Files:** `packages/shared/src/world/simtile.ts`, new `world/objtile.ts`, `packages/pipeline/src/tiles/*`, `apps/client/src/draw-tiles.ts`, tests

- [ ] A tile's terrain section stores its own `base` (the tile's minimum floored to 1 cm) instead of the world's; decoded heights stay on the absolute centimetre lattice. Test: decoded Float32 values equal the stage 2 tile's for every cell of 20 real tiles, or differ by at most one float ulp — report which; the same chunk built in a world with a lower minimum elsewhere gives the same bytes.
- [ ] `obj_<ix>_<iz>.bin`: the tile's objects section alone (same codec, own magic); the directory names it; the client's draw side fetches it for chunks that are drawn but not simulated, and still takes objects from a sim tile it already has. Tests: draw-only chunks never request `sim_*.bin`; a chunk that becomes simulated later fetches its sim tile once; bytes fetched on the 38 m/s flight drop (report).
- [ ] One full pipeline run; world hash, sizes; all browser checks. Commit.

### Task 5: Build only what changed

**Files:** new `packages/pipeline/src/build/notes.ts`, `build/chunkinputs.ts`, `packages/pipeline/src/main.ts`, `chunks.ts`, tests

**Interfaces — Produces:** `chunkInputHash(ix, iz, plan): string` — SHA-256 over the code hash (`codeHash(CODE_ROOTS)`), the hashes of the raw files the chunk's buildings come from, the chunk's planned geometry and objects (canonical serialisation), the terrain window's content hash, and the format versions; `Notes { get(key): Note | undefined; set(key, note): void }` with `Note = { input: string; files: { name: string; hash: string; bytes: number }[] }`, stored under `data/cache/builds/` (one JSON per world area hash, written atomically).

- [ ] Tests first: a second run with unchanged inputs builds zero chunks and produces a byte-identical world; moving one lamp rebuilds exactly its chunk's sim/obj tile and no GLB; changing a building rebuilds the chunks it touches; a change under `packages/pipeline/src` rebuilds everything; a note whose output file is missing or has another hash is ignored; an interrupted run leaves notes only for chunks completely written.
- [ ] Implement: planning stays global; per chunk compare the input hash with the note and skip building when the output files exist with the noted hashes; the global collision/kerb step feeds the per-chunk hash through the chunk's prepared pieces.
- [ ] Measure: full run, then an unchanged second run (time, peak RSS), then a run after a one-object change. Commit.

### Task 6: Build into the bucket

**Files:** `packages/pipeline/src/main.ts`, `publish/*`, `build/notes.ts`, `.github/workflows/docker-image.yml`, README, tests with the in-memory store

- [ ] Tests first (fake store): with a store, each finished file is uploaded under its content hash before the run ends and `worlds/<hash>.json` last; notes are read from and written to `builds/` in the store; a second run on an empty local folder with a full store builds nothing and downloads only the files the server needs (`isServerWorldFile`); an upload that fails aborts the run before `worlds/<hash>.json` exists; an interrupted run resumed later uploads only what is missing.
- [ ] Implement `npm run pipeline -- --bucket` (credentials from the environment as `world:publish` uses them); the CI workflow uses it when `WORLD_URL` is set (edit only; not run).
- [ ] The controller runs the credentialed check (one `--bucket` run, then a second that must build and upload nothing) and records it. Commit.

### Task 7: Documentation and whole-stage checks

- [ ] README (server memory by players, load test options, incremental and bucket builds), spec note "Umgesetzt" for Stufe 3 with decisions, measured numbers and what was not achieved; AGENTS.md if a release step changed.
- [ ] All browser checks; the paired load test of Task 3 repeated on the final tree; start time, idle RSS, RSS per active area; pipeline timings (cold, unchanged, one change). Commit.
