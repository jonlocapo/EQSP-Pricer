/**
 * The daily market-data snapshot: end-of-day price history and rate fixings
 * that a scheduled job fetches server-side and publishes next to the app.
 *
 * WHY THE SNAPSHOT EXISTS: Yahoo, SNB, BoJ, FRED and the ECB send no CORS
 * header. A browser can reach them only through free public relays, and those
 * relays rate-limit, paywall and go down without notice. A server has no CORS
 * restriction. So `scripts/snapshot.ts` fetches the data once a day on GitHub
 * Actions and writes it into the site as static JSON. The app then reads its
 * own origin, which fails only when the site itself is down.
 *
 * WHAT THE SNAPSHOT HOLDS
 *  - `manifest.json`: the build time, one entry per chart file, and every
 *    overnight fixing and zero curve the live code can fetch.
 *  - `chart/<file>.json`: two years of daily bars per symbol, in Yahoo's own
 *    chart-endpoint shape, so every existing parser reads it unchanged.
 *
 * ORDER OF USE. A fresh snapshot entry wins over the live route. A stale entry
 * (the job stopped running) loses to the live route but still beats an error.
 * See `fetchYahooChart` in ./spotFetch and `fetchRefRate` in ./marketFetch.
 *
 * The snapshot is OFF until `enableSnapshot` runs. Only the app entry point
 * calls it. Tests and the snapshot job itself never read a snapshot, so a
 * mocked `fetch` sees exactly the requests it saw before this module existed.
 */
import type { RateCurveResult, RefRateResult } from './marketFetch';

/** An entry older than this is stale. Five calendar days covers a weekend
 * plus a one-day market holiday between two weekday job runs. */
export const SNAPSHOT_MAX_AGE_DAYS = 5;
const DAY_MS = 86_400_000;
const MANIFEST_TIMEOUT_MS = 4000;
const CHART_TIMEOUT_MS = 6000;

export interface SnapshotChartEntry {
  /** Date of the last daily bar in the file, YYYY-MM-DD. */
  asOf: string;
  /** Set when the job could not refresh this symbol and copied the previous
   * day's file forward. The `asOf` then shows how old the data is. */
  carried?: boolean;
}

export interface SnapshotRateEntry<T> {
  value: T;
  /** When the job fetched the value, ISO timestamp. A fixing's own `asOf`
   * lags its publication by a day or more, so freshness reads this field. */
  fetchedAt: string;
  carried?: boolean;
}

export interface SnapshotManifest {
  version: 1;
  builtAt: string;
  charts: Record<string, SnapshotChartEntry>;
  refRates: Record<string, SnapshotRateEntry<RefRateResult>>;
  curves: Record<string, SnapshotRateEntry<RateCurveResult>>;
}

/**
 * The file name of a symbol's chart, without the directory.
 *
 * Symbols carry characters a static host treats specially: `^GSPC`,
 * `EURUSD=X`, `BRK-B`. Percent-encoding would put a `%` in the file name, and a
 * static host then needs the URL double-encoded. So every character outside
 * [A-Za-z0-9.-] becomes `_` plus its two hex digits. The mapping is
 * one-to-one because `_` itself is also encoded.
 */
export function snapshotFileName(symbol: string): string {
  return (
    symbol.replace(/[^A-Za-z0-9.-]/g, (c) => `_${c.charCodeAt(0).toString(16).padStart(2, '0')}`) + '.json'
  );
}

let baseUrl: string | null = null;
let manifestPromise: Promise<SnapshotManifest | null> | null = null;
const chartCache = new Map<string, Promise<unknown | null>>();

/** Turns the snapshot on. `base` is the URL of the snapshot directory, with a
 * trailing slash, for example `/EQSP-Pricer/snapshot/`. */
export function enableSnapshot(base: string): void {
  baseUrl = base.endsWith('/') ? base : `${base}/`;
  manifestPromise = null;
  chartCache.clear();
}

/** Turns the snapshot off and forgets everything it loaded. Tests only. */
export function __disableSnapshot(): void {
  baseUrl = null;
  manifestPromise = null;
  chartCache.clear();
}

async function getJson(url: string, ms: number): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    // A development server answers an unknown path with index.html and HTTP
    // 200. The JSON parse then fails, and the catch below reads that as "no
    // snapshot", which is correct.
    return JSON.parse(await res.text());
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function loadManifest(): Promise<SnapshotManifest | null> {
  if (!baseUrl) return Promise.resolve(null);
  if (!manifestPromise) {
    manifestPromise = getJson(`${baseUrl}manifest.json`, MANIFEST_TIMEOUT_MS).then((m) => {
      const manifest = m as SnapshotManifest | null;
      return manifest && manifest.version === 1 && manifest.charts ? manifest : null;
    });
  }
  return manifestPromise;
}

