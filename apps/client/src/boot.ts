import {
  ACESFilmicToneMapping, Mesh, PCFShadowMap, PerspectiveCamera, PlaneGeometry, Scene, Timer, WebGLRenderer,
} from 'three';
import {
  CHARACTER_VARIANTS, ChunkDirectory, localToWgs84, parseManifestV3, parseMapData, parseTimeOverride, SECTION_STRIDE, sectionStates, sunState, surfaceY,
  MANIFEST_FILE, UNKNOWN_WEATHER, weatherPreset, worldHash,
  type ChatChannel, type SunState, type Weather, type WorldManifestV3,
} from '@nn/shared';
import { NoWebGLError } from './errors';
import { fadeOutIntroMusic } from './intro-music';
import { bootErrorMessage, Hud } from './hud';
import { DEFAULT_QUALITY, DEFAULT_TOUCH_QUALITY, nextQuality, QUALITY, QUALITY_LABEL, storedQuality, storeQuality, type QualityLevel } from './quality';
import { DownloadMeter, downloadSummary, trackFetch } from './downloads';
import { WorldLoader } from './loader';
import { loadWorldFiles, type WorldFiles } from './world-files';
import { devAllowed, parseCamParam, withDateParam } from './devparams';
import { Lighting } from './lighting';
import { CLEAR_LOOK, WeatherBlend } from './weather/look';
import { Precipitation } from './weather/precip';
import { WeatherBadge } from './weather/badge';
import { RestartBanner, restartSecondsLeft } from './restart-banner';
import { reloadWhenRestarted, RESTART_TEXT, restartPending } from './restart-reload';
import { Props } from './props';
import { DrawTiles } from './draw-tiles';
import {
  Adopter, browserDecoder, ClientObjectSource, failedKeys, fileReader, groundNotice, groundOf, loadTiledSim, TileStreamer, undergroundAt, type ClientTileSource, type DecodeTile,
} from './sim-tiles';
import { BoundaryGlow } from './boundary-glow';
import { loadTreeVariants } from './trees';
import { CAMERA_FOV } from './camera';
import { DebugOverlay } from './debug';
import { setServerVersion } from './version-label';
import { attachInput, Input } from './input';
import { TouchControls, touchPreferred } from './touch';
import { Game } from './game';
import { storeCharacter, storedCharacter } from './characters';
import { OfflineSession, type Session } from './session';
import { mapPlayers, OnlineSession, remoteList, type RemotePlayerInfo } from './net/online-session';
import { Lobby } from './net/lobby';
import { Connection, connectRoom, JoinRejected, STATUS_TEXTS } from './net/connection';
import { AudioMixer } from './audio/mixer';
import { Radio } from './audio/radio';
import { RadioTuner, type StationId } from './audio/stations';
import { GameAudio } from './audio/game-audio';
import { RemoteAudio } from './audio/remote-audio';
import { RadioWheel } from './radio-wheel';
import { MapTiles } from './map/tiles';
import { StreetTracker } from './map/street';
import { Minimap } from './map/minimap';
import { BigMap } from './map/big-map';
import { ChatController } from './chat/chat';
import type { ChatLine } from './chat/chat-log';

