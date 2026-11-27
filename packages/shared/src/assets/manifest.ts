import { BIKE_TYPES, type BikeType } from '../physics/biketypes';
import { CAR_TYPES, type CarType } from '../physics/cartypes';
import type { Transit } from '../transit';
import type { ChunkEntry } from '../world/directory';

/** Player character models (data/models/character, character_<variant>.glb). */
export const CHARACTER_VARIANTS = ['man', 'woman'] as const;
export type CharacterVariant = (typeof CHARACTER_VARIANTS)[number];

/**
 * World manifest (apps/client/public/world/manifest.json), written by the pipeline.
 *
 * Chunks: the world is split into CHUNK_SIZE × CHUNK_SIZE m squares, chunk (ix, iz) covering
 * x ∈ [ix·200, ix·200+200), z ∈ [iz·200, iz·200+200). Buildings go to the chunk of their centroid,
 * street triangles to the chunk of the triangle centroid, so geometry may stick out of its square.
 * Chunk `x`/`z` are that square's world-space min corner. Vertex positions inside chunk_*.glb are in
 * WORLD space (no per-chunk offset, node transform is identity): coordinates stay below ~3 km, where
 * float32 is still sub-millimetre, and client and collision share one frame without bookkeeping.
 *
 * chunk_{ix}_{iz}.glb layout: up to 14 meshes named ground, buildings, road, sidewalk, curb, trackbed,
 * tram, green, squares, markings, parking, water (the river surface), bridge (bridge slabs, parapets and piers;
 * uv = metres along / up), steel (the truss arches of railway bridges;
 * uv = metres along / up) (empty ones omitted), EXT_meshopt_compression. `buildings` carries
 * POSITION, NORMAL, _FACADEUV (vec2), _KIND (0 wall / 1 roof), _SEED (buildingSeed / 2^32), _FLAGS (bit 0
 * Neusser Str., bit 1 backdrop), all float; the scene's extras.buildings lists { id, firstVertex, vertexCount }
 * per building (contiguous vertex ranges of the buildings mesh). Street meshes (trackbed = track bed
 * built from the tram rails) carry POSITION and TEXCOORD_0 (metres); `markings` also _MARK (float, 0 white /
 * 1 red cycle crossing), `parking` has uv.y = metres from the kerb. `ground` is the terrain surface of
 * the chunk square (grid points on [x, x+200] × [z, z+200], edges shared with the neighbours, cells split
 * along TERRAIN_DIAGONAL) with POSITION, NORMAL and TEXCOORD_0 (world x/z in metres); every chunk square of
 * the world area has a chunk once terrain is present, also without buildings or streets.
 */
export const CHUNK_SIZE = 200;
const BIKE_TYPE_COUNT = BIKE_TYPES.length;

/**
 * Height of a shop sign's board centre above its building's LoD2 base (m): the middle of the shopfront sign band of
 * the facade shader (client materials/storeys.ts SHOP: 3.6–4.35 m). Manifest sign.y = base + SIGN_Y.
 */
export const SIGN_Y = 3.975;

/**
 * A shop: label = invented name shown on the sign; sign = board centre in front of the street-facing wall of the
 * building, y = board centre height (LoD2 base of the building + SIGN_Y), heading = outward wall normal (the side it is
 * read from), width in m.
 */
export type Shop = { x: number; z: number; label: string; type: string; buildingId?: string; sign?: { x: number; y: number; z: number; heading: number; width: number } };

