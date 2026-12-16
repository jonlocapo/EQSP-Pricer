import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __disableSnapshot,
  enableSnapshot,
  isFresh,
  snapshotFileName,
  trimChartPayload,
  type SnapshotManifest,
} from '../src/services/snapshot';
import { __resetPreferredRoutes, fetchSpot, fetchYahooChart } from '../src/services/spotFetch';
import { fetchRefRate } from '../src/services/marketFetch';
import { fetchDailyChart } from '../src/services/ohlcFetch';
import { searchLocalUniverse, OFFLINE_SYMBOL_COUNT } from '../src/services/localUniverse';
import { closesWithDatesFromYahooChart } from '../src/services/marketFetch';

/**
 * The daily snapshot is same-origin static JSON that a scheduled job writes
 * (scripts/snapshot.ts). These tests pin the order of sources: a fresh
 * snapshot entry wins, the live route wins over a stale entry, and a stale
 * entry still beats an error. They also pin that the snapshot is OFF unless
 * the app turns it on, so no other test sees an extra request.
 */

const DAY = 86_400;
const realFetch = globalThis.fetch;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * DAY * 1000).toISOString().slice(0, 10);

/** A Yahoo-shaped chart payload with one bar per calendar day. */
function chart(nBars: number, lastEpoch = Math.floor(Date.now() / 1000), price = 100) {
  const timestamp = Array.from({ length: nBars }, (_, i) => lastEpoch - (nBars - 1 - i) * DAY);
  const close = timestamp.map((_, i) => price + i);
  return {
    chart: {
      result: [
        {
          meta: { symbol: 'X', currency: 'USD', regularMarketPrice: close[close.length - 1], regularMarketTime: lastEpoch },
          timestamp,
          indicators: {
            quote: [{ open: close, high: close.map((c) => c + 1), low: close.map((c) => c - 1), close }],
            adjclose: [{ adjclose: close.map((c) => c * 1.01) }],
          },
        },
      ],
      error: null,
    },
  };
}

/** Routes fetch by URL. `routes` maps a URL substring to a body, or to an
 * Error to fail that route. Every requested URL is recorded. */
function mockFetch(routes: [string, unknown][]) {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string) => {
    seen.push(url);
    const hit = routes.find(([k]) => url.includes(k));
    if (!hit) throw new Error(`no route for ${url}`);
    if (hit[1] instanceof Error) throw hit[1];
    const text = typeof hit[1] === 'string' ? hit[1] : JSON.stringify(hit[1]);
    return { ok: true, status: 200, text: async () => text } as Response;
  }) as unknown as typeof fetch;
  return seen;
}

function manifest(partial: Partial<SnapshotManifest>): SnapshotManifest {
  return { version: 1, builtAt: new Date().toISOString(), charts: {}, refRates: {}, curves: {}, ...partial };
}

beforeEach(() => {
  __resetPreferredRoutes();
  __disableSnapshot();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  __disableSnapshot();
  vi.restoreAllMocks();
});

describe('snapshotFileName', () => {
  it('encodes the characters a static host treats specially, one-to-one', () => {
    expect(snapshotFileName('AAPL')).toBe('AAPL.json');
    expect(snapshotFileName('ROP.SW')).toBe('ROP.SW.json');
    expect(snapshotFileName('BRK-B')).toBe('BRK-B.json');
    expect(snapshotFileName('^GSPC')).toBe('_5eGSPC.json');
    expect(snapshotFileName('EURUSD=X')).toBe('EURUSD_3dX.json');
    // `_` is encoded too, so a literal "_5e" cannot collide with "^".
    expect(snapshotFileName('_5eGSPC')).not.toBe(snapshotFileName('^GSPC'));
  });
});

describe('trimChartPayload', () => {
  it('cuts a two-year payload to the window a live one-year request returns', () => {
    const full = chart(731);
    const trimmed = trimChartPayload(full, '1y') as ReturnType<typeof chart>;
    const r = trimmed.chart.result[0];
    const last = r.timestamp[r.timestamp.length - 1];
    const cutoff = new Date(last * 1000);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
    expect(r.timestamp[0]).toBeGreaterThanOrEqual(cutoff.getTime() / 1000);
    expect(r.timestamp[0] - DAY).toBeLessThan(cutoff.getTime() / 1000);
    // Every parallel array keeps its alignment with the timestamps.
    const n = r.timestamp.length;
    for (const k of ['open', 'high', 'low', 'close'] as const) expect(r.indicators.quote[0][k]).toHaveLength(n);
    expect(r.indicators.adjclose[0].adjclose).toHaveLength(n);
    expect(r.indicators.quote[0].close[n - 1]).toBe(full.chart.result[0].indicators.quote[0].close[730]);
    // The input is not mutated.
    expect(full.chart.result[0].timestamp).toHaveLength(731);
  });

  it('keeps the last N bars for a day range, and everything for 2y', () => {
    const full = chart(731);
    expect((trimChartPayload(full, '5d') as ReturnType<typeof chart>).chart.result[0].timestamp).toHaveLength(5);
    expect((trimChartPayload(full, '1d') as ReturnType<typeof chart>).chart.result[0].timestamp).toHaveLength(1);
    expect(trimChartPayload(full, '2y')).toBe(full);
  });
});

describe('isFresh', () => {
  it('treats five calendar days as fresh and six as stale', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    expect(isFresh('2026-12-12', now)).toBe(true);
    expect(isFresh('2026-12-10', now)).toBe(false);
    expect(isFresh('not a date', now)).toBe(false);
  });
});