declare global {
  interface Window {
    __nnReady?: boolean | 'error';
    /** Dev: the renderer's per-frame statistics (draw calls, triangles). */
    __nnInfo?: () => { calls: number; triangles: number };
    /**
     * Dev/tests: what the player is doing (radio: the chosen station, null on foot), physics steps so far, and the
     * height of the first static surface below 100 m above the terrain at (x, z).
     */
    __nnState?: () => {
      mode: 'walk' | 'drive' | 'ride' | 'sit'; bikeType: string | null; flying: boolean; /** Fell off a bike: lying or getting up. */ fallen: boolean; x: number; y: number; z: number; /** The follow camera's yaw (forward = (sin, cos) in x/z). */ yaw: number; speed: number; steps: number; radio: StationId | null;
      engine: 'off' | 'starting' | 'running'; mapOpen: boolean; wheelOpen: boolean; wheelHighlighted: StationId | null;
      /** Online: how far (m) server corrections moved the rendered own pose in the last frame (0 offline). */
      correction: number;
      /** Playing on a server. */
      online: boolean;
      /** Players in the room (1 offline). */
      players: number;
      /** Online: reconciliations so far (replayed, skipped because the prediction matched, set hard); null offline. */
      reconciles: { replayed: number; skipped: number; hard: number } | null;
    };
    __nnSurfaceY?: (x: number, z: number) => number | null;
    /**
     * Read-only: the active train sections (underground Stadtbahn) nearest to (x, z), nearest first: centre at rail-top
     * height, yaw, speed (m/s), doors open left/right (0..1), station stood at (index, −1 while driving).
     */
    __nnTrains?: (x: number, z: number, n?: number) => { x: number; y: number; z: number; yaw: number; speed: number; left: number; right: number; station: number }[];
    /** Dev/debug: the server connection (null offline). */
    __nnConn?: () => Connection | null;
    /** Online (read-only): the other players as sampled for the current frame; mode 'down' = knocked over. */
    __nnRemote?: () => RemotePlayerInfo[];
    /** Online (read-only): remote car sound voices (engines, horns, the remote radio's station, engine fade levels by car). */
    __nnRemoteAudio?: () => { engines: number; horns: number; radio: StationId | null; levels: [number, number][] };
    /** Dev build only (and, online, only with a dev-mode server): mouse movement (px) as if under pointer lock, e.g. to point the radio wheel headless. */
    __nnWheelNudge?: (dx: number, dy: number) => void;
    /** Where free-fly is allowed: puts the free-fly camera at (x, y, z) looking along yaw / pitch (degrees, as ?cam), e.g. for stills. */
    __nnFlyTo?: (x: number, y: number, z: number, yawDeg: number, pitchDeg: number) => void;
    /**
     * Read-only: the simulation's tiles: chunks loaded, chunk adds and removals so far, chunks built so far and ms each of
     * the last ones took to build, the chunks whose download failed and wait for a retry.
     */
    __nnTiles?: () => { loaded: number; revision: number; built: number; buildMs: number[]; failing: string[] };
    /** Read-only: the map tiles loaded, their downloads in flight, the store's revision, the tiles waiting for a retry. */
    __nnMap?: () => { loaded: string[]; pending: number; revision: number; failing: string[] };
    /**
     * Read-only: what is drawn of the world's objects: chunks drawn and decoded objects kept, lamps, trees and their
     * buffers' capacities, shop sign atlases alive, tram stops; parked cars and bikes drawn and their capacities.
     */
    __nnDraw?: () => Record<string, number>;
    /** Online, where write hooks are allowed: send a chat line, the chat log, live speech bubbles. */
    __nnChat?: { send: (c: ChatChannel, t: string) => void; lines: () => readonly ChatLine[]; bubbles: () => number };
  }
  interface ImportMeta { readonly env: { readonly DEV: boolean } }
}

const params = new URLSearchParams(location.search);
const debug = params.get('debug') === '1';
// dev hooks: ?time=HH:MM overrides the wall-clock time, ?date=YYYY-MM-DD the date (sun position)
const timeOverride = params.get('time') ?? undefined;
const dateOverride = params.get('date');
const currentSun = (): SunState => sunState(withDateParam(new Date(), dateOverride), timeOverride);
// dev hook: ?cam=x,y,z,yawDeg,pitchDeg spawns the player at x/z facing yaw (manifest heading convention), camera pitch
const devCamParam = parseCamParam(params.get('cam'));
// ?offline=1: a local WorldSim without a server and without the name dialog; only with the dev server or ?debug=1,
// otherwise ignored (everyone else plays online)
const offline = params.get('offline') === '1' && (import.meta.env.DEV || debug);
/** The local player's id in an offline session. */
const OFFLINE_ME = 0;
const DEG = Math.PI / 180;

const canvas = document.getElementById('game') as HTMLCanvasElement;
const hud = new Hud(document.body, !offline);
/** Where the world files come from; set once index.json and /config.json have loaded (before any world file download). */
let worldFiles: WorldFiles | null = null;
// every download while the game boots is counted; if loading takes a while the loading screen shows the details
// (world files from the bucket are named by their content hash only: the index gives their logical names)
const downloads = new DownloadMeter((url) => worldFiles?.nameOf(url) ?? null);
const untrackFetch = trackFetch(downloads);
/** The detailed download panel appears once booting has taken this long and bytes are still on their way. */
const DOWNLOAD_DETAILS_AFTER_MS = 1500;
const bootStart = performance.now();
let downloadDetails = false;
/** The name dialog while it is up (it covers the loading screen, so it shows the download line too). */
let lobby: Lobby | null = null;
const downloadTimer = window.setInterval(() => {
  const now = performance.now();
  const s = downloads.snapshot(now);
  if (!downloadDetails && now - bootStart >= DOWNLOAD_DETAILS_AFTER_MS && s.active > 0) downloadDetails = true;
  if (!downloadDetails) return;
  hud.setDownloads(s);
  lobby?.setDownload(s.total > 0 ? s.received / s.total : 0, downloadSummary(s));
}, 250);
/** Loading screen gone (or failed): stop counting. */
function stopDownloadMeter(): void {
  window.clearInterval(downloadTimer);
  untrackFetch();
}
/** Shows the boot error on the loading screen and stops the boot. */
function bootFailed(err: unknown): never {
  console.error(err);
  stopDownloadMeter();
  fadeOutIntroMusic();
  hud.showError(bootErrorMessage(err));
  window.__nnReady = 'error';
  throw err;
}
// WebGL2 is checked before anything else is set up
if (!document.createElement('canvas').getContext('webgl2')) bootFailed(new NoWebGLError());
/** Graphics quality (G cycles it; ?quality=low|medium|high overrides the stored choice). */
// phones and tablets start on the lightest level (a coarse primary pointer, as for the touch controls)
let qualityLevel: QualityLevel = storedQuality(params.get('quality'), window.matchMedia('(pointer: coarse)').matches ? DEFAULT_TOUCH_QUALITY : DEFAULT_QUALITY);
/** Antialiasing is fixed with the WebGL context: a level switch changes it only on the next page load. */
const bootAntialias = QUALITY[qualityLevel].antialias;
let renderer: WebGLRenderer;
try {
  renderer = new WebGLRenderer({ canvas, antialias: bootAntialias, reversedDepthBuffer: true });
} catch (err) {
  bootFailed(new NoWebGLError(String(err)));
}
renderer.toneMapping = ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
// PCFSoftShadowMap was removed in three r18x (falls back with a warning); PCFShadowMap + radius is the soft path
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = PCFShadowMap;
window.__nnInfo = () => ({ calls: renderer.info.render.calls, triangles: renderer.info.render.triangles, quality: qualityLevel });