export type WorldManifest = {
  version: 2;
  origin: { e: number; n: number };
  chunkSize: 200;
  chunks: { key: string; x: number; z: number; file: string; bytes: number }[];
  /** Spawn point; y = terrain height at the spawn + sidewalk height. */
  spawn: { x: number; y: number; z: number; heading: number };
  boundary: [number, number][];
  lamps: [number, number][];
  trees: [number, number][];
  /**
   * Tram stop shelters: x/z = shelter centre (3.5 m beside the track); heading = track direction at the stop
   * (forward = (sin h, cos h)), oriented so the track lies to the left of it.
   */
  tramStops: { name: string; x: number; z: number; heading: number }[];
  /**
   * Shops: label = invented name shown on the sign; sign = board centre in front of the street-facing wall of
   * the building, y = board centre height (LoD2 base of the building + SIGN_Y), heading = outward wall normal
   * (the side it is read from), width in m.
   */
  shops: Shop[];
  /** Parked cars: type = index in CAR_TYPES (missing in older manifests → 0, kleinwagen). */
  parked: { x: number; z: number; heading: number; color: number; type?: number }[];
  /** Car models (car_<type>.glb and its distance version car_<type>_lod.glb, nodes per data/models/cars/README.md). Missing in older manifests → []. */
  carModels: { type: CarType; file: string; lod: string; bytes: number }[];
  /**
   * Hand-made replacement models (data/building-overrides.json): `file` is a glTF binary in world space,
   * loaded and unloaded together with chunk `chunk` (the chunk of the replaced building's centroid).
   * Several buildings may share one model; `id` is the first of them.
   */
  models: { id: string; chunk: string; file: string; bytes: number }[];
  /**
   * Bike rack hoops (one entry per hoop): kind 0 = stand (inverted U), 1 = wall loop / bollard; heading = the
   * direction bikes stand in at the hoop (forward = (sin h, cos h)). Missing in older manifests → [].
   */
  bikeRacks: { x: number; z: number; heading: number; kind: 0 | 1 }[];
  /**
   * Rideable bikes: type = index in BIKE_TYPES (0 dutch, 1 road, 2 mtb, 3 longjohn, 4 trike, 5 soundjohn, 6 escooter),
   * color = frame (fleet) colour; bikes[0] is the cargo bike at the spawn, the one soundjohn (sound box, radio) stands at
   * Neusser Str. 381. down: lies on its side (knocked-over e-scooters; shown so until someone moves it). Missing in
   * older manifests → [].
   */
  bikes: { x: number; z: number; heading: number; type: number; color: number; down?: boolean }[];
  /** Bike models (bike_<type>.glb, nodes per data/models/bikes/README.md). Missing in older manifests → []. */
  bikeModels: { type: BikeType; file: string; bytes: number }[];
  /** Rack hoop models by kind (rack_hoop.glb, rack_wall.glb). Missing in older manifests → []. */
  rackModels: { kind: 0 | 1; file: string; bytes: number }[];
  /**
   * Skinned player figures (character_<variant>.glb, bones of MPFB's game_engine rig, rest pose standing with the arms
   * hanging; see data/models/character/README.md). Missing in older manifests → [].
   */
  characterModels: { variant: CharacterVariant; file: string; bytes: number }[];
  /** Terrain height grid (see assets/terrain.ts encodeTerrain). */
  terrain: { file: 'terrain.bin'; bytes: number };
  /** NHN height (m) of local y = 0: world y = NHN − datum. */
  datum: number;
  /** Height for the flat ground beyond the terrain grid: lowest grid-border height − 0.5 m. */
  farGroundY: number;
  /** The underground Stadtbahn (tracks, stations, stairwells; see transit.ts). Missing in older manifests and worlds without one. */
  transit?: Transit;
  /**
   * The Stadtbahn's own collision triangles (tunnel, platforms, stairs; same format as collision.bin, no boundary),
   * added to collision.bin when the world is built. A file of its own so the Stadtbahn can be rebuilt without the city.
   */
  transitCollision?: { file: string; bytes: number };
  attribution: string;
};

/**
 * World manifest version 3 (tiled world): only what is world-wide. Terrain, collision and the objects (lamps, trees,
 * parked cars, bikes, racks, shops, tram stops) live in the chunks' sim tiles (world/simtile.ts); `chunks` is the chunk
 * directory (world/directory.ts) in pipeline order (iz, then ix), which defines the ids of cars, bikes and lamps.
 * boundary: the play area's outline with the terrain height at each point (local y). spawnBike: id of the bike at the
 * spawn (null when there is none). mapTiles: the map in 1 km tiles (key 'kx_kz' of the tile containing x/1000, z/1000)
 * plus an overview for the zoomed-out map. The other fields are as in WorldManifest.
 */
export type WorldManifestV3 = {
  version: 3;
  origin: { e: number; n: number };
  chunkSize: 200;
  chunks: ChunkEntry[];
  spawn: { x: number; y: number; z: number; heading: number };
  spawnBike: number | null;
  boundary: [number, number, number][];
  carModels: WorldManifest['carModels'];
  models: WorldManifest['models'];
  bikeModels: WorldManifest['bikeModels'];
  rackModels: WorldManifest['rackModels'];
  characterModels: WorldManifest['characterModels'];
  datum: number;
  farGroundY: number;
  transit?: Transit;
  mapTiles: { size: 1000; tiles: { key: string; file: string; bytes: number }[]; overview: { file: string; bytes: number } };
  attribution: string;
};

/** Chunk key 'ix_iz' of the chunk containing world point (x, z). */
export const chunkKey = (x: number, z: number): string => `${Math.floor(x / CHUNK_SIZE)}_${Math.floor(z / CHUNK_SIZE)}`;

type Obj = Record<string, unknown>;