describe('fetchYahooChart source order', () => {
  it('requests nothing extra while the snapshot is off', async () => {
    const seen = mockFetch([['finance.yahoo.com', chart(10)]]);
    await fetchYahooChart('AAPL', '1y');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('query1.finance.yahoo.com');
  });

  it('serves a fresh snapshot entry without touching Yahoo', async () => {
    enableSnapshot('/base/snapshot/');
    const seen = mockFetch([
      ['/base/snapshot/manifest.json', manifest({ charts: { AAPL: { asOf: today() } } })],
      ['/base/snapshot/chart/AAPL.json', chart(731)],
    ]);
    const r = await fetchYahooChart('AAPL', '1y');
    expect(seen.some((u) => u.includes('yahoo'))).toBe(false);
    expect(r.snapshotAsOf).toBe(today());
    expect(closesWithDatesFromYahooChart(JSON.parse(r.text)).length).toBeLessThan(731);

    const spot = await fetchSpot('AAPL');
    expect(spot.spot).toBe(830);
    expect(spot.source).toBe(`yahoo (snapshot ${today()})`);
  });

  it('prefers the live route over a stale entry', async () => {
    enableSnapshot('/s/');
    const seen = mockFetch([
      ['/s/manifest.json', manifest({ charts: { AAPL: { asOf: daysAgo(30), carried: true } } })],
      ['/s/chart/AAPL.json', chart(731, Math.floor(Date.now() / 1000) - 30 * DAY)],
      ['finance.yahoo.com', chart(500)],
    ]);
    const r = await fetchYahooChart('AAPL', '2y', { events: 'div' });
    expect(r.snapshotAsOf).toBeUndefined();
    expect(seen.some((u) => u.includes('query1.finance.yahoo.com'))).toBe(true);
  });

  it('falls back to a stale entry, labelled stale, when every live route fails', async () => {
    enableSnapshot('/s/');
    mockFetch([
      ['/s/manifest.json', manifest({ charts: { AAPL: { asOf: daysAgo(30) } } })],
      ['/s/chart/AAPL.json', chart(731)],
      ['', new Error('relay down')],
    ]);
    const { bars, fetched } = await fetchDailyChart('AAPL');
    expect(bars.length).toBe(731);
    expect(fetched.snapshotFresh).toBe(false);
    const spot = await fetchSpot('AAPL');
    expect(spot.source).toContain('STALE snapshot');
  });

  it('goes live for a symbol the snapshot does not cover', async () => {
    enableSnapshot('/s/');
    const seen = mockFetch([
      ['/s/manifest.json', manifest({ charts: {} })],
      ['finance.yahoo.com', chart(10)],
    ]);
    const r = await fetchYahooChart('ZZZZ', '1y');
    expect(r.snapshotAsOf).toBeUndefined();
    expect(seen.filter((u) => u.includes('/s/chart/'))).toHaveLength(0);
  });

  it('goes live when the snapshot itself is unreachable', async () => {
    enableSnapshot('/s/');
    mockFetch([
      ['/s/manifest.json', '<!doctype html><html></html>'], // a dev server's SPA fallback
      ['finance.yahoo.com', chart(10)],
    ]);
    const r = await fetchYahooChart('AAPL', '1y');
    expect(r.snapshotAsOf).toBeUndefined();
  });
});

describe('fetchRefRate source order', () => {
  const sofr = { rate: 0.0432, asOf: '2026-12-14', source: 'NY Fed SOFR' };

  it('serves a fresh snapshot fixing without a network request to the source', async () => {
    enableSnapshot('/s/');
    const seen = mockFetch([
      ['/s/manifest.json', manifest({ refRates: { USD: { value: sofr, fetchedAt: new Date().toISOString() } } })],
    ]);
    const r = await fetchRefRate('USD');
    expect(r.rate).toBe(0.0432);
    expect(r.source).toBe('NY Fed SOFR (snapshot 2026-12-14)');
    expect(seen.some((u) => u.includes('newyorkfed'))).toBe(false);
  });

  it('uses a stale fixing only when the live source fails', async () => {
    enableSnapshot('/s/');
    const stale = manifest({ refRates: { USD: { value: sofr, fetchedAt: '2026-01-01T00:00:00Z' } } });
    mockFetch([
      ['/s/manifest.json', stale],
      ['newyorkfed', '{"refRates":[{"effectiveDate":"2026-12-15","percentRate":4.3}]}'],
    ]);
    expect((await fetchRefRate('USD')).rate).toBeCloseTo(0.043, 12);

    __disableSnapshot();
    __resetPreferredRoutes();
    enableSnapshot('/s/');
    mockFetch([
      ['/s/manifest.json', stale],
      ['', new Error('down')],
    ]);
    const r = await fetchRefRate('USD');
    expect(r.rate).toBe(0.0432);
    expect(r.source).toContain('STALE snapshot');
  });
});

describe('offline search covers the snapshot universe', () => {
  it('finds names that only the snapshot universe lists', () => {
    expect(OFFLINE_SYMBOL_COUNT).toBeGreaterThan(1500);
    expect(searchLocalUniverse('novo nordisk').map((m) => m.symbol)).toContain('NOVO-B.CO');
    expect(searchLocalUniverse('7203').map((m) => m.symbol)).toContain('7203.T');
  });

  it('keeps the two built-in symbols that Yahoo renamed on their live lines', () => {
    expect(searchLocalUniverse('roche')[0].symbol).toBe('ROP.SW');
    expect(searchLocalUniverse('deutsche post')[0].symbol).toBe('DHL.DE');
  });
});