const scene = new Scene();

const camera = new PerspectiveCamera(CAMERA_FOV, 1, 0.3, 2000);
function resize(): void {
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, QUALITY[qualityLevel].pixelRatio));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

const input = new Input();
const LOOK_HINT = 'Klicken zum Umsehen';
// phones and tablets: sticks and buttons on screen (?touch=1 forces them, ?touch=0 hides them)
const touchOn = touchPreferred(params.get('touch'), window.matchMedia('(pointer: coarse)').matches);
// declared before the first top-level await: the lock callback below may run while the world index loads
let game: Game | null = null;
/** Minimap and big map over the map tiles; stay null when the map overview fails to load (the game runs without a map). */
let maps: { tiles: MapTiles; minimap: Minimap; bigMap: BigMap; tracker: StreetTracker } | null = null;
attachInput(input, canvas, (locked) => {
  hud.setHint(locked ? (game?.modeHint ?? '') : LOOK_HINT);
  game?.map.onLockChange(locked);
}, touchOn);
const touch = new TouchControls(document.body, input, touchOn);
// the world index (and the bucket the server names, if any) before anything of the world can be loaded
const worldLoad = await loadWorldFiles().catch(bootFailed);
const files = worldFiles = worldLoad.files;
const world = new WorldLoader(scene, files);

// sound: nothing plays before the first user gesture; the recordings load in parallel with the world
const mixer = new AudioMixer();
const radio = new Radio(() => new Audio(), {
  onConnecting: () => gameAudio.radioEvents.onConnecting(),
  onPlaying: () => gameAudio.radioEvents.onPlaying(),
  onUnreachable: () => gameAudio.radioEvents.onUnreachable(),
});
// the other players' cars: a second stream element per remote radio, routed through Web Audio (the own radio stays plain)
const remoteAudio = new RemoteAudio(mixer, () => new Audio());
const gameAudio = new GameAudio({ mixer, radio, tuner: new RadioTuner(), flash: (t) => hud.flash(t), remote: remoteAudio });
const radioWheel = new RadioWheel(document.body);
gameAudio.load().catch(console.error);
// no `once`: a later rejected play()/resume() is retried on the next gesture (unlock is idempotent)
window.addEventListener('pointerdown', () => gameAudio.unlock());
// Safari counts a finger's pointerup/touchend as the gesture that may start sound, not its pointerdown
window.addEventListener('pointerup', () => gameAudio.unlock());
window.addEventListener('touchend', () => gameAudio.unlock());
window.addEventListener('keydown', () => gameAudio.unlock());
document.addEventListener('visibilitychange', () => gameAudio.setHidden(document.hidden));

// far ground beyond the terrain grid (the chunks' `ground` meshes cover the world area); y from the manifest
const farGround = new Mesh(new PlaneGeometry(6000, 6000), world.street.ground);
farGround.rotation.x = -Math.PI / 2;
farGround.renderOrder = -1;
farGround.receiveShadow = true;
farGround.visible = false; // until the manifest says how low it lies
scene.add(farGround);

/** The chat (online only). */
let chat: ChatController | null = null;
let bigMapOpen = false;
let fps = 0;
/** The game's session once online (the debug overlay's net lines). */
let onlineSession: OnlineSession | null = null;
if (debug) {
  const pad = (n: number): string => String(n).padStart(2, '0');
  new DebugOverlay(document.body, () => {
    const d = withDateParam(new Date(), dateOverride);
    const t = parseTimeOverride(timeOverride) ?? { h: d.getHours(), m: d.getMinutes() };
    // player view: the player's position (a ?cam link respawns the player there), camera yaw/pitch;
    // free-fly: the camera itself
    const flying = !game || game.flying;
    const p = flying ? camera.position : game!.focus();
    const yaw = flying ? (game ? game.fly.heading : 0) : game!.follow.yaw;
    const pitch = flying ? (game ? game.fly.pitch : 0) : game!.follow.pitch;
    return {
      x: p.x, y: p.y, z: p.z, yawDeg: yaw / DEG, pitchDeg: pitch / DEG,
      time: `${pad(t.h)}:${pad(t.m)}`, date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    };
  }, () => ({
    ...localToWgs84(camera.position.x, camera.position.z), fps,
    drawCalls: renderer.info.render.calls, chunks: world.loadedKeys().size,
    net: onlineSession?.stats() ?? null,
  }));
}