function fail(path: string, what: string): never {
  throw new Error(`manifest: ${path} ${what}`);
}
function obj(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(path, 'must be an object');
  return v as Obj;
}
function num(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(path, 'must be a finite number');
  return v;
}
function str(v: unknown, path: string): string {
  if (typeof v !== 'string') fail(path, 'must be a string');
  return v;
}
function arr<T>(v: unknown, path: string, item: (x: unknown, p: string) => T): T[] {
  if (!Array.isArray(v)) fail(path, 'must be an array');
  return v.map((x, i) => item(x, `${path}[${i}]`));
}
const pair = (v: unknown, p: string): [number, number] => {
  const a = arr(v, p, num);
  if (a.length !== 2) fail(p, 'must be [x, z]');
  return [a[0]!, a[1]!];
};
/** Reads the listed numeric fields of an object. */
function nums<K extends string>(v: unknown, p: string, keys: K[]): Record<K, number> {
  const o = obj(v, p);
  const out = {} as Record<K, number>;
  for (const k of keys) out[k] = num(o[k], `${p}.${k}`);
  return out;
}

/** Validates parsed JSON against the manifest schema; throws on any mismatch. */
export function parseManifest(json: unknown): WorldManifest {
  const o = obj(json, 'manifest');
  if (o.version !== 2) fail('version', 'must be 2');
  if (o.chunkSize !== CHUNK_SIZE) fail('chunkSize', `must be ${CHUNK_SIZE}`);
  const t = obj(o.terrain, 'terrain');
  if (t.file !== 'terrain.bin') fail('terrain.file', "must be 'terrain.bin'");
  return {
    version: 2,
    origin: nums(o.origin, 'origin', ['e', 'n']),
    chunkSize: CHUNK_SIZE,
    chunks: arr(o.chunks, 'chunks', (v, p) => {
      const c = obj(v, p);
      return { key: str(c.key, `${p}.key`), ...nums(c, p, ['x', 'z']), file: str(c.file, `${p}.file`), bytes: num(c.bytes, `${p}.bytes`) };
    }),
    spawn: nums(o.spawn, 'spawn', ['x', 'y', 'z', 'heading']),
    boundary: arr(o.boundary, 'boundary', pair),
    lamps: arr(o.lamps, 'lamps', pair),
    trees: arr(o.trees, 'trees', pair),
    tramStops: arr(o.tramStops, 'tramStops', (v, p) => ({ name: str(obj(v, p).name, `${p}.name`), ...nums(v, p, ['x', 'z', 'heading']) })),
    shops: arr(o.shops, 'shops', (v, p) => {
      const s = obj(v, p);
      const shop: Shop = { ...nums(s, p, ['x', 'z']), label: str(s.label, `${p}.label`), type: str(s.type, `${p}.type`) };
      if (s.buildingId !== undefined) shop.buildingId = str(s.buildingId, `${p}.buildingId`);
      if (s.sign !== undefined) shop.sign = nums(s.sign, `${p}.sign`, ['x', 'y', 'z', 'heading', 'width']);
      return shop;
    }),
    parked: arr(o.parked, 'parked', (v, p) => {
      const c: WorldManifest['parked'][number] = nums(v, p, ['x', 'z', 'heading', 'color']);
      const t = (v as Record<string, unknown>).type;
      if (t !== undefined) {
        const type = num(t, `${p}.type`);
        if (!Number.isInteger(type) || type < 0 || type >= CAR_TYPES.length) fail(`${p}.type`, `must be an integer 0..${CAR_TYPES.length - 1}`);
        c.type = type;
      }
      return c;
    }),
    carModels: o.carModels === undefined ? [] : arr(o.carModels, 'carModels', carModel),
    models: o.models === undefined ? [] : arr(o.models, 'models', model),
    bikeRacks: o.bikeRacks === undefined ? [] : arr(o.bikeRacks, 'bikeRacks', (v, p) => {
      const r = nums(v, p, ['x', 'z', 'heading', 'kind']);
      if (r.kind !== 0 && r.kind !== 1) fail(`${p}.kind`, 'must be 0 or 1');
      return { ...r, kind: r.kind };
    }),
    bikes: o.bikes === undefined ? [] : arr(o.bikes, 'bikes', (v, p) => {
      const b = nums(v, p, ['x', 'z', 'heading', 'type', 'color']);
      if (!Number.isInteger(b.type) || b.type < 0 || b.type >= BIKE_TYPE_COUNT) fail(`${p}.type`, `must be an integer 0..${BIKE_TYPE_COUNT - 1}`);
      const down = (v as { down?: unknown }).down;
      if (down !== undefined && typeof down !== 'boolean') fail(`${p}.down`, 'must be a boolean');
      return down ? { ...b, down: true } : b;
    }),
    bikeModels: o.bikeModels === undefined ? [] : arr(o.bikeModels, 'bikeModels', bikeModel),
    rackModels: o.rackModels === undefined ? [] : arr(o.rackModels, 'rackModels', rackModel),
    characterModels: o.characterModels === undefined ? [] : arr(o.characterModels, 'characterModels', characterModel),
    terrain: { file: 'terrain.bin', bytes: num(t.bytes, 'terrain.bytes') },
    datum: num(o.datum, 'datum'),
    farGroundY: num(o.farGroundY, 'farGroundY'),
    ...(o.transit === undefined ? {} : { transit: parseTransit(o.transit) }),
    ...(o.transitCollision === undefined ? {} : {
      transitCollision: { file: str(obj(o.transitCollision, 'transitCollision').file, 'transitCollision.file'), bytes: num(obj(o.transitCollision, 'transitCollision').bytes, 'transitCollision.bytes') },
    }),
    attribution: str(o.attribution, 'attribution'),
  };
}

