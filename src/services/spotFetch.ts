import { normalizeQuoteCurrency, toStooqSymbol } from './symbols';
import { buildYahooChartUrl } from './yahooChart';
import { snapshotChart, snapshotLabel } from './snapshot';

interface SpotFetchResult {
  spot: number;
  asOf: string;
  source: string;
  currency?: string;
}

/**
 * Fetch text with a hard timeout. Shared by every source that does not need
 * a CORS proxy, such as marketdata.app, which already sends
 * `access-control-allow-origin: *`.
 */
export async function fetchWithTimeout(url: string, ms: number, external?: AbortSignal): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  // A caller can cancel this attempt early, which is how a hedged race stops
  // the losers as soon as one relay answers.
  const onExternalAbort = () => controller.abort();
  external?.addEventListener('abort', onExternalAbort);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } catch (e) {
    if (controller.signal.aborted) throw new Error(`request timed out (${ms / 1000}s)`);
    throw e;
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Public CORS relays, hedged behind a direct request. None needs a key. Listed
 * most-reliable-first and deliberately more than two deep: these services
 * rate-limit and disappear without notice, and a single dead relay used to take
 * the whole fetch down with it.
 *
 * corsproxy.io was removed after it began answering 403 with "Server-side
 * requests are not allowed on your plan". That is a paywall, not a rate limit,
 * so retrying it can never succeed and it only wasted a hedge slot.
 *
 * proxy.cors.sh (CORS.sh) is the current lead relay: it passes the target
 * through RAW (no envelope) and sends `access-control-allow-origin: *`, and it
 * was verified live against the Yahoo chart and ECB endpoints. It is another
 * free service and will eventually rate-limit like the rest; the hedge is
 * exactly for that day.
 *
 * allorigins is listed second and reached through its `/get` endpoint, which
 * wraps the target in a `{ "contents": "..." }` JSON envelope that the
 * transport unwraps (see `unwrapRelayBody`). Its `/raw` endpoint, which used
 * to be used here, answers intermittently with a 12-second 500 and was
 * dropped.
 *
 * MEASURED STATE, and the reason this list should not be trusted: against a
 * target that answered a direct request in 318 ms, allorigins returned 500
 * after 12 seconds, codetabs timed out at 20 seconds, and thingproxy failed.
 * All three do work intermittently. So the relay tier is a best effort, and any
 * source that sends its own `access-control-allow-origin` should be preferred
 * over anything reached through here. A small self-hosted relay would remove
 * this whole class of failure.
 */
const PROXIES = [
  (url: string) => `https://proxy.cors.sh/${url}`,
  (url: string) => `https://api.allorigins.win/get?url=${encodeURIComponent(url)}`,
  (url: string) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
  (url: string) => `https://thingproxy.freeboard.io/fetch/${url}`,
];

/**
 * The route that last worked for a given origin, remembered for the session.
 *
 * Index 0 is the direct request; 1 and up index PROXIES. Without this every
 * fetch restarts at the top of the list and re-pays the failure of any dead
 * route ahead of the live one. Keyed per ORIGIN, because a relay that serves
 * Yahoo happily may still refuse the ECB.
 */
const preferredRoute = new Map<string, number>();

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/** Milliseconds to wait for the current route before ALSO starting the next
 * one. Short enough that a slow relay does not decide the user's latency,
 * long enough that a healthy one answers alone and the others are never
 * started. */
const DEFAULT_HEDGE_MS = 700;

/**
 * Fetch text, falling back through public CORS relays when the origin does not
 * send CORS headers (Yahoo, Stooq, ECB, CBOE). Returns the body and whether a
 * relay was used. `isValid` guards against 200-with-garbage responses, such as
 * bot challenges or relay error pages, so they count as failures.
 *
 * Routes are HEDGED, not tried strictly in turn. The previous version awaited
 * each route to completion before starting the next, so one slow or dead relay
 * cost its whole timeout before anything else was attempted, and the worst case
 * was the SUM of five timeouts. Interactive callers, above all ticker search,
 * paid that on every keystroke.
 *
 * Now the preferred route starts immediately, the next one starts after
 * `hedgeMs` if no answer has arrived, and so on. The first valid response wins
 * and cancels the rest, so latency becomes the FASTEST responder rather than
 * the sum of the failures ahead of it. The winner is remembered for that
 * origin, so later fetches usually succeed on the first route with no hedging
 * at all.
 */
export async function fetchTextWithCorsFallback(
  url: string,
  ms = 5000,
  isValid: (text: string) => boolean = () => true,
  hedgeMs = DEFAULT_HEDGE_MS,
): Promise<{ text: string; proxied: boolean }> {
  const targets: (((u: string) => string) | null)[] = relayRoutesEnabled ? [null, ...PROXIES] : [null];
  const origin = originOf(url);
  const preferred = preferredRoute.get(origin) ?? 0;
  // Preferred route first, then the rest in their declared order.
  const order = [preferred, ...targets.map((_, i) => i).filter((i) => i !== preferred)];

  const callStart = performance.now();

  return new Promise<{ text: string; proxied: boolean }>((resolve, reject) => {
    const controllers: AbortController[] = [];
    let settled = false;
    let started = 0;
    let failed = 0;
    let lastErr: unknown;
    let hedgeTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      for (const c of controllers) c.abort();
    };

    const scheduleHedge = () => {
      if (hedgeTimer) clearTimeout(hedgeTimer);
      if (started >= order.length) return;
      hedgeTimer = setTimeout(startNext, hedgeMs);
    };

    function startNext(): void {
      if (settled || started >= order.length) return;
      const idx = order[started++];
      const wrap = targets[idx];
      const controller = new AbortController();
      controllers.push(controller);
      scheduleHedge();
      fetchWithTimeout(wrap ? wrap(url) : url, ms, controller.signal)
        .then((text) => {
          if (settled) return;
          const body = unwrapRelayBody(wrap, url, text);
          if (!isValid(body)) throw new Error('unexpected response body');
          settled = true;
          preferredRoute.set(origin, idx);
          finish();
          recordRouteAttempt({
            origin,
            winner: routeLabel(wrap, url),
            ms: performance.now() - callStart,
            routesStarted: started,
          });
          resolve({ text: body, proxied: idx !== 0 });
        })
        .catch((e) => {
          if (settled) return;
          lastErr = e;
          failed++;
          // A failure frees the slot immediately; do not wait out the hedge.
          if (started < order.length) startNext();
          else if (failed === order.length) {
            settled = true;
            finish();
            const err = lastErr instanceof Error ? lastErr : new Error('fetch failed');
            recordRouteAttempt({
              origin,
              winner: null,
              ms: performance.now() - callStart,
              routesStarted: started,
              error: err.message,
            });
            reject(err);
          }
        });
    }

    startNext();
  });
}

