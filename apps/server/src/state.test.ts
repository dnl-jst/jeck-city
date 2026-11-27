import { Decoder, Encoder, schema } from '@colyseus/schema';
import { describe, expect, it } from 'vitest';
import { PlayerState } from './state';

describe('room state', () => {
  it('player carId, bikeId and the map position survive the wire at 100 000 and negative values', () => {
    const Root = schema({ p: PlayerState }, 'Root');
    const src = new Root();
    src.p = new PlayerState();
    src.p.carId = 100_000; src.p.bikeId = 100_000; src.p.mapX = 100_000; src.p.mapZ = -100_000;
    const dst = new Root();
    new Decoder(dst).decode(new Encoder(src).encodeAll());
    expect([dst.p.carId, dst.p.bikeId, dst.p.mapX, dst.p.mapZ]).toEqual([100_000, 100_000, 100_000, -100_000]);
    expect(new PlayerState().carId).toBe(-1);
  });
});