let lighting: Lighting | null = null;
let precip: Precipitation | null = null;
/** 0..1: the player is below the ground (eased), and the loaded ground to tell by (null where none is loaded). */
let underground = 0;
let groundNow: ((x: number, z: number) => number | null) | null = null;
let boundaryGlow: BoundaryGlow | null = null;
/** Keeps the sim tiles around the players (set once the world is up); its source's failures for the notice. */
let streamer: TileStreamer | null = null;
let tileSource: ClientTileSource | null = null;
let streamRevision = -1;
/** s the own figure has been held (its ground not loaded), for the notice. */
let heldFor = 0;
/** Applies the current quality level to the renderer, lights, shadows, view distance, chunks, trees, cars and rain/snow (all live but MSAA). */
function applyQuality(): void {
  const q = QUALITY[qualityLevel];
  resize();
  lighting?.setQuality(q);
  precip?.setQuality(q);
  props?.setTreeRadii(q.treeRadius, q.treeShadowRadius);
  world.setRadii(q.loadRadius, q.unloadRadius);
  game?.setQuality(q);
}
let props: Props | null = null;
let propsRevision = -1;
let sun = currentSun();
let nightFactor = sun.nightFactor;
let sunAge = 0;
/** Dev override from `?weather=` (set once the dev permissions are known). */
let weatherOverride: Weather | null = null;
const weatherBlend = new WeatherBlend();
const weatherBadge = new WeatherBadge(document.body);
const restartBanner = new RestartBanner(document.body);
/** The blended weather of this frame; Tasks 5-8 pass it on to lighting, particles, audio and HUD. */
let look = CLEAR_LOOK;
const timer = new Timer();
/** Frame cap: high-refresh displays (120/144 Hz) render at most 60 fps. */
const FRAME_MS = 1000 / 60;
let lastFrame = -Infinity;
renderer.setAnimationLoop((t: number) => {
  const elapsed = t - lastFrame;
  if (elapsed < FRAME_MS - 1) return; // 1 ms slack so a 60 Hz vsync never skips a frame
  // Advance on a fixed 60 Hz grid so 144 Hz averages 60 fps instead of 48;
  // the clamp drops the backlog after a stall instead of bursting to catch up.
  lastFrame = Math.max(lastFrame + FRAME_MS, t - FRAME_MS);
  timer.update(t);
  const dt = Math.min(timer.getDelta(), 0.1);
  if (dt > 0) fps += (1 / dt - fps) * 0.1;
  if (game && lighting && props) {
    if (chat) {
      // Enter opens the chat (not over the big map; a press there is dropped, it would open the chat on closing it)
      const enter = input.consume('Enter'), numEnter = input.consume('NumpadEnter');
      if ((enter || numEnter) && !chat.isOpen && !bigMapOpen) chat.openInput();
      chat.tick(performance.now());
    }
    if (input.consume('KeyG')) {
      qualityLevel = nextQuality(qualityLevel);
      storeQuality(qualityLevel);
      applyQuality();
      const aa = QUALITY[qualityLevel].antialias === bootAntialias ? '' : ' (Kantenglättung ab dem nächsten Laden)';
      hud.flash(`Grafik: ${QUALITY_LABEL[qualityLevel]}${aa}`);
    }
    touch.update({
      playing: true, mode: game.mode === 'sit' ? 'walk' : game.mode, bikeType: game.bikeType(), heli: game.heli, radio: game.radioOn, disco: game.discoAvailable,
      mapOpen: game.map.open, muted: gameAudio.isMuted, flying: game.flying,
    });
    touch.tick(dt);
    // underground (a station, the tunnel): no rain or snow, no city ambience, and lights on as at night (where the
    // ground is not loaded the last value stays)
    {
      const f = game.focus(), below = groundNow ? undergroundAt(f.y, groundNow(f.x, f.z)) : 0;
      if (below !== null) underground += (below - underground) * Math.min(1, dt * 3);
      game.underground = underground;
    }
    // the sim tiles around the players (and the free-fly camera): a little each frame (one ensure at a time)
    streamer?.follow(game.flying ? camera.position : null);
    streamer?.update();
    game.frame(dt, Math.max(nightFactor, underground));
    {
      const s = game.session as { held?: boolean };
      heldFor = s.held ? heldFor + dt : 0;
      const f = heldFor > 0 && streamer ? game.session.sim.player(game.session.me).pos : null;
      hud.setGroundNotice(tileSource && f ? groundNotice(heldFor, tileSource.failing(), performance.now(), streamer!.waitingAt(f.x, f.z)) : '');
    }
    for (const i of game.takeFallenLamps()) {
      props.knockDown(i);
      lighting.lampOut(i);
    }
    // lamps the server (or its reset) stood up again, or a predicted knock it never confirmed (a lamp the sim does not
    // hold – its chunk not simulated here – stays down as reported until its chunk comes and the server tells)
    for (const i of props.fallenLamps()) {
      const sp = game.session.sim.props;
      if (sp.lampPose(i) === undefined || !sp.isStanding(i)) continue;
      props.standUp(i);
      lighting.lampOn(i);
    }
    props.syncFallen((i) => game!.session.sim.props.lampPose(i));
    radioWheel.render({ ...game.wheelState, current: gameAudio.station });
    if (maps) {
      const flying = game.flying;
      const p = flying ? camera.position : game.focus();
      const yaw = flying ? game.fly.heading : game.follow.yaw;
      const open = game.map.open;
      if (open !== bigMapOpen) {
        bigMapOpen = open;
        if (open) maps.bigMap.open(p.x, p.z);
        else maps.bigMap.close();
        maps.minimap.setVisible(!open);
      }
      const others = onlineSession ? mapPlayers(onlineSession.remote(), onlineSession.roster(), onlineSession.me) : [];
      maps.tiles.follow(p.x, p.z);
      maps.minimap.update(p.x, p.z, yaw, maps.tracker.update(p.x, p.z), others);
      if (open) maps.bigMap.update(game.mapInput, { x: p.x, z: p.z, yaw }, others);
    }
    world.update(camera.position);
    // lamps, trees, shelters and signs of the drawn chunks (their GLB in the scene, their tile's objects here)
    if (drawTiles && drawTiles.revision !== propsRevision) {
      propsRevision = drawTiles.revision;
      props.rebuild(drawTiles.drawn);
      lighting.lampsChanged();
    }
    // the glow's foot follows the sim tiles' terrain
    if (streamer !== null && streamer.revision !== streamRevision) {
      streamRevision = streamer.revision;
      boundaryGlow?.refresh();
    }
    props.updateTrees(camera.position.x, camera.position.z);
    sunAge += dt;
    if (sunAge >= 1) {
      sunAge = 0;
      sun = currentSun();
    }
    nightFactor = sun.nightFactor;
    const wx = weatherOverride ?? game.session.weather?.() ?? UNKNOWN_WEATHER;
    weatherBlend.offer(wx);
    weatherBadge.set(wx.known ? wx : null, nightFactor > 0.5, onlineSession ? onlineSession.stats().players : null);
    {
      const serverTick = connection?.clock.ready ? connection.clock.estimate(performance.now()) : null;
      const left = connection && serverTick !== null ? restartSecondsLeft(connection.state.restartTick, serverTick) : null;
      restartBanner.set(left);
    }
    look = weatherBlend.update(dt);
    gameAudio.weather(look.rain);
    lighting.update(sun, camera.position, look);
    precip?.update(dt, camera.position, underground > 0.5 ? { ...look, rain: 0, snow: 0 } : look);
    const f = game.flying ? camera.position : game.focus();
    boundaryGlow?.update(dt, f.x, f.z, nightFactor);
    // the far plane at the fog's end: what the fog hides completely is culled, not drawn
    const far = lighting.viewFar + 5;
    if (Math.abs(camera.far - far) > 0.5) {
      camera.far = far;
      camera.updateProjectionMatrix();
    }
    props.setNight(nightFactor);
  }
  renderer.render(scene, camera);
});

