import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { BIKE_TYPES, CAR_TYPES, CHUNK_SIZE, ChunkDirectory, chunkKey, decodeCollision, encodeCollision, mergeCollision, openingTest, ORIGIN_UTM, TILE_MANIFEST_FILE, WORLD_INDEX_FILE, type MapData, type WorldManifest, type WorldManifestV3, worldHash } from '@nn/shared';
import { BuildingStore, type BuildingRecord } from './buildingstore.js';
import { parsePipelineArgs, type PipelineArgs, UsageError } from './args.js';
import { CODE_ROOTS, codeHash } from './codehash.js';
import { buildCollision, chunkGeometries, encodeChunkGlb, STREET_MESHES, worldRect, type Overrides, type Rect, type StreetMeshes, type StreetName } from './chunks.js';
import { readDgmTile, TERRAIN_SIGMA } from './dgm.js';
import { buildT0 } from './terrain/dgmstream.js';
import { TerrainFile } from './terrain/file.js';
import { heightAt, TerrainSampler } from './terrain/height.js';
import { terrainVersions, type TerrainVersions } from './terrain/versions.js';
import { unlinkRunFile, withRunDir } from './terrain/workdir.js';
import { cropMesh, prepareFlat, type FlatSource } from './chunkdrape.js';
import { followDeviation, followTerrain } from './follow.js';
import { insideAnyFootprint } from './footprint.js';
import { prepareModel, prepareProp, type PreparedModel } from './models.js';
import { shipCharacterModels } from './characters.js';
import { shipCarModels, withHeli } from './ship-cars.js';
import { beginWorldWrite, fileContentHash, FULL_RUN_FILES, writeWorldIndex } from './worldindex.js';
import { MAP_OVERVIEW_FILE, MAP_TILE, mapOverview, mapTileFile, mapTiles } from './tiles/maptiles.js';
import { assignObjects } from './tiles/objects.js';
import { buildSimTiles, manifestV3, tileCollision, type TileStats } from './tiles/simtiles.js';
import { DGM_TILES, LOD2_TILES, TRANSIT_ROUTES_FILE } from './fetch.js';
import { GTFS_ZIP, readRawLock, requireTimetable } from './raw/lock.js';
import { unpackGtfs } from './raw/gtfs-zip.js';
import { ensureRawFiles } from './raw/resolve.js';
import { generatedLamps } from './lamps.js';
import { buildMapData } from './map.js';
import { parseOsm } from './osm.js';
import { placeScooters } from './escooters.js';
import { parkedCarSpots } from './parking.js';
import { dropCarsAtRacks, fillRacks, layoutRacks, spawnBikeSpot } from './bikeracks.js';
import { assignShops, parkedCars } from './placements.js';
import { buildRoadGraph } from './roadgraph.js';
import { placeSpawn, SPAWN_AT, SPAWN_LOOK_AT, topSurface } from './spawn.js';
import { assignShopLabels, isNeusserAddress } from './shops.js';
import { placeShelter } from './stops.js';
import { sidewalkFit } from './sidewalkmetric.js';
import { allSidewalkWidths } from './sidewalkwidth.js';
import { buildStreetGeometry } from './streets.js';
import { streetTrees } from './streettrees.js';
import { trackBed } from './trackbed.js';
import { bridgeBodies, concatMeshes, liftOntoDecks, onBridge, triangleSoup } from './bridges.js';
import { waterOutlines, waterShare, waterSurface, type Water } from './water.js';
import { railMesh, type Mesh } from './streets.js';
import { meshCovers, punchMesh } from './punch.js';
import type { TransitBuild } from './transit.js';
import { buildNetwork } from './transitgen.js';
import { parseRoutes, railWays } from './transitnet.js';
import { applyTimetable, loadGtfsTrips } from './gtfs.js';
import { checkEnvTerrain, decodeEnv, encodeEnv, footprintTest } from './transitenv.js';

const RAW_DIR = 'data/raw';
const OVERRIDES = 'data/building-overrides.json';
/** Curated shop names: OSM name → invented allusion (user-approved). */
const SHOP_NAMES = 'data/shop-names.json';
const SHOP_SEED = 2613766;
/** Where the world is written unless `--out <dir>` says otherwise. */
const DEFAULT_OUT_DIR = 'apps/client/public/world';
/** What the full run remembers for `--transit-only` (the city above the tunnels, see transitenv.ts). */
const TRANSIT_ENV = 'data/cache/transit-env.bin';
const TRANSIT_COLLISION = 'transit-collision.bin';
/** The full building meshes, one file per LoD2 tile (see BuildingStore). */
const BUILDING_CACHE = 'data/cache/buildings';
/**
 * The work folders of the terrain versions T0–T3 (see terrain/versions.ts): every run writes into a folder of its own
 * below this one, removed at its end; after an abort the next run removes it (see withRunDir).
 */
const TERRAIN_DIR = 'data/cache/terrain';
const PARKING_SEED = 2613766;
const BIKE_SEED = 5032024;
const SCOOTER_SEED = 2025611;
const BIKE_MODELS = 'data/models/bikes';
/** Frame colour of the cargo bike at the spawn. */
const SPAWN_BIKE_COLOR = 0x2f5d3a;
/** Rack bikes this close to the spawn bike are left out (m). */
const SPAWN_BIKE_CLEAR = 3;
/**
 * The sound Long John (type 5, sound box on the deck, radio while riding): on the sidewalk in front of Neusser Str. 381
 * (LOD2 DENW37AL1000AGv2), at its corner with Niehler Kirchweg, parallel to the Neusser Str. facade and facing the corner.
 */