/** True when `isoDate` is no more than SNAPSHOT_MAX_AGE_DAYS before `now`. */
export function isFresh(isoDate: string, now = Date.now()): boolean {
  const t = Date.parse(isoDate);
  return Number.isFinite(t) && now - t <= SNAPSHOT_MAX_AGE_DAYS * DAY_MS;
}

interface ChartPayload {
  chart?: {
    result?: {
      timestamp?: number[];
      indicators?: { quote?: Record<string, unknown[]>[]; adjclose?: { adjclose?: unknown[] }[] };
      [k: string]: unknown;
    }[];
  };
}

/**
 * Cuts a two-year chart payload down to the window a live request for
 * `range` would have returned, so a consumer sees the same history either way.
 *
 * The window matters. The realized correlation reads a ONE-year window, and a
 * two-year window would give a different correlation. Supported ranges: `1d`
 * and `5d` keep the last one or five bars, `Ny` keeps the bars on or after the
 * same calendar date N years before the last bar. That is what Yahoo's own
 * `range=Ny` returns. Any other range keeps the whole payload.
 *
 * The function does not mutate its input. The `meta` block, which carries the
 * last price and the listing currency, passes through unchanged.
 */
export function trimChartPayload(json: unknown, range: string): unknown {
  const result = (json as ChartPayload)?.chart?.result?.[0];
  const ts = result?.timestamp;
  if (!result || !Array.isArray(ts) || ts.length === 0) return json;

  let start = 0;
  const days = /^(\d+)d$/.exec(range);
  const years = /^(\d+)y$/.exec(range);
  if (days) {
    start = Math.max(0, ts.length - Number(days[1]));
  } else if (years) {
    const cutoff = new Date(ts[ts.length - 1] * 1000);
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - Number(years[1]));
    const cutoffSec = cutoff.getTime() / 1000;
    while (start < ts.length && ts[start] < cutoffSec) start++;
  }
  if (start === 0) return json;

  const slice = <T>(a: T[] | undefined) => (Array.isArray(a) ? a.slice(start) : a);
  const quote = result.indicators?.quote?.map((q) =>
    Object.fromEntries(Object.entries(q).map(([k, v]) => [k, slice(v)])),
  );
  const adjclose = result.indicators?.adjclose?.map((a) => ({ ...a, adjclose: slice(a.adjclose) }));
  return {
    chart: {
      ...(json as ChartPayload).chart,
      result: [{ ...result, timestamp: slice(ts), indicators: { ...result.indicators, quote, adjclose } }],
    },
  };
}

export interface SnapshotChart {
  /** The chart payload as JSON text, already trimmed to the requested range. */
  text: string;
  /** Date of the last bar, YYYY-MM-DD. */
  asOf: string;
  fresh: boolean;
}

/** The snapshot's chart for `symbol`, trimmed to `range`, or undefined when
 * the snapshot is off, unreachable, or does not cover the symbol. */
export async function snapshotChart(symbol: string, range: string): Promise<SnapshotChart | undefined> {
  const manifest = await loadManifest();
  const entry = manifest?.charts[symbol];
  if (!manifest || !entry || !baseUrl) return undefined;
  let payload = chartCache.get(symbol);
  if (!payload) {
    payload = getJson(`${baseUrl}chart/${snapshotFileName(symbol)}`, CHART_TIMEOUT_MS);
    chartCache.set(symbol, payload);
  }
  const json = await payload;
  if (!json) {
    chartCache.delete(symbol); // A transient failure must not stick for the session.
    return undefined;
  }
  return { text: JSON.stringify(trimChartPayload(json, range)), asOf: entry.asOf, fresh: isFresh(entry.asOf) };
}

/** The snapshot's overnight fixing for `currency`, or undefined. */
export async function snapshotRefRate(
  currency: string,
): Promise<{ value: RefRateResult; fresh: boolean } | undefined> {
  const e = (await loadManifest())?.refRates?.[currency];
  return e ? { value: e.value, fresh: isFresh(e.fetchedAt) } : undefined;
}

/** The snapshot's zero curve for `currency`, or undefined. */
export async function snapshotRateCurve(
  currency: string,
): Promise<{ value: RateCurveResult; fresh: boolean } | undefined> {
  const e = (await loadManifest())?.curves?.[currency];
  return e ? { value: e.value, fresh: isFresh(e.fetchedAt) } : undefined;
}

/** A source label for data the snapshot served, for example
 * "yahoo 1Y hist (snapshot 2026-12-15)". A stale entry says so. */
export function snapshotLabel(base: string, asOf: string, fresh: boolean): string {
  return `${base} (${fresh ? 'snapshot' : 'STALE snapshot'} ${asOf.slice(0, 10)})`;
}