function carModel(v: unknown, p: string): WorldManifest['carModels'][number] {
  const c = obj(v, p);
  const type = str(c.type, `${p}.type`);
  if (!(CAR_TYPES as readonly string[]).includes(type)) fail(`${p}.type`, `must be one of ${CAR_TYPES.join(', ')}`);
  return { type: type as CarType, file: str(c.file, `${p}.file`), lod: str(c.lod, `${p}.lod`), bytes: num(c.bytes, `${p}.bytes`) };
}
function model(v: unknown, p: string): WorldManifest['models'][number] {
  const x = obj(v, p);
  return { id: str(x.id, `${p}.id`), chunk: str(x.chunk, `${p}.chunk`), file: str(x.file, `${p}.file`), bytes: num(x.bytes, `${p}.bytes`) };
}
function bikeModel(v: unknown, p: string): WorldManifest['bikeModels'][number] {
  const b = obj(v, p);
  const type = str(b.type, `${p}.type`);
  if (!(BIKE_TYPES as readonly string[]).includes(type)) fail(`${p}.type`, `must be one of ${BIKE_TYPES.join(', ')}`);
  return { type: type as BikeType, file: str(b.file, `${p}.file`), bytes: num(b.bytes, `${p}.bytes`) };
}
function rackModel(v: unknown, p: string): WorldManifest['rackModels'][number] {
  const r = obj(v, p);
  const kind = num(r.kind, `${p}.kind`);
  if (kind !== 0 && kind !== 1) fail(`${p}.kind`, 'must be 0 or 1');
  return { kind: kind as 0 | 1, file: str(r.file, `${p}.file`), bytes: num(r.bytes, `${p}.bytes`) };
}
function characterModel(v: unknown, p: string): WorldManifest['characterModels'][number] {
  const c = obj(v, p);
  const variant = str(c.variant, `${p}.variant`);
  if (!(CHARACTER_VARIANTS as readonly string[]).includes(variant)) fail(`${p}.variant`, `must be one of ${CHARACTER_VARIANTS.join(', ')}`);
  return { variant: variant as CharacterVariant, file: str(c.file, `${p}.file`), bytes: num(c.bytes, `${p}.bytes`) };
}
const fileRef = (v: unknown, p: string): { file: string; bytes: number } => {
  const f = obj(v, p);
  return { file: str(f.file, `${p}.file`), bytes: num(f.bytes, `${p}.bytes`) };
};
const count = (v: unknown, p: string): number => {
  const n = num(v, p);
  if (!Number.isInteger(n) || n < 0) fail(p, 'must be a non-negative integer');
  return n;
};
function chunkEntry(v: unknown, p: string): ChunkEntry {
  const c = obj(v, p);
  const ix = num(c.ix, `${p}.ix`), iz = num(c.iz, `${p}.iz`), key = str(c.key, `${p}.key`);
  if (!Number.isInteger(ix) || !Number.isInteger(iz)) fail(p, 'ix and iz must be integers');
  if (key !== `${ix}_${iz}`) fail(`${p}.key`, `must be '${ix}_${iz}'`);
  return {
    key, ix, iz,
    glb: c.glb === null ? null : fileRef(c.glb, `${p}.glb`),
    sim: fileRef(c.sim, `${p}.sim`),
    cars: count(c.cars, `${p}.cars`), bikes: count(c.bikes, `${p}.bikes`), lamps: count(c.lamps, `${p}.lamps`),
  };
}