/**
 * The version 3 manifest, downloaded once: the chunk loader and the views read it, and loadTiledSim gets the same text
 * (it parses it itself).
 */
const manifestText: Promise<string> = files.fetch(MANIFEST_FILE).then((r) => r.text());
const manifestLoad: Promise<WorldManifestV3> = manifestText.then((t) => parseManifestV3(JSON.parse(t)));
/** The drawn chunks' objects: every sim tile decoded passes through it; the views draw from it (set once the manifest is in). */
let drawTiles: DrawTiles | null = null;
const drawTilesLoad: Promise<DrawTiles> = manifestLoad.then((m) => (drawTiles = new DrawTiles(new ChunkDirectory(m.chunks))));
/** The version 3 manifest and the sim tiles around the start → the simulated world (built while the spawn chunks stream in). */
let physicsLoading = true;
let worldStatus = '';
/** Why the physics waits (a spawn tile that failed: when it is tried again); empty while it just loads. */
let physicsNotice = '';
const showStatus = (): void => hud.setStatus(physicsLoading ? `${worldStatus} · ${physicsNotice || 'Physik …'}` : worldStatus);
async function loadSim(): Promise<Awaited<ReturnType<typeof loadTiledSim>>> {
  // tiles decode in a worker; only their colliders are built here (the chunks needed at the start in one go, as after
  // a teleport); every decoded tile's objects are kept for drawing (DrawTiles)
  const worker = browserDecoder();
  const decode: DecodeTile = async (buf, file) => {
    const tile = await worker(buf, file);
    (await drawTilesLoad).offer(`${tile.ix}_${tile.iz}`, tile.objects);
    return tile;
  };
  const fetchFile = (name: string, init?: { signal?: AbortSignal }): Promise<Response> =>
    (name === MANIFEST_FILE ? manifestText.then((t) => new Response(t)) : files.fetch(name, init));
  const tiles = await drawTilesLoad;
  // a spawn tile that fails is tried again after its backoff; the loading screen says when
  const t = await loadTiledSim(fetchFile, start, decode, { onRetry: (text) => { physicsNotice = text; showStatus(); } });
  // chunks drawn beyond the simulated ones get their objects files (decoded here: a few KB), not their sim tiles; one
  // whose sim tile the simulation is fetching waits for it
  tiles.attach(new ClientObjectSource(fileReader(fetchFile), t.dir), (key) => t.source.pending(key));
  physicsLoading = false; // only once the world is built
  showStatus();
  return t;
}