const SOUND_BIKE = { x: 35.0, z: -729.6, heading: -2.912, type: 5, color: 0xc0262d };
const TREE_SEED = 2613766;
/** The two trees in the planting beds of the Erft-Haus courtyard (data/models/erft-haus-hof; OSM has none there). */
const YARD_TREES = [{ x: 286.3, z: 1203.0 }, { x: 263.5, z: 1202.4 }];
/**
 * Terrain-following kerbs and sidewalks in the collision mesh (see followTerrain): xz edges ≤ 8 m, refined
 * adaptively until every triangle lies within 2 cm of the 1 m drape (edges down to 5 cm at sharp terrain kinks).
 */
const KERB_EDGE = 8;
const KERB_TOLERANCE = 0.02;
const KERB_MIN_EDGE = 0.05;
/**
 * Cached 256 × 256 blocks of T3 while the kerbs follow the terrain (≈ 68 MB): measured 51 s for followTerrain and
 * followDeviation against 62.7 s with the default 64 blocks, for ≈ 110 MB more peak RSS.
 */
const KERB_TERRAIN_BLOCKS = 256;
const ATTRIBUTION = '© OpenStreetMap-Mitwirkende (ODbL) · 3D-Gebäude und Gelände: Geobasis NRW (dl-de/zero-2.0)';

const r2 = (v: number) => Math.round(v * 100) / 100;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

async function main() {
  // (refused with the usage line and exit code 2 if not understood: a typo must not start a build into the default folder)
  const args = parsePipelineArgs(process.argv.slice(2), DEFAULT_OUT_DIR);
  const { outDir } = args;
  // the pinned raw data, checked file by file (missing or changed files come from the mirror, never an origin server)
  const lock = await readRawLock();
  const pinned = requireTimetable(lock); // (before any work: the timetable is not optional)
  await ensureRawFiles(lock, RAW_DIR);
  // unpacked before any work too: a feed the build cannot read fails here, not after terrain, buildings and streets
  const timetable = { dir: await unpackGtfs(join(RAW_DIR, GTFS_ZIP), pinned.hash), hash: pinned.hash, days: pinned.days };
  if (args.transitOnly) return transitOnly(outDir, timetable);
  await withRunDir(TERRAIN_DIR, async (terrainDir) => {
    // the terrain files buildWorld opens, closed when it ends however it ends (close is idempotent)
    const open = new Set<TerrainFile>();
    try {
      await buildWorld(args, timetable, terrainDir, open);
    } finally {
      for (const t of open) t.close();
    }
  });
}

/**
 * The full run: the world into `args.outDir`, the terrain versions into `terrainDir` (this run's own work folder).
 * Every terrain version it opens goes into `open` at once (the caller closes them all once it ends).
 */