/**
 * Whether the public CORS relays join the race. Always true in a browser.
 *
 * The snapshot job (scripts/snapshot.ts) runs the same fetch code on a server,
 * where CORS does not apply and the direct route is the only honest one. A
 * relay there adds a third party between the job and the source for no gain,
 * and a relay's error page could win the race. So the job turns relays off.
 */
let relayRoutesEnabled = true;

export function setRelayRoutesEnabled(enabled: boolean): void {
  relayRoutesEnabled = enabled;
}

/** Clears the remembered routes. Tests only. */
export function __resetPreferredRoutes(): void {
  preferredRoute.clear();
}

/**
 * One completed call to `fetchTextWithCorsFallback`, for diagnostics. This is
 * the record a user's bug report cannot give us directly: which network route
 * actually served the data, how long the call took end to end, and how many
 * routes had to start before one worked. Route names read as the origin's
 * label ('direct' or the relay's host), not the target's origin, so multiple
 * calls to different data sources still show which relay carried them.
 */
export interface RouteAttempt {
  /** Origin of the REQUESTED url, e.g. "https://query1.finance.yahoo.com". */
  origin: string;
  /** 'direct', a relay hostname, or null when every route failed. */
  winner: string | null;
  /** Total wall time for the call, in milliseconds. */
  ms: number;
  /** Count of routes started before the call settled. */
  routesStarted: number;
  /** Set only when every route failed: the last route's error message. */
  error?: string;
}

/** Fixed-size ring buffer of the most recent route attempts. Old entries
 * fall off the front so a long session cannot grow this without bound. */
const ROUTE_ATTEMPT_LIMIT = 50;
const routeAttempts: RouteAttempt[] = [];

function recordRouteAttempt(attempt: RouteAttempt): void {
  routeAttempts.push(attempt);
  if (routeAttempts.length > ROUTE_ATTEMPT_LIMIT) routeAttempts.shift();
}

/** A route's short label for diagnostics: 'direct' for the plain request,
 * else the relay's own host, e.g. "api.allorigins.win". */
function routeLabel(wrap: ((u: string) => string) | null, url: string): string {
  if (!wrap) return 'direct';
  try {
    return new URL(wrap(url)).host;
  } catch {
    return 'relay';
  }
}

/** Unwraps allorigins' JSON envelope while leaving every other route untouched. */
function unwrapRelayBody(wrap: ((u: string) => string) | null, target: string, body: string): string {
  if (!wrap) return body;
  let relayUrl: URL;
  try {
    relayUrl = new URL(wrap(target));
  } catch {
    return body;
  }
  if (relayUrl.hostname !== 'api.allorigins.win' || relayUrl.pathname !== '/get') return body;
  try {
    const envelope = JSON.parse(body) as { contents?: unknown };
    return typeof envelope.contents === 'string' ? envelope.contents : body;
  } catch {
    return body;
  }
}

/** Snapshot of the most recent route attempts, oldest first. */
export function recentRouteAttempts(): RouteAttempt[] {
  return routeAttempts.slice();
}