/**
 * The map overview → the map tiles' store for minimap, big map and street name (the tiles around the start are asked
 * for at once); a failure only means no map. Map tiles stream in later (a failed one only shows the overview).
 */
async function loadMap(): Promise<MapTiles | null> {
  try {
    const m = await manifestLoad;
    const res = await files.fetch(m.mapTiles.overview.file);
    const t = new MapTiles(parseMapData(await res.json()), m.mapTiles, (file, signal) => files.fetch(file, { signal }).then((r) => r.json()));
    t.follow(start?.x ?? m.spawn.x, start?.z ?? m.spawn.z);
    return t;
  } catch (err) {
    console.error(err);
    return null;
  }
}

/** The server connection (online mode, once joined); the game then plays on an OnlineSession. */
let connection: Connection | null = null;
const LOST_TEXT = 'Verbindung verloren – bitte Seite neu laden.';
/** An announced restart happened: the page polls for the new server and reloads (see reloadWhenRestarted; only once). */
let waitingForRestart = false;
let restartPolled = false;
/**
 * Name dialog → join. Resolves with the connection (null offline). The world keeps loading meanwhile; a version
 * conflict leaves the dialog showing its text and never resolves.
 */
async function connect(): Promise<Connection | null> {
  if (offline) return null;
  const dialog = lobby = new Lobby(document.body, CHARACTER_VARIANTS.map((v) => `/portraits/${v}.webp`), CHARACTER_VARIANTS.indexOf(storedCharacter()));
  // the world hash is the hash of index.json: it names the content of every world file
  const hashing = worldHash(worldLoad.indexBytes);
  for (;;) {
    const name = await dialog.ask();
    storeCharacter(CHARACTER_VARIANTS[dialog.variant] ?? CHARACTER_VARIANTS[0]);
    dialog.showStatus(STATUS_TEXTS.connecting);
    const hash = await hashing;
    try {
      const conn = await connectRoom(name, hash, dialog, CHARACTER_VARIANTS.indexOf(storedCharacter()));
      conn.onStatus((s) => {
        // after an announced restart: wait for the new server and reload (the ticks keep the old one from counting)
        // judged from the live state at the drop: a hidden tab renders no frames, so the render loop may have seen nothing
        if (s !== 'online' && !restartPolled && restartPending(conn.state.restartTick, conn.clock.ready)) {
          restartPolled = waitingForRestart = true;
          void reloadWhenRestarted({
            lastServerTick: conn.clock.estimate(performance.now()),
            fetchHealth: async () => {
              const r = await fetch('/healthz', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
              return r.ok ? ((await r.json()) as { ticks: number }) : null;
            },
            reload: () => location.reload(),
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          }).then((reloaded) => {
            if (reloaded) return;
            waitingForRestart = false;
            hud.setNetStatus(conn.status === 'online' ? '' : LOST_TEXT);
          });
        }
        if (waitingForRestart) hud.setNetStatus(s === 'online' ? '' : RESTART_TEXT);
        else hud.setNetStatus(s === 'reconnecting' ? STATUS_TEXTS.reconnecting : s === 'lost' ? LOST_TEXT : '');
      });
      setServerVersion(conn.welcome.version ?? null);
      conn.onWelcome((w) => setServerVersion(w.version ?? null)); // a reconnect may reach a newer server
      dialog.close();
      lobby = null;
      return conn;
    } catch (e) {
      if (!(e instanceof JoinRejected)) throw e;
      if (e.failure.kind === 'version') return new Promise<never>(() => undefined);
      // bad name: its text is shown under the field, ask again
    }
  }
}

/** An object's numbers with its keys prefixed ('car.capacity'), for the dev statistics. */
const prefix = (p: string, o: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(o).map(([k, v]) => [`${p}.${k}`, v]));

const start = devCamParam ? { x: devCamParam.x, z: devCamParam.z } : undefined;
const worldInit = drawTilesLoad.then((tiles) => world.init((p) => hud.setProgress(p), start, (s) => { worldStatus = s; showStatus(); }, manifestLoad, tiles));
Promise.all([worldInit, loadSim(), loadMap(), connect(), drawTilesLoad]).then(async ([m, { sim, source }, mapTiles, conn, tilesDrawn]) => {
  connection = conn;
  const ground = groundOf(sim);
  const tiles = new TileStreamer(sim);
  const adopter = new Adopter(sim);
  // bikes still ride without their models (unseen), so a failed model download is not fatal
  const characters = world.characterModels(m);
  const [bikeModels, character] = await Promise.all([
    world.loadBikeModels(m).catch((err: unknown) => {
      console.error(err);
      return undefined;
    }),
    // only the shown figure now (the other loads when switched to); without it the player is the primitive stand-in
    characters.variants.length ? characters.load(storedCharacter()).catch((err: unknown) => {
      console.error(err);
      return null;
    }) : null,
  ]);
  const carModels = await world.loadCarModels(m).catch((err: unknown) => {
    console.error(err);
    return undefined;
  });
  hud.setAttribution(m.attribution);
  farGround.position.y = m.farGroundY;
  farGround.visible = true;
  groundNow = ground;
  const pr = props = new Props(scene, await loadTreeVariants(), tilesDrawn.dir);
  lighting = new Lighting(scene, (x, z, r) => pr.lampsNear(x, z, r), pr.lampGlass, pr.halo, world.facade.userData.nightFactor, world.facade.userData.sky);
  precip = new Precipitation(scene);
  boundaryGlow = new BoundaryGlow(scene, m.boundary, ground);
  // online, the local figure starts where the server most likely spawned it; the first snapshot sets it exactly
  const allowed = devAllowed(conn ? 'online' : 'offline', conn?.welcome ?? null, debug, import.meta.env.DEV);
  const devCam = allowed.cam ? devCamParam : null;
  if (allowed.weather) weatherOverride = weatherPreset(params.get('weather'), Date.now());
  let session: Session;
  // the prediction holds while the ground around the own figure is not loaded (a far correction, a teleport, a tile
  // that failed): the figure stands still, a notice says why
  const me0 = conn ? conn.welcome.slot : OFFLINE_ME;
  const gate = (): boolean => { const p = sim.player(me0).pos; return tiles.groundAt(p.x, p.z); };
  let offlineSession: OfflineSession | null = null;
  // (a ?cam spot without terrain under it: the figure starts at the spawn, as without ?cam)
  const startAt = start && sim.canPlace(start.x, start.z) ? start : undefined;
  if (conn) {
    // online, ?cam / fly / write hooks need a dev-mode server (?cam then teleports once)
    sim.addPlayer(conn.welcome.slot, devCam ? startAt : undefined);
    if (devCam) conn.sendTeleport(devCam.x, devCam.z);
    session = onlineSession = new OnlineSession(sim, conn, { gate, want: (kind, id) => void adopter.want(kind, id) });
  } else {
    sim.addPlayer(OFFLINE_ME, startAt);
    session = offlineSession = new OfflineSession(sim, OFFLINE_ME, gate);
    // offline with ?time=HH:MM: the trains' timetable runs from that time of today (the sun does too)
    const at = parseTimeOverride(timeOverride);
    if (at) {
      const d = new Date();
      sim.setTransitEpoch(Date.now() + (at.h * 3600 + at.m * 60 - (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds())) * 1000);
    }
  }
  // dev only: T in free-fly puts the figure below the camera (online the dev-mode server does it, as for ?cam)
  // the target's tiles load meanwhile (offline the figure goes there once they are in; online the server moves it and
  // the prediction holds until they are)
  const teleport = !allowed.fly ? undefined : conn
    ? (x: number, z: number) => {
      const release = tiles.focus({ x, z });
      conn.sendTeleport(x, z);
      void tiles.settleAt({ x, z }).catch(console.error).finally(() => setTimeout(release, 10_000));
    }
    : (x: number, z: number) => {
      const release = tiles.focus({ x, z });
      offlineSession!.moveTo({ x, z }, tiles.settleAt({ x, z })).catch((err: unknown) => {
        console.error(err);
        hud.flash(failedKeys(err).size > 0 ? 'Die Umgebung dort konnte nicht geladen werden' : 'Dort gibt es keinen Boden');
      }).finally(release);
    };
  game = new Game(session, m, { scene, camera, input, hud, flyAllowed: allowed.fly, devCam, teleport, audio: gameAudio, bikeModels, carModels, characters, character, tiles: tilesDrawn });
  streamer = tiles;
  tileSource = source;
  applyQuality(); // before the first frame with the world's lights: materials compile once, for this level
  if (devCam && allowed.fly && devCam.y - (ground(devCam.x, devCam.z) ?? devCam.y) > 20) {
    // an aerial debug link: open in free-fly at that camera instead of dropping the player onto a roof
    camera.position.set(devCam.x, devCam.y, devCam.z);
    game.fly.setHeading(devCam.yawDeg * DEG, devCam.pitchDeg * DEG);
    game.flying = true;
  }
  if (mapTiles) {
    try {
      maps = { tiles: mapTiles, minimap: new Minimap(document.body, mapTiles), bigMap: new BigMap(document.body, mapTiles), tracker: new StreetTracker(mapTiles) };
      game.map.enabled = true;
    } catch (err) {
      console.error(err);
    }
  }
  if (params.get('map') === 'open') game.map.toggle();
  if (conn) {
    const c = chat = new ChatController(conn, { root: document.body, touch });
    c.onSay = (slot, text) => game!.say(slot, text);
    // keys held when the chat opens would never see their key-up (it goes to the text field)
    c.onOpen = () => input.releaseAll();
    if (allowed.writeHooks) window.__nnChat = { send: (ch, t) => conn.sendChat(ch, t), lines: () => c.log.lines, bubbles: () => game!.bubbleCount };
  }
  window.__nnState = () => {
    const f = game!.focus();
    return {
      mode: game!.mode, bikeType: game!.bikeType(), flying: game!.flying, fallen: game!.figure.busy, x: f.x, y: f.y, z: f.z, yaw: game!.follow.yaw, speed: game!.speed(), steps: game!.steps,
      radio: gameAudio.station, fov: camera.fov,
      engine: game!.engine, mapOpen: game!.map.open, wheelOpen: game!.wheelState.open, wheelHighlighted: game!.wheelState.highlighted,
      correction: session instanceof OnlineSession ? session.correction : 0,
      online: !!conn, players: onlineSession?.stats().players ?? 1,
      reconciles: onlineSession ? { ...onlineSession.reconciles } : null,
    };
  };
  // write hooks (they change state) only where dev tools are allowed; the read-only getters always exist
  if (import.meta.env.DEV && allowed.writeHooks) window.__nnWheelNudge = (dx, dy) => input.mouseMove(dx, dy);
  if (allowed.writeHooks) window.__nnConn = () => connection;
  if (allowed.fly) {
    window.__nnFlyTo = (x, y, z, yawDeg, pitchDeg) => {
      camera.position.set(x, y, z);
      game!.fly.setHeading(yawDeg * DEG, pitchDeg * DEG);
      game!.flying = true;
    };
  }
  window.__nnRemote = () => {
    if (!onlineSession) return [];
    const roster = onlineSession.roster();
    return remoteList(onlineSession.remote(), roster.names, roster.cars, onlineSession.me);
  };
  window.__nnMap = () => ({ loaded: mapTiles?.keys() ?? [], pending: mapTiles?.pending ?? 0, revision: mapTiles?.revision ?? 0, failing: mapTiles?.failing() ?? [] });
  window.__nnTiles = () => ({ loaded: sim.tiled?.keys().length ?? 0, revision: tiles.revision, built: tiles.built, buildMs: [...tiles.buildMs], failing: [...source.failing().keys()] });
  window.__nnDraw = () => ({
    drawn: tilesDrawn.drawn.size, kept: tilesDrawn.kept, ...pr.stats(), ...prefix('car', game!.cars.stats()), ...prefix('bike', game!.bikeStats()),
    glowPieces: boundaryGlow?.stats().pieces ?? 0,
  });
  window.__nnRemoteAudio = () => ({ ...remoteAudio.stats, levels: [...remoteAudio.engineLevels()] });
  window.__nnTrains = (x, z, n = 6) => {
    if (!sim.trains) return [];
    const s = sectionStates(sim.trains.model, sim.transitTick), out = [];
    for (let o = 0; o < s.length; o += SECTION_STRIDE) {
      if (s[o] === 1) out.push({ x: s[o + 1]!, y: s[o + 2]!, z: s[o + 3]!, yaw: s[o + 4]!, speed: s[o + 8]!, left: s[o + 6]!, right: s[o + 7]!, station: s[o + 9]! });
    }
    return out.sort((a, b) => Math.hypot(a.x - x, a.z - z) - Math.hypot(b.x - x, b.z - z)).slice(0, n);
  };
  window.__nnSurfaceY = (x, z) => {
    const g = ground(x, z);
    return g === null ? null : surfaceY(sim.pw, x, z, g + 100);
  };
  stopDownloadMeter();
  hud.hideLoading();
  fadeOutIntroMusic();
  hud.setHint(LOOK_HINT);
  window.__nnReady = true;
}, (err: unknown) => {
  console.error(err);
  stopDownloadMeter();
  fadeOutIntroMusic();
  hud.showError(bootErrorMessage(err));
  window.__nnReady = 'error';
});
