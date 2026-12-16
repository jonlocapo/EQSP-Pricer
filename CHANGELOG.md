# Changelog

Versions are assigned per merged release, not per commit. The app shows its
version in the header, and the tooltip carries the exact commit, because a
static site redeploys on every push and otherwise gives no way to tell which
code is running.

The minor number moves on a release, and the patch number on a fix that does not
change pricing. A change that moves a price is never a patch.

## 1.1.0

Market data that loads. Spot, volatility, dividends, correlations, FX and rates
now come from a daily snapshot that ships with the site, so they no longer
depend on free CORS relays. Two rate-curve bugs are fixed, and both move
prices.

- Daily market-data snapshot. A scheduled GitHub Actions job fetches two years
  of daily bars for about 1,840 underlyings, every FX cross between two note
  currencies, every overnight fixing and the EUR and USD zero curves,
  server-side, and publishes them as static JSON beside the app. The app reads
  a fresh snapshot entry first, then the live source, then a stale entry,
  labelled as stale. Measured with every external host blocked: a full fetch
  for Rheinmetall (spot, vol, skew, dividend, €STR, EUR curve) completed in
  200 ms.
- Offline search covers the whole snapshot list, not only the 170 hand-kept
  names, so "Novo Nordisk" finds NOVO-B.CO with no network.
- Fixed, moves EUR prices: the EUR zero curve never loaded. The request had
  `YC.` where the ECB API needs `YC/`, and it asked for `ZR_` series, which do
  not exist (the spot rates are `SR_`). Every request answered HTTP 400, and
  every EUR note priced on the flat €STR fixing. On 2026-12-15 the curve reads
  2.79% at 3M, 2.93% at 1Y, 2.92% at 2Y and 2.91% at 5Y, against €STR at
  2.44%. The four tenors now arrive in one request.
- Fixed, moves USD prices: the Treasury par-to-zero bootstrap paid a coupon at
  every earlier quote (so at 3M) and skipped the coupon dates between quotes
  (years 3 and 4). On the 2026-12-14 curve, nearly flat at 4.39% to 4.72%, it
  printed a 2Y zero of 7.12% and a 5Y zero of 3.75%. The bootstrap now uses
  semi-annual coupons, as Treasury CMT yields are quoted, and reprices every
  input bond to par. It gives 4.67% and 4.65%.
- Fixed: two hand-kept symbols that Yahoo no longer lists. DPW.DE is DHL.DE
  since the 2023 rename, and Roche's SMI line is ROP.SW. Both failed every fetch.

## 1.0.0

The first version fit to quote from. The volatility model is built from price
history end to end, dividends and rates are measured rather than typed, and the
three bugs that made a price silently wrong are fixed.

- Per-step volatility. A path now diffuses at the volatility of its own step
  rather than one number taken at the final tenor, so a 5-year autocall that may
  call in year one is no longer simulated entirely on 5-year volatility. The
  schedule preserves total variance, so it is exact for the surface, and it is
  bit-identical when the surface has no term structure.
- Rate curve. Discounting and the path drift follow the term structure, using
  each step's instantaneous forward rate, instead of one overnight fixing held
  flat to maturity. EUR from the ECB, USD bootstrapped from FRED.
- GJR-GARCH(1,1) replaces GARCH(1,1), adding the leverage term, so a fall raises
  forecast volatility more than an equal rise.
- Fixed: the rate curve was overriding a quanto note's drift. It substituted the
  note currency's rate for the underlying's and dropped the equity-FX
  correlation term. Measured at -3.375% a year on a EUR note over a US
  underlying, roughly 15% of forward error at five years.
- Fixed: borrow cost was missing from the path-cache key. Borrow changes every
  path, so editing it against a warm cache silently reused stale paths and the
  price did not move. Measured at 23.76 points on the default note.
- Fixed: a stuck spinner, from the pending flag surviving a terminal transition.
- Fixed: currency and quanto handling on same-currency trades.
- Fixed: participation validation rejected a solve that landed exactly on a
  boundary.
- Fixed: a dividend yield that could not be measured now says why, instead of
  leaving a field that never moves.
- Dividend yield falls back to a tracking ETF for a price index with no
  total-return counterpart, and the fallback volatility estimator no longer
  fires a second identical request at the rate-limited chart endpoint.
- A failed solve now reports the range the note can actually reach.
- Type a name, not just a ticker, with no network at all. A built-in list of
  the underlyings a desk actually uses is searched locally and painted
  instantly, so "Rheinmetall" finds RHM.DE even when every relay is down.
  Yahoo still covers everything outside the list and its rows win on merge.
- Fixed: ticker search reported "No matches" for real tickers. A relay error
  body passed the response check, won the hedged race, and aborted the routes
  still in flight. The empty result was then cached, and an empty array is
  truthy, so the query stayed broken until a page reload.
- Worst-of prerequisites: bivariate normal CDF, a two-asset worst-of digital and
  the Stulz formula as references, plus a draw-order fingerprint, cache-key
  coverage and frozen single-asset golden prices.

## 0.4.0

Dividends, skew and mobile. The last of the 0.x run-up.

- Dividend yield measured from price history rather than left at whatever was
  typed, taken from the gap between the adjusted close and the close.
- Skew surface, so a product is priced at the volatility of its own risk strike
  instead of one at-the-money number.
- Accumulator solve bounds respect the knock-out ordering, so a solve can no
  longer write back a strike the validator then rejects, which used to leave the
  form unrecoverable.
- The unconverged GARCH fallback reverts toward the unconditional level instead
  of holding a short-term estimate flat across the whole life.
- Mobile layout.
- Accent colour picker.

## 0.3.0

The volatility model, built from first principles.

- Volatility from price history: Yang-Zhang, with a GARCH(1,1) term structure
  and a volatility risk premium, replacing the reliance on option chains that
  were rarely reachable.
- A seven-rung source ladder, each rung falling through to the next, so one dead
  source never takes the pipeline down.
- Two-parameter pricing grid, in the manner of a spreadsheet data table.
- Hedged fetching across CORS relays, racing routes instead of trying them one
  at a time.

## 0.2.0

- Contract Lab: build a payoff from blocks.
- Trade history.
- Costs modelled explicitly: funding spread, borrow, retained fee.

## 0.1.0

- Monte Carlo engine: coupon products, participation notes, accumulators.
- Longstaff-Schwartz for issuer-callable notes.
- Path and observables caches, with the bit-identity contract the tests enforce.
- Solve-for on any single term.