async function buildWorld(args: PipelineArgs, timetable: Timetable, terrainDir: string, open: Set<TerrainFile>): Promise<void> {
  const { outDir } = args;
  // (V8 keeps the locals of this async function alive to its end, used or not: the big ones are let go by hand once
  // they are done with, or never get a name)
  let osmJson: unknown = JSON.parse(await readFile(join(RAW_DIR, 'osm.json'), 'utf8'));
  const f = parseOsm(osmJson);
  if (f.boundary.length < 3) throw new Error('OSM boundary missing');
  console.log(`osm: ${f.roads.length} roads, ${f.shops.length} shops, ${f.trees.length} trees, ${f.lamps.length} lamps`);

  // terrain first: buildings are placed relative to its datum. Every terrain version is a file in terrain.bin's layout
  // (quantized), so the pipeline sees exactly the heights the client reads from terrain.bin. T0: the blurred DGM,
  // computed band by band from the tiles (never a whole mosaic or grid in memory).
  const area = worldRect(f.boundary);
  const t0 = await buildT0({
    tiles: DGM_TILES, area, sigma: TERRAIN_SIGMA, path: join(terrainDir, 't0.bin'),
    read: async (t) => {
      const buf = await readFile(join(RAW_DIR, 'dgm1', t));
      return readDgmTile(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
    },
  });
  open.add(t0);
  const { datum } = t0;
  console.log(`terrain: ${t0.cols}×${t0.rows}, datum ${datum} m, ${(t0.min() + datum).toFixed(1)}–${(t0.max() + datum).toFixed(1)} m NHN, σ ${TERRAIN_SIGMA} m`);

  // one tile at a time (a parsed tile holds ~700 MB): only light records stay in memory, the full meshes go to the
  // cache and come back per chunk and for the collision. They stand on this first terrain, before cuts and fills.
  let store = await BuildingStore.build({ tiles: LOD2_TILES, rawDir: join(RAW_DIR, 'lod2'), cacheDir: BUILDING_CACHE, datum, terrain: t0, boundary: f.boundary, log: console.log });
  let buildings = store.records;
  const backdrop = buildings.filter((b) => b.flags & 2).length;
  console.log(`buildings: ${buildings.length} (${backdrop} backdrop)`);

  const overrides: Overrides = existsSync(OVERRIDES) ? JSON.parse(await readFile(OVERRIDES, 'utf8')) : {};
  if (Object.keys(overrides).length) console.log(`overrides: ${Object.keys(overrides).join(', ')}`);
  let active = buildings.filter((b) => !(b.id in overrides));

  // replacement models, prepared now: their *_cut surfaces lower the terrain before anything is draped on it
  // (several LOD2 buildings may share one model, a structure split into parts: it is shipped once)
  const byPath = new Map<string, string[]>();
  for (const [id, path] of Object.entries(overrides)) byPath.set(path, [...(byPath.get(path) ?? []), id]);
  const prepared = new Map<string, { m: PreparedModel; parts: BuildingRecord[]; lift: number }>();
  for (const [path, ids] of byPath) {
    const parts = ids.map((id) => buildings.find((x) => x.id === id) ?? fail(`override ${id}: no such building in the play area`));
    // the model is authored with y = 0 at the LoD2 base; on a slope the lowest base of its buildings
    const lift = Math.min(...parts.map((p) => p.base));
    prepared.set(path, { m: await prepareModel(await readFile(path), lift), parts, lift });
  }
  // T1: the terrain lowered under the models' cut surfaces; the Rhine on T1 and its bed (T2), the bridges over it
  // planned on T2 and the ramps behind their abutments (T3: the world's terrain)
  // (not kept whole: the water is let go below)
  let versions: TerrainVersions | undefined = terrainVersions({ t0, cuts: [...prepared.values()].filter((p) => p.m.cut.length).map((p) => p.m.cut), features: f, dir: terrainDir, log: console.log });
  const { t1, t2, t3, bridges, carved } = versions;
  for (const t of [t1, t2, t3]) open.add(t);
  let water: Water | undefined = versions.water;
  versions = undefined;
  // LoD2 models the Rhine bridges as solid blocks from the water up to the deck: the bridges are built from OSM instead
  const wetBuildings = new Set(buildings.filter((b) => !(b.id in overrides) && waterShare(t3, water!, b) > 0.5));
  store = store.without((b) => wetBuildings.has(b));
  buildings = store.records;
  active = active.filter((b) => !wetBuildings.has(b));
  console.log(`buildings over the water dropped: ${wetBuildings.size}`);
  console.log(`water: ${water.area} m², level ${(water.meanLevel + datum).toFixed(2)} m NHN, bed carved at ${carved} grid points; bridges: ${bridges.structures.length} structures, ${bridges.roads.size} ways, ${bridges.tracks.size} tram tracks, ${bridges.rails.length} railways`);
  // T3 is never decoded whole: each chunk reads its window of the file, every other reader asks it point by point
  // (a sampler); the world's terrain.bin is a copy of the file. T0–T2 have had their last reader: closed and removed,
  // the work folder holds only T3 from here (without cuts T1 is T0 itself, one file)
  for (const t of new Set([t0, t1, t2]))
    if (t !== t3) {
      t.close();
      unlinkRunFile(terrainDir, t.path);
    }
  const terrain = new TerrainSampler(t3);
  const terrainBytes = (await stat(t3.path)).size;

  const placedShops = assignShops(f.shops, f.boundary, active);
  if (args.listShops) return listNeusserShops(f, placedShops, active);
  const curated: Record<string, string> = existsSync(SHOP_NAMES) ? JSON.parse(await readFile(SHOP_NAMES, 'utf8')) : {};
  const labels = assignShopLabels(f.shops, curated, SHOP_SEED);
  const shops = assignShops(f.shops.map((s, i) => ({ ...s, label: labels[i]!.label })), f.boundary, active, f.roads);
  console.log(`shops: ${shops.length} (${Object.keys(curated).length} curated names, ${shops.filter((s) => s.sign).length} with sign)`);

  // the building line comes from every LoD2 footprint, overridden ones too (their footprint is where the model stands);
  // streets, trees, lamps, parking and the spawn all use this one set
  const sidewalks = allSidewalkWidths(f.roads, buildings);
  const { bridge: deckFlat, ...flat } = buildStreetGeometry(f, sidewalks, { roads: bridges.roads, tracks: bridges.tracks });
  const fit = sidewalkFit(flat.sidewalk, [flat.road, flat.curb, flat.parking, flat.green, flat.squares], buildings);
  const pc = (v: number) => `${((100 * v) / fit.area).toFixed(2)} %`;
  console.log(`sidewalk: ${(fit.area / 1e3).toFixed(1)}k m², overshoot: ${fit.overshoot.toFixed(0)} m² (${pc(fit.overshoot)}), undershoot: ${fit.undershoot.toFixed(0)} m² (${pc(fit.undershoot)})`);
  const bed = trackBed(flat.tram.positions, flat.tram.uv, flat.tram.indices);
  const empty = { positions: new Float32Array(), indices: new Uint32Array(), uv: new Float32Array() };
  const flatStreets: StreetMeshes = { ...flat, trackbed: { positions: bed.positions, uv: bed.uv, indices: Uint32Array.from(bed.index) }, water: empty, bridge: empty, steel: empty };
  // decks: the bridge ways' geometry (and the rails of railway bridges) lifted onto the deck heights
  const deckTram = concatMeshes([deckFlat.tram, railMesh(bridges.rails)]);
  const deckBed = trackBed(deckTram.positions, deckTram.uv, deckTram.indices);
  const deckFlatAll: StreetMeshes = { ...deckFlat, tram: deckTram, trackbed: { positions: deckBed.positions, uv: deckBed.uv, indices: Uint32Array.from(deckBed.index) }, water: empty, bridge: empty, steel: empty };
  const decks = {} as StreetMeshes;
  for (const name of STREET_MESHES) decks[name] = liftOntoDecks(cropMesh(deckFlatAll[name], area), bridges);
  const deckSurfaces = (['road', 'sidewalk', 'curb', 'parking', 'green', 'squares', 'trackbed'] as const).map((n) => decks[n]);
  const bodies = bridgeBodies(bridges, deckSurfaces, terrain);
  // the street surfaces are draped chunk by chunk while the chunks are written (see chunkdrape.ts)
  const DRAPED = ['road', 'sidewalk', 'curb', 'trackbed', 'tram', 'green', 'squares', 'markings', 'parking'] as const;
  const flatSources: Partial<Record<StreetName, FlatSource>> = {};
  for (const name of DRAPED) flatSources[name] = prepareFlat(flatStreets[name], area);
  const waterMesh = cropMesh(waterSurface(t3, water), area);
  const waterLines = waterOutlines(t3, water); // (for the map; it only needs the grid's size, which no longer changes)
  water = undefined; // (mask and levels, sparse: only pages with water)
  const streets: Partial<StreetMeshes> = { water: waterMesh, bridge: bodies.mesh, steel: bodies.steel };
  console.log(`water surface: ${waterMesh.indices.length / 3} triangles; bridge bodies: ${bodies.mesh.indices.length / 3} triangles, steel arches: ${bodies.steel.indices.length / 3} triangles`);
  // the underground Stadtbahn: tunnel, stations and stairs; the stairwells are cut out of the ground and the pavement
  const onSidewalk = meshCovers(flat.sidewalk), onSquare = meshCovers(flat.squares);
  const cityEnv = { built: footprintTest(buildings), pavement: (p: { x: number; z: number }) => onSidewalk(p) || onSquare(p), roadway: meshCovers(flat.road) };
  const transitBuild = await buildNetwork(parseRoutes(osmJson, JSON.parse(await readFile(join(RAW_DIR, TRANSIT_ROUTES_FILE), 'utf8'))), railWays(osmJson), f, { terrain, area, ...cityEnv });
  osmJson = undefined;
  // (remembered along the tunnel tracks, so the Stadtbahn alone can be rebuilt later: --transit-only), stamped with
  // the hash of the terrain.bin bytes (the T3 file's); written once terrain.bin is
  const envBin = encodeEnv(cityEnv, f.tunnelTracks.map((t) => t.pts), fileContentHash(t3));
  await mkdir(dirname(TRANSIT_ENV), { recursive: true }); // (the trip cache lives there too)
  const holes = transitBuild?.openings ?? [];
  const holeBox = holes.map((ring) => ({
    minX: Math.min(...ring.map((p) => p.x)), maxX: Math.max(...ring.map((p) => p.x)), minZ: Math.min(...ring.map((p) => p.z)), maxZ: Math.max(...ring.map((p) => p.z)),
  }));
  /** Clear of the stairwells (and a step around them): nothing is placed there. */
  const inHole = openingTest(holes.map((ring) => ring.flatMap((p) => [p.x, p.z])));
  const offHoles = <T extends { x: number; z: number }>(p: T) =>
    !holeBox.some((b) => p.x > b.minX - 1.5 && p.x < b.maxX + 1.5 && p.z > b.minZ - 1.5 && p.z < b.maxZ + 1.5) && !inHole(p.x, p.z);
  const graph = buildRoadGraph(f);
  const spawn = placeSpawn(SPAWN_AT, SPAWN_LOOK_AT, f.boundary, buildings);

  // (no index.json from here until the run has finished: see beginWorldWrite)
  await beginWorldWrite(outDir, FULL_RUN_FILES);

  const chunks: WorldManifest['chunks'] = [];
  // one chunk at a time: build → punch → encode → write, then let it go
  const drapedTriangles: Partial<Record<StreetName, number>> = {};
  for await (const c of chunkGeometries(store, streets, overrides, area, t3, decks, flatSources, drapedTriangles)) {
    const file = `chunk_${c.key}.glb`;
    // (triangles belong to the chunk of their centroid and may reach a little beyond its square)
    const x0 = c.ix * CHUNK_SIZE - 10, z0 = c.iz * CHUNK_SIZE - 10, x1 = x0 + CHUNK_SIZE + 20, z1 = z0 + CHUNK_SIZE + 20;
    if (holeBox.some((b) => b.maxX >= x0 && b.minX <= x1 && b.maxZ >= z0 && b.minZ <= z1)) {
      if (c.ground) c.ground = punchMesh(c.ground, holes);
      for (const name of STREET_MESHES) if (c.streets[name]) c.streets[name] = punchMesh(c.streets[name], holes);
    }
    const glb = await encodeChunkGlb(c);
    await writeFile(join(outDir, file), glb);
    chunks.push({ key: c.key, x: c.ix * CHUNK_SIZE, z: c.iz * CHUNK_SIZE, file, bytes: glb.byteLength });
  }
  console.log(`buildings: ${store.tileLoads} tile loads for the chunks`);
  store.release();
  for (const name of DRAPED) console.log(`drape ${name}: ${flatStreets[name].indices.length / 3} → ${drapedTriangles[name] ?? 0} triangles (${decks[name].indices.length / 3} on bridges)`);

  const models: WorldManifest['models'] = [];
  const modelCollision: Float32Array[] = [];
  for (const [path, ids] of byPath) {
    const { m, parts, lift } = prepared.get(path)!;
    const id = ids[0]!;
    const b = parts[0]!;
    const off = Math.min(...parts.map((p) => Math.hypot(m.centre.x - p.centroid.x, m.centre.z - p.centroid.z)));
    // a model far from its building was exported in the wrong frame (local origin, Z up, …); a large model that
    // reaches out (the Dom with the Domtreppe and the Kreuzblume) passes as long as its building lies inside it
    const inside = parts.some((p) => p.centroid.x >= m.bounds.minX && p.centroid.x <= m.bounds.maxX && p.centroid.z >= m.bounds.minZ && p.centroid.z <= m.bounds.maxZ);
    if (off > 25 && !inside) throw new Error(`override ${ids.join(', ')}: model centre is ${off.toFixed(1)} m from the building (${path})`);
    const chunk = chunkKey(b.centroid.x, b.centroid.z);
    if (!chunks.some((c) => c.key === chunk)) throw new Error(`override ${id}: chunk ${chunk} does not exist`);
    const file = `model_${basename(path, '.glb')}.glb`;
    await writeFile(join(outDir, file), m.glb);
    models.push({ id, chunk, file, bytes: m.glb.byteLength });
    modelCollision.push(m.collision);
    console.log(`model ${file} for ${ids.join(', ')}: chunk ${chunk}, ${m.collision.length / 9} collision triangles, ${mb(m.glb.byteLength)}, centre ${off.toFixed(1)} m from the LOD2 centroid, lift ${lift.toFixed(2)} m`);
  }

  if (transitBuild) await withTimetable(transitBuild, area, timetable);
  const transitFiles = transitBuild ? await writeTransit(outDir, transitBuild, new Set(chunks.map((c) => c.key))) : null;
  if (transitFiles) models.push(...transitFiles.models);

  // collision: the 1 m drape would put millions of kerb triangles into the trimesh; a coarse terrain-following copy
  // of the flat kerbs and sidewalks is enough (rendering keeps the draped meshes)
  // (followTerrain asks the terrain point by point along every kerb of the city: T3 opened once more with a larger block
  // cache for it, let go right after)
  const kerbFile = TerrainFile.open(t3.path, { blocks: KERB_TERRAIN_BLOCKS });
  let curb: Mesh, sidewalk: Mesh;
  try {
    const kerbTerrain = new TerrainSampler(kerbFile);
    curb = punchMesh(followTerrain(cropMesh(flatStreets.curb, area), kerbTerrain, KERB_EDGE, KERB_TOLERANCE, KERB_MIN_EDGE), holes);
    sidewalk = punchMesh(followTerrain(cropMesh(flatStreets.sidewalk, area), kerbTerrain, KERB_EDGE, KERB_TOLERANCE, KERB_MIN_EDGE), holes);
    for (const [name, m] of [['curb', curb], ['sidewalk', sidewalk]] as const) {
      const d = followDeviation(m, kerbTerrain);
      console.log(`collision ${name}: ${m.indices.length / 3} triangles (≤ ${KERB_EDGE} m edges, ${KERB_TOLERANCE * 100} cm tolerance), deviation from the drape max ${(d.max * 100).toFixed(1)} cm at (${d.at.x.toFixed(1)}, ${d.at.z.toFixed(1)}), p99 ${(d.p99 * 100).toFixed(2)} cm`);
    }
  } finally {
    kerbFile.close();
  }
  const deckCollision = [...deckSurfaces.map(triangleSoup), bodies.collision];
  let collision: Awaited<ReturnType<typeof buildCollision>> | undefined = await buildCollision({ buildings: store.meshes(), curb, sidewalk, boundary: f.boundary, overrides, extra: [...modelCollision, ...deckCollision], terrain: t3 });
  console.log(`collision: ${collision.vertices.length / 3} vertices, ${collision.indices.length / 3} triangles`);
  // the spawn stands on the walkable surface there: pavement if any, else the terrain
  const spawnGround = heightAt(terrain, spawn.x, spawn.z);
  const spawnY = topSurface(collision, spawn.x, spawn.z, spawnGround);
  console.log(`spawn: (${spawn.x.toFixed(1)}, ${spawn.z.toFixed(1)}) on the Domplatte, ${(spawnY - spawnGround).toFixed(2)} m above the terrain`);
  // (kept encoded for the sim tiles, which decode it as the server does; the mesh itself is let go)
  const collisionBin = encodeCollision(collision);
  collision = undefined;
  await writeFile(join(outDir, 'collision.bin'), new Uint8Array(collisionBin));
  await copyFile(t3.path, join(outDir, 'terrain.bin'));
  await writeAtomic(TRANSIT_ENV, envBin);

  const roundPt = (p: { x: number; z: number }) => ({ x: r2(p.x), z: r2(p.z) });
  await writeFile(join(outDir, 'roadgraph.json'), JSON.stringify({
    nodes: graph.nodes.map((n) => ({ id: n.id, pos: roundPt(n.pos) })),
    edges: graph.edges,
    stops: graph.stops.map((s) => ({ ...s, pos: roundPt(s.pos) })),
  }));

  const map = buildMapData(f, buildings, waterLines);
  await writeFile(join(outDir, 'map.json'), JSON.stringify(map));
  console.log(`map: ${map.roads.length} roads (${map.roads.filter((r) => r.name).length} named), ${map.buildings.length} buildings, ${map.greens.length} greens`);

  const extraLamps = generatedLamps(f, buildings); // overridden footprints keep lamps out too
  // props stand on the terrain: none on the bridges (they would stand on the water below)
  const offBridge = <T extends { x: number; z: number }>(p: T) => !onBridge(bridges, terrain, p);
  const lamps = [...f.lamps, ...extraLamps].filter(offBridge).filter(offHoles);
  const nearSpawn = lamps.filter((p) => Math.hypot(p.x - spawn.x, p.z - spawn.z) < 100).length;
  console.log(`lamps: ${f.lamps.length} OSM + ${extraLamps.length} generated = ${lamps.length} (${nearSpawn} within 100 m of spawn)`);
  const extraTrees = streetTrees(f, buildings, spawn, TREE_SEED, lamps, sidewalks);
  const trees = [...f.trees, ...extraTrees, ...YARD_TREES].filter(offBridge).filter(offHoles);
  const treesNearSpawn = trees.filter((p) => Math.hypot(p.x - spawn.x, p.z - spawn.z) < 100).length;
  console.log(`trees: ${f.trees.length} OSM + ${extraTrees.length} street trees = ${trees.length} (${treesNearSpawn} within 100 m of spawn)`);

  // bike and rack models (data/models/bikes, built by their build.py)
  const bikeModels: WorldManifest['bikeModels'] = [];
  for (const type of BIKE_TYPES) {
    const glb = await prepareProp(await readFile(join(BIKE_MODELS, type, `${type}.glb`)));
    const file = `bike_${type}.glb`;
    await writeFile(join(outDir, file), glb);
    bikeModels.push({ type, file, bytes: glb.byteLength });
  }
  const rackModels: WorldManifest['rackModels'] = [];
  for (const [kind, name] of [[0, 'rack_hoop'], [1, 'rack_wall']] as const) {
    const glb = await prepareProp(await readFile(join(BIKE_MODELS, 'racks', `${name}.glb`)));
    await writeFile(join(outDir, `${name}.glb`), glb);
    rackModels.push({ kind, file: `${name}.glb`, bytes: glb.byteLength });
  }
  const characterModels = await shipCharacterModels(outDir);

  // car models (data/models/cars, built by their build.py): full detail and the distance version
  const carModels = await shipCarModels(outDir);
  console.log(`car models: ${carModels.map((c) => `${c.type} ${(c.bytes / 1024).toFixed(0)} KB`).join(', ')}`);

  const racks = layoutRacks(f, buildings).filter((r) => r.hoops.every(offBridge) && r.hoops.every(offHoles));
  const carSpots = dropCarsAtRacks(parkedCarSpots(f, PARKING_SEED, buildings).filter((c) => offBridge(c.pos) && offHoles(c.pos)), racks);
  const spawnBike = spawnBikeSpot(f, spawn, buildings);
  if (insideAnyFootprint(SOUND_BIKE, buildings)) throw new Error('sound bike: spot lies inside a building');
  const rackBikes = fillRacks(racks, BIKE_SEED, buildings).filter(offBridge).filter(offHoles).filter((b) =>
    Math.hypot(b.x - spawnBike.x, b.z - spawnBike.z) >= SPAWN_BIKE_CLEAR && Math.hypot(b.x - SOUND_BIKE.x, b.z - SOUND_BIKE.z) >= SPAWN_BIKE_CLEAR);
  const scooters = placeScooters(f, buildings, SCOOTER_SEED, {
    lamps, trees, hoops: racks.flatMap((r) => r.hoops), keepClear: [spawn, spawnBike, SOUND_BIKE],
  }, sidewalks).filter(offBridge).filter(offHoles);
  console.log(`e-scooters: ${scooters.length} (${scooters.filter((s) => s.down).length} lying)`);
  const hoopCount = racks.reduce((n, r) => n + r.hoops.length, 0);
  console.log(`bikes: ${f.bikeParking.length} OSM bike parkings → ${racks.length} rack rows (${racks.filter((r) => r.inStrip).length} in parking strips), ${hoopCount} hoops, ${rackBikes.length} bikes + the spawn Long John ${Math.hypot(spawnBike.x - spawn.x, spawnBike.z - spawn.z).toFixed(2)} m from the spawn`);

  const manifest: WorldManifest = {
    version: 2,
    origin: { e: ORIGIN_UTM.e, n: ORIGIN_UTM.n },
    chunkSize: CHUNK_SIZE,
    chunks,
    spawn: { x: r2(spawn.x), y: r2(spawnY), z: r2(spawn.z), heading: r3(spawn.heading) },
    boundary: f.boundary.map((p) => [r2(p.x), r2(p.z)]),
    lamps: lamps.map((p) => [r2(p.x), r2(p.z)]),
    trees: trees.map((p) => [r2(p.x), r2(p.z)]),
    tramStops: graph.stops.map((s) => {
      const p = placeShelter(s.pos, f);
      return { name: s.name, x: r2(p.x), z: r2(p.z), heading: r3(p.heading) };
    }),
    shops: shops.map((s) => ({
      ...s, x: r2(s.x), z: r2(s.z),
      ...(s.sign ? { sign: { x: r2(s.sign.x), y: r2(s.sign.y), z: r2(s.sign.z), heading: r3(s.sign.heading), width: r2(s.sign.width) } } : {}),
    })),
    models,
    bikeModels,
    rackModels,
    carModels,
    characterModels,
    bikeRacks: racks.flatMap((r) => r.hoops.map((h) => ({ x: r2(h.x), z: r2(h.z), heading: r3(r.heading), kind: r.kind }))),
    bikes: [
      ...[{ ...spawnBike, type: 3, color: SPAWN_BIKE_COLOR }, SOUND_BIKE, ...rackBikes].map((b) => ({ ...b, x: r2(b.x), z: r2(b.z), heading: r3(b.heading) })),
      ...scooters.map(({ down, ...b }) => ({ ...b, x: r2(b.x), z: r2(b.z), heading: r3(b.heading), ...(down ? { down } : {}) })),
    ],
    parked: withHeli(parkedCars(carSpots, PARKING_SEED).map((p) => ({ ...p, x: r2(p.x), z: r2(p.z), heading: r3(p.heading) }))),
    terrain: { file: 'terrain.bin', bytes: terrainBytes },
    datum,
    farGroundY: r2(t3.borderMin() - 0.5),
    ...(transitBuild && transitFiles ? { transit: transitBuild.transit, transitCollision: transitFiles.collision } : {}),
    attribution: ATTRIBUTION,
  };
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest));
  await writeTiles(outDir, { terrain, collisionBin, transitBin: transitFiles?.bin ?? null, manifest, map, chunks });
  t3.close();
  await writeWorldIndex(outDir); // (last write: the dev script restarts the game server when index.json changes)
  console.log(`manifest: ${chunks.length} chunks, ${manifest.shops.length} shops, ${manifest.tramStops.length} tram stops, ${manifest.parked.length} parked cars`);

  let total = 0;
  const sizes: [string, number][] = [];
  for (const file of (await readdir(outDir)).sort()) {
    const size = (await stat(join(outDir, file))).size;
    sizes.push([file, size]);
    total += size;
  }
  const groups = [['chunk_*.glb', /^chunk_/], ['sim_*.bin', /^sim_/], ['map_*.json', /^map_-?\d/]] as const;
  for (const [file, size] of sizes.filter(([n]) => !groups.some(([, re]) => re.test(n)))) console.log(`  ${file.padEnd(22)} ${mb(size)}`);
  for (const [label, re] of groups) {
    const bytes = sizes.filter(([n]) => re.test(n)).map(([, s]) => s);
    console.log(`  ${`${label} (${bytes.length})`.padEnd(22)} ${mb(bytes.reduce((a, b) => a + b, 0))} (max ${mb(Math.max(...bytes))})`);
  }
  console.log(`world total: ${mb(total)}`); // report only: visual quality wins over download size
  await logWorldHash(outDir);
}

