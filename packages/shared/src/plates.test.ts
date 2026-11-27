import { expect, test } from 'vitest';
import { PLATE_DISTRICTS, plateText } from './plates';

test('plate text: a district, a space, then a number that starts with 0 (so it can never be a real plate)', () => {
  for (let i = 0; i < 3000; i++) {
    const m = /^([A-Z]{1,3}) (0\d{4})$/.exec(plateText(i));
    expect(m, plateText(i)).not.toBeNull();
    expect(PLATE_DISTRICTS).toContain(m![1]);
  }
});

test('plate text: the same car always has the same plate, different cars different ones', () => {
  expect(plateText(17)).toBe(plateText(17));
  const all = new Set(Array.from({ length: 3000 }, (_, i) => plateText(i)));
  expect(all.size).toBe(3000);
});

test('plate text: most cars are from Köln, some from the districts around', () => {
  const k = Array.from({ length: 3000 }, (_, i) => plateText(i)).filter((t) => t.startsWith('K ')).length;
  expect(k).toBeGreaterThan(2100);
  expect(k).toBeLessThan(2700);
});

test('plate text: defined for any 32 bit id, still a district and four digits behind the 0', () => {
  for (const i of [10_000, 10_001, 65_535, 65_536, 70_000, 2_147_483_647, 4_294_967_295]) {
    expect(plateText(i), String(i)).toMatch(/^[A-Z]{1,3} 0\d{4}$/);
    expect(plateText(i)).toBe(plateText(i));
  }
  // above 10 000 the digits repeat (documented), the district may differ
  expect(plateText(70_000).slice(-5)).toBe(plateText(0).slice(-5));
});
