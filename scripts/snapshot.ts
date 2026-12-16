/**
 * Builds the daily market-data snapshot (see src/services/snapshot.ts).
 *
 * Run: npm run snapshot -- <outDir> [--previous <url>] [--only SYM,SYM]
 *
 * The deploy workflow runs this script after `npm run build`, with outDir
 * `dist/snapshot`, so the snapshot ships inside the site. The script runs on a
 * server, where CORS does not apply. It requests every source DIRECTLY, with
 * the public relays turned off.
 *
 * WHAT THE SCRIPT FETCHES
 *  - Two years of daily bars, with dividend events, for every symbol in
 *    src/data/snapshotUniverse.json, every listed vol index and tracking ETF
 *    the vol pipeline reads, and every FX cross between two supported note
 *    currencies (the quanto inputs).
 *  - Every overnight fixing and zero curve that the live code can fetch. The
 *    script calls the SAME functions the app calls (`fetchRefRateLive`,
 *    `fetchRateCurveLive`), so a snapshot rate and a live rate cannot differ
 *    in parsing.
 *
 * CARRY-FORWARD. With `--previous`, the URL of the snapshot the site serves
 * now, a symbol or rate that fails today keeps yesterday's file. Its entry is
 * marked `carried` and keeps its old date, so the app sees the true age and
 * treats an old entry as stale. A bad day at the source therefore never
 * removes data from the site.
 *
 * EXIT CODE. The script exits 1 only when fewer than half of the charts are
 * present even after carry-forward. The workflow then skips the deploy on a
 * scheduled run, and the site keeps the snapshot it has.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import universe from '../src/data/snapshotUniverse.json';
import { snapshotFileName, type SnapshotManifest, type SnapshotRateEntry } from '../src/services/snapshot';
import {
  fetchRateCurveLive,
  fetchRefRateLive,
  RATE_CURVE_CCYS,
  REF_RATE_CCYS,
  type RateCurveResult,
  type RefRateResult,
} from '../src/services/marketFetch';
import { setRelayRoutesEnabled } from '../src/services/spotFetch';
import { buildYahooChartUrl } from '../src/services/yahooChart';
import { SUPPORTED_CURRENCIES } from '../src/model/market';
import { VOL_INDEX_BY_UNDERLYING } from '../src/services/volIndex';
import { TRACKING_ETFS } from '../src/services/ohlcFetch';

const CONCURRENCY = 6;
const RETRIES = 4;
const UA = 'Mozilla/5.0 (compatible; eqsp-pricer-snapshot)';
/** The meta fields any consumer in the app reads. The rest of Yahoo's meta
 * block (trading periods, valid ranges) is dropped to keep the files small. */
const META_KEYS = [
  'currency', 'symbol', 'exchangeName', 'fullExchangeName', 'instrumentType', 'regularMarketPrice',
  'regularMarketTime', 'chartPreviousClose', 'longName', 'shortName', 'timezone', 'gmtoffset',
];

function parseArgs(argv: string[]) {
  const args = argv.filter((a) => a !== '--');
  const outDir = args[0];
  if (!outDir || outDir.startsWith('--')) throw new Error('usage: snapshot.ts <outDir> [--previous <url>] [--only SYM,SYM]');
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const previous = flag('--previous');
  return {
    outDir,
    previous: previous ? previous.replace(/\/?$/, '/') : undefined,
    only: flag('--only')?.split(',').map((s) => s.trim()).filter(Boolean),
  };
}

/** Every symbol the snapshot covers, without duplicates. */
function targets(): string[] {
  const set = new Set<string>((universe.rows as string[][]).map((r) => r[0]));
  for (const s of Object.values(VOL_INDEX_BY_UNDERLYING)) set.add(s);
  for (const s of Object.values(TRACKING_ETFS)) set.add(s);
  set.add('^GSPC'); // The market-wide realized-vol reference in the vol pipeline.
  // FX crosses, quoted as note currency per leg currency: `{LEG}{NOTE}=X`.
  // That is the convention the quanto drift's sign depends on (marketFetch).
  for (const leg of SUPPORTED_CURRENCIES) {
    for (const note of SUPPORTED_CURRENCIES) if (leg !== note) set.add(`${leg}${note}=X`);
  }
  return [...set].sort();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class NotFound extends Error {}

/** Two years of daily bars for `symbol`, compacted, or an error. */
async function fetchChart(symbol: string): Promise<{ payload: unknown; asOf: string }> {
  const url = buildYahooChartUrl(symbol, '2y', { events: 'div' });
  let lastErr: unknown;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    if (attempt > 0) await sleep(1000 * 2 ** attempt);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20_000) });
      if (res.status === 404) throw new NotFound(`HTTP 404`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return compact(symbol, await res.json());
    } catch (e) {
      if (e instanceof NotFound) throw e;
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

interface RawChart {
  chart?: {
    result?: {
      meta?: Record<string, unknown>;
      timestamp?: number[];
      events?: unknown;
      indicators?: { quote?: Record<string, unknown[]>[]; adjclose?: unknown };
    }[];
  };
}

/**
 * Keeps the fields the app reads and drops the rest: trading-period tables,
 * volume, unused meta. The bar values themselves pass through unchanged, so a
 * snapshot bar is the same double a live request returns.
 */
function compact(symbol: string, json: RawChart): { payload: unknown; asOf: string } {
  const r = json.chart?.result?.[0];
  const ts = r?.timestamp;
  const q = r?.indicators?.quote?.[0];
  if (!r || !Array.isArray(ts) || ts.length < 2 || !q || !Array.isArray(q.close)) {
    throw new Error(`no daily bars for ${symbol}`);
  }
  const meta = Object.fromEntries(META_KEYS.filter((k) => r.meta?.[k] !== undefined).map((k) => [k, r.meta![k]]));
  const payload = {
    chart: {
      result: [
        {
          meta,
          timestamp: ts,
          ...(r.events ? { events: r.events } : {}),
          indicators: {
            quote: [{ open: q.open, high: q.high, low: q.low, close: q.close }],
            ...(r.indicators?.adjclose ? { adjclose: r.indicators.adjclose } : {}),
          },
        },
      ],
      error: null,
    },
  };
  return { payload, asOf: new Date(ts[ts.length - 1] * 1000).toISOString().slice(0, 10) };
}

async function getPrevious<T>(url: string): Promise<T | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    return res.ok ? ((await res.json()) as T) : undefined;
  } catch {
    return undefined;
  }
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