/**
 * The tiled world beside today's files (they stay as they are until the old format goes): one sim_<ix>_<iz>.bin per
 * chunk of the directory (terrain, collision as the server prepares it today with the Stadtbahn's merged in, objects with
 * their final poses), the map in 1 km tiles plus its overview, and the version 3 manifest (TILE_MANIFEST_FILE).
 */
async function writeTiles(outDir: string, o: {
  terrain: TerrainSampler; collisionBin: ArrayBuffer; transitBin: Uint8Array | null; manifest: WorldManifest; map: MapData; chunks: WorldManifest['chunks'];
}): Promise<void> {
  const t0 = performance.now();
  // the collision exactly as the server decodes and merges it today (collision.bin, transit-collision.bin)
  let city = decodeCollision(o.collisionBin);
  if (o.transitBin) city = mergeCollision(city, decodeCollision(o.transitBin.buffer.slice(o.transitBin.byteOffset, o.transitBin.byteOffset + o.transitBin.byteLength) as ArrayBuffer));
  const collision = tileCollision(city);
  const prepMs = performance.now() - t0;
  console.log(`tiles: collision prepared in ${(prepMs / 1000).toFixed(1)} s: ${collision.triangles} triangles in ${collision.chunks.size} chunks (${collision.dropped} zero-area after the 1 cm rounding dropped)`);
  const { chunks: objects, spawnBike } = assignObjects(o.manifest);
  const glbs = new Map(o.chunks.map((c) => [c.key, { file: c.file, bytes: c.bytes }]));
  const stats: TileStats = { tiles: 0, bytes: 0, largest: null, poseMs: 0, worlds: 0 };
  const entries: WorldManifestV3['chunks'] = [];
  const t1 = performance.now();
  for await (const { entry, data } of buildSimTiles({ terrain: o.terrain.file, collision: collision.chunks, objects, glbs }, stats)) {
    await writeFile(join(outDir, entry.sim.file), new Uint8Array(data));
    entries.push(entry);
  }
  const sum = (k: 'cars' | 'bikes' | 'lamps') => entries.reduce((n, e) => n + e[k], 0);
  console.log(`tiles: ${stats.tiles} sim tiles, ${mb(stats.bytes)} (largest ${stats.largest?.file} ${mb(stats.largest?.bytes ?? 0)}) in ${((performance.now() - t1) / 1000).toFixed(1)} s, object poses ${(stats.poseMs / 1000).toFixed(1)} s (${stats.worlds} chunk worlds); ${sum('cars')} cars, ${sum('bikes')} bikes, ${sum('lamps')} lamps`);

  const tiles: WorldManifestV3['mapTiles']['tiles'] = [];
  let mapBytes = 0;
  for (const [key, tile] of mapTiles(o.map)) {
    const json = JSON.stringify(tile);
    await writeFile(join(outDir, mapTileFile(key)), json);
    tiles.push({ key, file: mapTileFile(key), bytes: Buffer.byteLength(json) });
    mapBytes += Buffer.byteLength(json);
  }
  const overview = JSON.stringify(mapOverview(o.map));
  await writeFile(join(outDir, MAP_OVERVIEW_FILE), overview);
  console.log(`map tiles: ${tiles.length} × ${MAP_TILE} m, ${mb(mapBytes)}; overview ${mb(Buffer.byteLength(overview))}`);

  const dir = new ChunkDirectory(entries);
  const m3 = manifestV3(o.manifest, {
    chunks: entries,
    spawnBike: spawnBike ? dir.firstId('bike', spawnBike.key) + spawnBike.index : null,
    boundary: o.manifest.boundary.map(([x, z]) => [x, r2(heightAt(o.terrain, x, z)), z]),
    mapTiles: { size: MAP_TILE, tiles, overview: { file: MAP_OVERVIEW_FILE, bytes: Buffer.byteLength(overview) } },
  });
  await writeFile(join(outDir, TILE_MANIFEST_FILE), JSON.stringify(m3));
}

