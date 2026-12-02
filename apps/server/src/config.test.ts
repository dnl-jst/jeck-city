import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JOIN_PER_IP_PER_MIN, MANIFEST_FILE, MAX_PLAYERS } from '@nn/shared';
import { DEV_PLAYER_LIMIT, loadConfig, pickWorldDir, PLAYER_LIMIT } from './config';

describe('loadConfig', () => {
  it('MAX_PLAYERS defaults to 60 and can be raised up to 100 by the environment', () => {
    expect(MAX_PLAYERS).toBe(60);
    expect(loadConfig({}).maxPlayers).toBe(60);
    expect(loadConfig({ MAX_PLAYERS: '100' }).maxPlayers).toBe(PLAYER_LIMIT);
    expect(() => loadConfig({ MAX_PLAYERS: '101' })).toThrow();
    expect(() => loadConfig({ MAX_PLAYERS: '0' })).toThrow();
  });

  it('NN_MAX_PLAYERS raises the player cap beyond PLAYER_LIMIT in dev only (load tests with more bots)', () => {
    expect(loadConfig({ NN_MAX_PLAYERS: '120' }).maxPlayers).toBe(120);
    expect(loadConfig({ NN_MAX_PLAYERS: String(DEV_PLAYER_LIMIT) }).maxPlayers).toBe(DEV_PLAYER_LIMIT);
    expect(() => loadConfig({ NN_MAX_PLAYERS: String(DEV_PLAYER_LIMIT + 1) })).toThrow();
    expect(DEV_PLAYER_LIMIT).toBeLessThanOrEqual(256); // slots travel as u8
    // wins over MAX_PLAYERS in dev; ignored in production, where MAX_PLAYERS and its cap of 100 stay
    expect(loadConfig({ MAX_PLAYERS: '80', NN_MAX_PLAYERS: '150' }).maxPlayers).toBe(150);
    expect(loadConfig({ NODE_ENV: 'production', NN_MAX_PLAYERS: '150' }).maxPlayers).toBe(MAX_PLAYERS);
    expect(loadConfig({ NODE_ENV: 'production', MAX_PLAYERS: '80', NN_MAX_PLAYERS: '150' }).maxPlayers).toBe(80);
    expect(() => loadConfig({ NODE_ENV: 'production', MAX_PLAYERS: '120' })).toThrow();
  });

  it('PUBLIC_URL becomes a scheme-less public address (the client adds wss:// itself)', () => {
    expect(loadConfig({}).publicUrl).toBeNull();
    expect(loadConfig({ PUBLIC_URL: 'https://nippes.example.org/' }).publicUrl).toBe('nippes.example.org');
    expect(loadConfig({ PUBLIC_URL: 'nippes.example.org:8443/game' }).publicUrl).toBe('nippes.example.org:8443/game');
    expect(loadConfig({ PUBLIC_URL: 'https://' }).publicUrl).toBeNull();
  });

  it('NN_JOIN_PER_MIN raises the join limit in dev only', () => {
    expect(loadConfig({}).joinPerMin).toBe(JOIN_PER_IP_PER_MIN);
    expect(loadConfig({ NN_JOIN_PER_MIN: '200' }).joinPerMin).toBe(200);
    expect(loadConfig({ NODE_ENV: 'production', NN_JOIN_PER_MIN: '200' }).joinPerMin).toBe(JOIN_PER_IP_PER_MIN);
    expect(() => loadConfig({ NN_JOIN_PER_MIN: 'x' })).toThrow();
  });

  it('NN_ACTIVE: players by default, all as the way back, junk throws', () => {
    expect(loadConfig({}).active).toBe('players');
    expect(loadConfig({ NN_ACTIVE: 'players', NODE_ENV: 'production' }).active).toBe('players');
    expect(loadConfig({ NN_ACTIVE: 'all', NODE_ENV: 'production' }).active).toBe('all');
    expect(() => loadConfig({ NN_ACTIVE: 'some' })).toThrow(/NN_ACTIVE.*players.*all/);
  });

  it('NN_WEATHER: live by default, off anywhere, presets in dev only, junk throws', () => {
    expect(loadConfig({}).weather).toBe('live');
    expect(loadConfig({ NN_WEATHER: 'off' }).weather).toBe('off');
    expect(loadConfig({ NN_WEATHER: 'off', NODE_ENV: 'production' }).weather).toBe('off');
    expect(loadConfig({ NN_WEATHER: 'rain' }).weather).toMatchObject({ fixed: { kind: 'rain', known: true } });
    expect(loadConfig({ NN_WEATHER: 'rain', NODE_ENV: 'production' }).weather).toBe('live');
    expect(() => loadConfig({ NN_WEATHER: 'banana' })).toThrow(/live.*off.*heavyrain/);
  });

  it('WORLD_URL gets exactly one trailing slash; empty is null; a value without scheme throws', () => {
    expect(loadConfig({ WORLD_URL: 'https://b.example' }).worldUrl).toBe('https://b.example/');
    expect(loadConfig({ WORLD_URL: 'https://b.example//' }).worldUrl).toBe('https://b.example/');
    expect(loadConfig({ WORLD_URL: 'http://b.example/world/' }).worldUrl).toBe('http://b.example/world/');
    expect(loadConfig({}).worldUrl).toBeNull();
    expect(loadConfig({ WORLD_URL: '' }).worldUrl).toBeNull();
    expect(() => loadConfig({ WORLD_URL: 'b.example' })).toThrow(/WORLD_URL/);
  });

  it('RESTART_NOTICE_S: 60 in production, 0 in dev, 0..600 accepted', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).restartNoticeS).toBe(60);
    expect(loadConfig({}).restartNoticeS).toBe(0);
    expect(loadConfig({ NODE_ENV: 'production', RESTART_NOTICE_S: '0' }).restartNoticeS).toBe(0);
    expect(loadConfig({ RESTART_NOTICE_S: '600' }).restartNoticeS).toBe(600);
    expect(() => loadConfig({ NODE_ENV: 'production', RESTART_NOTICE_S: '601' })).toThrow();
    expect(() => loadConfig({ RESTART_NOTICE_S: '-1' })).toThrow();
  });
});

describe('pickWorldDir', () => {
  it('takes the built client\'s world only when its manifest is a tile world (version 3), else the pipeline output', () => {
    const root = mkdtempSync(join(tmpdir(), 'nn-worlddir-'));
    const dist = join(root, 'dist'), pub = join(root, 'public');
    mkdirSync(dist);
    expect(pickWorldDir(dist, pub)).toBe(pub); // no manifest
    writeFileSync(join(dist, MANIFEST_FILE), JSON.stringify({ version: 2, chunks: [] }));
    expect(pickWorldDir(dist, pub)).toBe(pub); // built before the tiles
    writeFileSync(join(dist, MANIFEST_FILE), '{ not json');
    expect(pickWorldDir(dist, pub)).toBe(pub);
    writeFileSync(join(dist, MANIFEST_FILE), JSON.stringify({ version: 3, chunks: [] }));
    expect(pickWorldDir(dist, pub)).toBe(dist);
    rmSync(root, { recursive: true });
  });
});