async function main(): Promise<void> {
  const { outDir, previous, only } = parseArgs(process.argv.slice(2));
  setRelayRoutesEnabled(false);
  const now = new Date().toISOString();
  const prev = previous ? await getPrevious<SnapshotManifest>(`${previous}manifest.json`) : undefined;
  if (previous) console.log(prev ? `previous snapshot: built ${prev.builtAt}` : `previous snapshot: not reachable`);

  const symbols = only ?? targets();
  await mkdir(join(outDir, 'chart'), { recursive: true });

  const manifest: SnapshotManifest = { version: 1, builtAt: now, charts: {}, refRates: {}, curves: {} };
  const fresh: string[] = [];
  const carried: string[] = [];
  const missing: string[] = [];
  const t0 = Date.now();

  await pool(symbols, CONCURRENCY, async (symbol) => {
    const file = join(outDir, 'chart', snapshotFileName(symbol));
    try {
      const { payload, asOf } = await fetchChart(symbol);
      await writeFile(file, JSON.stringify(payload));
      manifest.charts[symbol] = { asOf };
      fresh.push(symbol);
      return;
    } catch (e) {
      const old = prev?.charts?.[symbol];
      const body = old && previous ? await getPrevious<unknown>(`${previous}chart/${snapshotFileName(symbol)}`) : undefined;
      if (old && body) {
        await writeFile(file, JSON.stringify(body));
        manifest.charts[symbol] = { asOf: old.asOf, carried: true };
        carried.push(symbol);
      } else {
        missing.push(`${symbol} (${e instanceof Error ? e.message : String(e)})`);
      }
    }
  });

  const rateLines: string[] = [];
  async function rate<T extends RefRateResult | RateCurveResult>(
    kind: 'refRates' | 'curves',
    ccy: string,
    live: (c: string) => Promise<T>,
  ): Promise<void> {
    const target = manifest[kind] as Record<string, SnapshotRateEntry<T>>;
    try {
      // Official sources are slow more often than they are down (a cold ECB
      // curve query takes about 20 seconds), so a failure gets two more tries.
      let value: T | undefined;
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3 && value === undefined; attempt++) {
        if (attempt > 0) await sleep(5000);
        try {
          value = await live(ccy);
        } catch (e) {
          lastErr = e;
        }
      }
      if (value === undefined) throw lastErr;
      target[ccy] = { value, fetchedAt: now };
      rateLines.push(`${kind} ${ccy}: ok (${target[ccy].value.asOf}, ${target[ccy].value.source})`);
    } catch (e) {
      const old = (prev?.[kind] as Record<string, SnapshotRateEntry<T>> | undefined)?.[ccy];
      if (old) target[ccy] = { ...old, carried: true };
      rateLines.push(`${kind} ${ccy}: FAILED (${e instanceof Error ? e.message : String(e)})${old ? ', carried forward' : ''}`);
    }
  }
  if (!only) {
    for (const ccy of REF_RATE_CCYS) await rate('refRates', ccy, fetchRefRateLive);
    for (const ccy of RATE_CURVE_CCYS) await rate('curves', ccy, fetchRateCurveLive);
  }

  await writeFile(join(outDir, 'manifest.json'), JSON.stringify(manifest));

  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  const summary = [
    `### Market-data snapshot`,
    ``,
    `Charts: ${fresh.length} fresh, ${carried.length} carried forward, ${missing.length} missing, of ${symbols.length} (${secs}s).`,
    ``,
    ...rateLines.map((l) => `- ${l}`),
    ...(missing.length ? [``, `Missing: ${missing.slice(0, 50).join(', ')}${missing.length > 50 ? ', ...' : ''}`] : []),
    ...(carried.length ? [``, `Carried: ${carried.slice(0, 50).join(', ')}${carried.length > 50 ? ', ...' : ''}`] : []),
  ].join('\n');
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');

  const present = fresh.length + carried.length;
  if (present < symbols.length / 2) {
    console.error(`Only ${present} of ${symbols.length} charts present. Not fit to deploy.`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