/** The last line of a run: `world hash <12 hex>`, the hash of the index.json just written (CI and humans compare it). */
async function logWorldHash(outDir: string): Promise<void> {
  const index = await readFile(join(outDir, WORLD_INDEX_FILE));
  console.log(`world hash ${await worldHash(new Uint8Array(index).buffer)}`);
}

/** Writes via `<file>.part` and a rename: an aborted write never leaves a truncated file behind. */
async function writeAtomic(file: string, data: Uint8Array): Promise<void> {
  await writeFile(`${file}.part`, data);
  await rename(`${file}.part`, file);
}

/** The pinned GTFS feed: its unpacked folder (data/cache/gtfs/<hash>/, see unpackGtfs), hash and sample days. */
type Timetable = { dir: string; hash: string; days: [number, number, number] };

/** The real timetable for the line paths: the pinned GTFS feed (data/raw/gtfs.zip) on the lock's sample days. */
async function withTimetable(build: TransitBuild, area: Rect, timetable: Timetable): Promise<void> {
  const lines = [...new Set(build.transit.tracks.map((t) => t.line ?? '').filter(Boolean))];
  // (the cache is keyed on the area too, which follows the OSM boundary, and on the code that reads the trips)
  const key = { feed: timetable.hash, area: [area.minX, area.minZ, area.maxX, area.maxZ].join(','), code: await codeHash(CODE_ROOTS) };
  const trips = await loadGtfsTrips(timetable.dir, lines, (x, z) => x > area.minX && x < area.maxX && z > area.minZ && z < area.maxZ, 'data/cache/gtfs-trips.json', timetable.days, key);
  const { placed, lost } = applyTimetable(build.transit.tracks, trips);
  // a path no trip was put on is a branch that shares its way through the area with another path of its line (12 to
  // Niehl and to Merkenich): that one carries its trips; this one would only run on the makeshift headway
  const all = build.transit.tracks.length;
  if (placed > 0) build.transit.tracks = build.transit.tracks.filter((t) => t.timetable);
  const withTrips = build.transit.tracks.length;
  console.log(`transit: timetable: ${placed} trips on ${withTrips} of ${all} line paths (${lost} trips fit no path)`);
}

