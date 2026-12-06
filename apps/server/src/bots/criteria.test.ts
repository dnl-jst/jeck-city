import { describe, expect, it } from 'vitest';
import { criteria, exitCode, LIMITS, type Measured } from './criteria';

/** A run that meets every criterion: 60 clients at 20 KB/s, the windows at 10 ms. */
const good = (): Measured => ({
  tickP95s: Array(24).fill(10), dropped: 0, ticks: 14_400,
  perClientBytesPerS: Array.from({ length: 60 }, () => Array(200).fill(20 * 1024)),
  rss: { at3: 600, end: 601 }, connected: 60, bots: 60, needLoads: { delta: 0, total: 0 },
});
const row = (rows: ReturnType<typeof criteria>, name: RegExp) => rows.find((r) => name.test(r[0]))!;

describe('criteria', () => {
  it('a run within every limit passes', () => {
    const rows = criteria(good());
    expect(rows.every((r) => r[3])).toBe(true);
    expect(exitCode(rows)).toBe(0);
  });

  it('one client above the bandwidth limit fails the run, although the pooled p95 of all clients stays below it', () => {
    const m = good();
    m.perClientBytesPerS[7] = Array(200).fill((LIMITS.kbPerS + 10) * 1024);
    const rows = criteria(m);
    const pooled = row(rows, /pooled/), worst = row(rows, /worst client/);
    expect(pooled[3]).toBe(true);
    expect(worst[3]).toBe(false);
    expect(worst[1]).toContain('60.0 KB/s');
    expect(exitCode(rows)).toBe(1);
  });

  it('needLoads: a criterion when the server reports it, an explicit n/a row when it does not', () => {
    expect(row(criteria({ ...good(), needLoads: { delta: 2, total: 5 } }), /needLoads/)[3]).toBe(false);
    const na = row(criteria({ ...good(), needLoads: null }), /needLoads/);
    expect(na[1]).toMatch(/^n\/a/);
    expect(na[3]).toBe(true);
  });
});
