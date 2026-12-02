/** Spec 13.5 as amended 2026-11-16: the tick p95 must fit the 60 Hz budget (1000/60 ms); bandwidth per client < 50 KB/s. */
export const LIMITS = { tickP95Ms: 1000 / 60, droppedPct: 1, kbPerS: 50, rssGrowthPct: 10 };

/** One criterion: name, measured, limit, ok. */
export type Row = [string, string, string, boolean];

/**
 * What a load test measured. tickP95s: /healthz tickP95Ms of each 10 s window; perClientBytesPerS: per client, bytes
 * received in each counted second; rss: MB at minute 3 (null for a shorter run) and at the end; needLoads: the counter's
 * growth over the measurement (after the bots settled, so loads during the joins are not in it) and its total, null when
 * the server does not report it.
 */
export type Measured = {
  tickP95s: number[]; dropped: number; ticks: number; perClientBytesPerS: number[][];
  rss: { at3: number | null; end: number }; connected: number; bots: number;
  needLoads: { delta: number; total: number } | null;
};

export const p95 = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.95) - 1)]!;
};
const fmt = (v: number, d = 2) => v.toFixed(d);

/** The criteria table of a load test (spec 13.5, plus the worst client's own bandwidth and needLoads). */
export function criteria(m: Measured): Row[] {
  const tickP95 = p95(m.tickP95s);
  const droppedPct = (100 * m.dropped) / Math.max(1, m.ticks + m.dropped);
  const pooled = p95(m.perClientBytesPerS.flat()) / 1024;
  const perClient = m.perClientBytesPerS.map((secs) => p95(secs) / 1024);
  const worst = Math.max(0, ...perClient), worstIx = perClient.indexOf(worst);
  const growth = m.rss.at3 === null ? null : (100 * (m.rss.end - m.rss.at3)) / m.rss.at3;
  const rows: Row[] = [
    ['tick p95 (p95 of 10 s windows)', `${fmt(tickP95)} ms (max ${fmt(Math.max(...m.tickP95s))})`, `< ${fmt(LIMITS.tickP95Ms, 1)} ms`, tickP95 < LIMITS.tickP95Ms],
    ['dropped ticks', `${m.dropped} of ${m.ticks + m.dropped} (${fmt(droppedPct, 3)} %)`, `< ${LIMITS.droppedPct} %`, droppedPct < LIMITS.droppedPct],
    ['bandwidth p95 of all clients\' seconds (pooled)', `${fmt(pooled, 1)} KB/s`, `< ${LIMITS.kbPerS} KB/s`, pooled < LIMITS.kbPerS],
    ['bandwidth p95 of the worst client', `${fmt(worst, 1)} KB/s (bot ${worstIx + 1})`, `< ${LIMITS.kbPerS} KB/s`, worst < LIMITS.kbPerS],
    ['RSS minute 3 → end', growth === null ? `n/a (run ≥ 4 min), end ${m.rss.end} MB` : `${m.rss.at3} → ${m.rss.end} MB (${fmt(growth, 1)} %)`, `< ${LIMITS.rssGrowthPct} %`, growth === null || growth < LIMITS.rssGrowthPct],
    ['bots still connected', `${m.connected} of ${m.bots}`, 'all', m.connected === m.bots],
    // (a server that loads by players: no tick may have had to load a player's need ring itself)
    m.needLoads === null
      ? ['need rings loaded inside a tick (needLoads)', 'n/a (the server does not report needLoads)', '0', true]
      : ['need rings loaded inside a tick (needLoads)', `${m.needLoads.delta} after the bots settled (total ${m.needLoads.total})`, '0', m.needLoads.delta === 0],
  ];
  return rows;
}

/** 0 when every criterion is met, else 1. */
export function exitCode(rows: readonly Row[]): number {
  return rows.every((r) => r[3]) ? 0 : 1;
}