/** Writes the Stadtbahn's files (its models per chunk, its collision) and returns their manifest entries. */
async function writeTransit(outDir: string, build: TransitBuild, chunkKeys: Set<string>): Promise<{ models: WorldManifest['models']; collision: NonNullable<WorldManifest['transitCollision']>; bin: Uint8Array }> {
  const models: WorldManifest['models'] = [];
  for (const [key, glb] of build.models) {
    if (!chunkKeys.has(key)) throw new Error(`transit: chunk ${key} does not exist`);
    const file = `transit_${key}.glb`;
    await writeFile(join(outDir, file), glb);
    models.push({ id: `transit_${key}`, chunk: key, file, bytes: glb.byteLength });
  }
  // its collision as a soup of its own: three vertices per triangle (collision.bin's format, no boundary)
  const col = new Uint8Array(encodeCollision({ vertices: build.collision, indices: Uint32Array.from({ length: build.collision.length / 3 }, (_, i) => i), boundary: new Float32Array() }));
  await writeFile(join(outDir, TRANSIT_COLLISION), col);
  console.log(`transit: ${build.models.size} models, ${build.collision.length / 9} collision triangles, ${build.openings.length} openings in the ground`);
  return { models, collision: { file: TRANSIT_COLLISION, bytes: col.byteLength }, bin: col };
}