/** Clears the diagnostics buffer. Tests only. */
export function __clearRouteAttempts(): void {
  routeAttempts.length = 0;
}

function parseStooqCsv(csv: string): { close: number; date: string } {
  const lines = csv.trim().split('\n');
  if (lines.length < 2) throw new Error('empty response');
  const cols = lines[1].split(',');
  // Symbol,Date,Time,Open,High,Low,Close,Volume
  const date = cols[1];
  const time = cols[2];
  const close = Number(cols[6]);
  if (!Number.isFinite(close) || close <= 0) throw new Error('no price');
  return { close, date: `${date}T${time}` };
}

/** The result of `fetchYahooChart`: the payload text and where it came from. */
export interface ChartFetchResult {
  text: string;
  /** True when a public CORS relay carried the live request. */
  proxied: boolean;
  /** Set when the daily snapshot served the payload: the date of its last bar. */
  snapshotAsOf?: string;
  /** False when the snapshot entry was stale and the live route failed. */
  snapshotFresh?: boolean;
}

/**
 * Daily bars for a Yahoo-style symbol, from the daily snapshot or from Yahoo.
 * Every Yahoo chart consumer in the app calls this function, so the order of
 * sources lives in one place:
 *
 *  1. A FRESH snapshot entry. Same origin, no relay, so it does not fail
 *     with the relays. End-of-day data, which is what every consumer except a
 *     spot display wants anyway.
 *  2. The live chart endpoint, through `fetchTextWithCorsFallback`.
 *  3. A STALE snapshot entry, labelled as stale, when the live route fails.
 *     Old data with its date shown beats an empty field.
 *
 * A symbol outside the snapshot universe goes straight to step 2.
 */
export async function fetchYahooChart(
  symbol: string,
  range: string,
  opts?: { events?: string },
): Promise<ChartFetchResult> {
  const snap = await snapshotChart(symbol, range);
  if (snap?.fresh) return { text: snap.text, proxied: false, snapshotAsOf: snap.asOf, snapshotFresh: true };
  try {
    return await fetchTextWithCorsFallback(buildYahooChartUrl(symbol, range, opts), 8000, (t) =>
      t.trimStart().startsWith('{'),
    );
  } catch (e) {
    if (snap) return { text: snap.text, proxied: false, snapshotAsOf: snap.asOf, snapshotFresh: false };
    throw e;
  }
}

/** The source label for a chart fetch: snapshot date, relay, or plain. */
export function chartSourceLabel(base: string, r: ChartFetchResult): string {
  if (r.snapshotAsOf) return snapshotLabel(base, r.snapshotAsOf, r.snapshotFresh !== false);
  return r.proxied ? `${base} (proxied)` : base;
}

async function fetchSpotYahoo(symbol: string): Promise<SpotFetchResult> {
  const fetched = await fetchYahooChart(symbol, '1d');
  const { text } = fetched;
  const parsed = JSON.parse(text) as {
    chart?: {
      result?: { meta?: { regularMarketPrice?: number; currency?: string; regularMarketTime?: number } }[];
      error?: { description?: string } | null;
    };
  };
  const meta = parsed.chart?.result?.[0]?.meta;
  if (!meta?.regularMarketPrice || !(meta.regularMarketPrice > 0)) {
    throw new Error(parsed.chart?.error?.description ?? `Yahoo has no price for "${symbol}"`);
  }
  // Minor-unit listings, London's "GBp" pence, are converted to the major
  // currency, so the spot and the currency label always agree.
  const { currency, priceDivisor } = normalizeQuoteCurrency(meta.currency);
  return {
    spot: meta.regularMarketPrice / priceDivisor,
    asOf: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : '',
    source: chartSourceLabel('yahoo', fetched),
    currency,
  };
}

async function fetchSpotStooq(symbol: string): Promise<SpotFetchResult> {
  const url = `https://stooq.com/q/l/?s=${encodeURIComponent(toStooqSymbol(symbol))}&f=sd2t2ohlcv&e=csv`;
  const { text, proxied } = await fetchTextWithCorsFallback(
    url,
    5000,
    (t) => !t.trimStart().startsWith('<'),
  );
  const { close, date } = parseStooqCsv(text);
  return { spot: close, asOf: date, source: proxied ? 'stooq (proxied)' : 'stooq' };
}

/**
 * Fetch a last or delayed price for a Yahoo-style symbol (BA, ^SPX,
 * BMW.DE). Tries the Yahoo chart endpoint first, for near-live prices,
 * then Stooq as backup. Callers surface the error message; never fail
 * silently.
 */
export async function fetchSpot(symbol: string): Promise<SpotFetchResult> {
  if (!symbol.trim()) throw new Error('Pick an underlying first');
  try {
    return await fetchSpotYahoo(symbol);
  } catch (yahooErr) {
    try {
      return await fetchSpotStooq(symbol);
    } catch {
      throw yahooErr instanceof Error ? yahooErr : new Error('Spot fetch failed. Enter the spot manually.');
    }
  }
}