/** Validates parsed JSON against the version 3 manifest schema; throws on any mismatch. */
export function parseManifestV3(json: unknown): WorldManifestV3 {
  const o = obj(json, 'manifest');
  if (o.version !== 3) fail('version', 'must be 3');
  if (o.chunkSize !== CHUNK_SIZE) fail('chunkSize', `must be ${CHUNK_SIZE}`);
  const spawnBike = o.spawnBike === null ? null : count(o.spawnBike, 'spawnBike');
  const mt = obj(o.mapTiles, 'mapTiles');
  if (mt.size !== 1000) fail('mapTiles.size', 'must be 1000');
  return {
    version: 3,
    origin: nums(o.origin, 'origin', ['e', 'n']),
    chunkSize: CHUNK_SIZE,
    chunks: arr(o.chunks, 'chunks', chunkEntry),
    spawn: nums(o.spawn, 'spawn', ['x', 'y', 'z', 'heading']),
    spawnBike,
    boundary: arr(o.boundary, 'boundary', (v, p) => {
      const a = arr(v, p, num);
      if (a.length !== 3) fail(p, 'must be [x, y, z]');
      return [a[0]!, a[1]!, a[2]!] as [number, number, number];
    }),
    carModels: arr(o.carModels, 'carModels', carModel),
    models: arr(o.models, 'models', model),
    bikeModels: arr(o.bikeModels, 'bikeModels', bikeModel),
    rackModels: arr(o.rackModels, 'rackModels', rackModel),
    characterModels: arr(o.characterModels, 'characterModels', characterModel),
    datum: num(o.datum, 'datum'),
    farGroundY: num(o.farGroundY, 'farGroundY'),
    ...(o.transit === undefined ? {} : { transit: parseTransit(o.transit) }),
    mapTiles: {
      size: 1000,
      tiles: arr(mt.tiles, 'mapTiles.tiles', (v, p) => ({ key: str(obj(v, p).key, `${p}.key`), ...fileRef(v, p) })),
      overview: fileRef(mt.overview, 'mapTiles.overview'),
    },
    attribution: str(o.attribution, 'attribution'),
  };
}

/** Parses a version 2 or 3 manifest (discriminated on `version`). */
export function parseAnyManifest(json: unknown): WorldManifest | WorldManifestV3 {
  const v = obj(json, 'manifest').version;
  if (v === 2) return parseManifest(json);
  if (v === 3) return parseManifestV3(json);
  return fail('version', 'must be 2 or 3');
}

function parseTimetable(v: unknown, p: string): NonNullable<Transit['tracks'][number]['timetable']> {
  const o = obj(v, p), days = arr(o.days, `${p}.days`, (d, q) => arr(d, q, num));
  if (days.length !== 3) fail(`${p}.days`, 'must hold three lists (weekday, Saturday, Sunday)');
  return { patterns: arr(o.patterns, `${p}.patterns`, (x, q) => arr(x, q, num)), days: [days[0]!, days[1]!, days[2]!] };
}

function parseTransit(v: unknown): Transit {
  const o = obj(v, 'transit');
  return {
    headway: num(o.headway, 'transit.headway'),
    stations: arr(o.stations, 'transit.stations', (x, p) => ({ name: str(obj(x, p).name, `${p}.name`), ...nums(x, p, ['x', 'y', 'z']) })),
    tracks: arr(o.tracks, 'transit.tracks', (x, p) => {
      const t = obj(x, p), pts = arr(t.pts, `${p}.pts`, num);
      if (pts.length < 6 || pts.length % 3 !== 0) fail(`${p}.pts`, 'must hold at least two x, y, z points');
      return {
        pts,
        stops: arr(t.stops, `${p}.stops`, (y, q) => {
          const s = nums(y, q, ['station', 's', 'side']);
          if (s.side !== 1 && s.side !== -1) fail(`${q}.side`, 'must be 1 or -1');
          return { ...s, side: s.side, ...(obj(y, q).under === true ? { under: true } : {}) };
        }),
        ...(t.line === undefined ? {} : { line: str(t.line, `${p}.line`) }),
        ...(t.to === undefined ? {} : { to: str(t.to, `${p}.to`) }),
        ...(t.headway === undefined ? {} : { headway: num(t.headway, `${p}.headway`) }),
        ...(t.phase === undefined ? {} : { phase: num(t.phase, `${p}.phase`) }),
        ...(t.timetable === undefined ? {} : { timetable: parseTimetable(t.timetable, `${p}.timetable`) }),
      };
    }),
    openings: arr(o.openings, 'transit.openings', (x, p) => arr(x, p, num)),
  };
}