/**
 * `--transit-only`: rebuilds the Stadtbahn alone (tunnels, stations, stairs, tracks and stops) into an existing world,
 * in seconds: from the cached OSM data, the world's terrain.bin and the city raster the last full run left
 * (TRANSIT_ENV; refused unless it was built for this folder's terrain.bin). The stairwells are cut out of the ground and the pavement by the full run only: if they moved, it warns.
 */
async function transitOnly(outDir: string, timetable: Timetable): Promise<void> {
  for (const file of [join(outDir, 'manifest.json'), join(outDir, 'terrain.bin'), TRANSIT_ENV]) {
    if (!existsSync(file)) throw new Error(`--transit-only: ${file} is missing; run the full pipeline once`);
  }
  // the world's terrain, read point by point from the file (never decoded whole); closed however this part ends
  const file = TerrainFile.open(join(outDir, 'terrain.bin'));
  let build: TransitBuild | null, f: ReturnType<typeof parseOsm>, manifest: WorldManifest;
  try {
    // the cached raster must belong to this folder's world (the last full run may have written another folder)
    let cached: ReturnType<typeof decodeEnv>;
    try {
      cached = decodeEnv(await readFile(TRANSIT_ENV));
    } catch (err) {
      throw new Error(`--transit-only: ${TRANSIT_ENV}: ${err instanceof Error ? err.message : String(err)}; run the full pipeline into ${outDir} first`);
    }
    checkEnvTerrain(cached.terrain, fileContentHash(file));
    const osmJson: unknown = JSON.parse(await readFile(join(RAW_DIR, 'osm.json'), 'utf8'));
    f = parseOsm(osmJson);
    const terrain = new TerrainSampler(file);
    manifest = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8')) as WorldManifest;
    build = await buildNetwork(parseRoutes(osmJson, JSON.parse(await readFile(join(RAW_DIR, TRANSIT_ROUTES_FILE), 'utf8'))), railWays(osmJson), f,
      { terrain, area: worldRect(f.boundary), ...cached.env });
  } finally {
    file.close();
  }
  if (!build) throw new Error('--transit-only: the OSM data has no transit line');
  await withTimetable(build, worldRect(f.boundary), timetable);
  const before = JSON.stringify(manifest.transit?.openings ?? []), after = JSON.stringify(build.transit.openings);
  if (before !== after) console.warn('transit: the stairwells moved; the ground and the pavement are only cut out for them by a full pipeline run');
  await beginWorldWrite(outDir, /^transit_.*\.glb$/); // (the index goes too, until the new one is written)
  const files = await writeTransit(outDir, build, new Set(manifest.chunks.map((c) => c.key)));
  manifest.models = [...manifest.models.filter((m) => !m.id.startsWith('transit_')), ...files.models];
  manifest.transit = build.transit;
  manifest.transitCollision = files.collision;
  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest));
  await writeWorldIndex(outDir); // (last: the dev script restarts the game server when index.json changes)
  await logWorldHash(outDir);
}

/**
 * `--list-shops`: every shop in the play area on Neusser Straße (OSM address, or placed in a building with an
 * NRW Neusser Str. address), as JSON lines { realName, type, address } — input for data/shop-names.json.
 */
function listNeusserShops(f: ReturnType<typeof parseOsm>, placed: WorldManifest['shops'], buildings: readonly BuildingRecord[]): void {
  const neusserBuilding = new Set(buildings.filter((b) => b.flags & 1).map((b) => b.id));
  let n = 0;
  for (const s of f.shops) {
    const p = placed.find((q) => q.x === s.pos.x && q.z === s.pos.z);
    if (!p) continue; // outside the play area
    const onNeusser = isNeusserAddress(s.street) || (!s.street && p.buildingId !== undefined && neusserBuilding.has(p.buildingId));
    if (!onNeusser) continue;
    const address = s.street ? `${s.street} ${s.housenumber ?? ''}`.trim() : 'Neusser Str. (Gebäudeadresse)';
    console.log(JSON.stringify({ realName: s.name ?? null, type: s.type, address }));
    n++;
  }
  console.log(`${n} shops on Neusser Straße`);
}

function fail(msg: string): never {
  throw new Error(msg);
}

main().catch((err) => {
  if (err instanceof UsageError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
