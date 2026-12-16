# EQSP Pricer

Browser-based indicative pricer for equity structured products. Everything runs client-side: a risk-neutral Black-Scholes Monte Carlo engine (100k paths, daily steps, antithetic variates, seeded PRNG) executes in a Web Worker, with solve-for via bracketed root-finding on common random numbers.

## Products

- **Coupon (RC/AC)** — reverse convertibles and autocallables: European/American/no KI barrier, geared put downside, fixed/conditional/memory (Phoenix) coupons, constant/step-down/custom-per-period autocall barriers, issuer callables (priced by Longstaff-Schwartz least-squares MC), autocall coupon. Solve for coupon, AC coupon, coupon barrier, call barrier, KI barrier, or price.
- **Participation** — Booster, Bonus, Capital Guaranteed, Twin Win; on all subtypes the upside can be vanilla, call spread (upper strike), or KO + rebate (shark-fin, American/European monitoring), and the downside can carry a put-spread loss floor. Solve for the headline parameter (gearing / bonus level / participation / part-up), upper strike, KO barrier, rebate, or price.
- **Accumulator** — daily accumulation with 1x/2x gearing below strike, KO trigger with KO+0/KO+1/period-end settlement, guarantee periods, weekly/monthly settlement. Solve for strike or upfront.

Market data (spot, volatility, dividend yield, rates, correlations, FX) is fetched in one press and can always be overridden by hand. It comes first from a **daily snapshot** that ships with the site (see below), then from the live sources. Results show PV, standard error, 95% CI, optional bump-and-reprice delta/vega, and diagnostics (per-period call probability, P(KI), KO probabilities, expected life). Every run is stored in a local pricing history.

## Market data: the daily snapshot

Yahoo, the ECB, FRED, the SNB and the BoJ send no CORS header, so a browser can reach them only through free public relays, which rate-limit and go down. So once each weekday (22:17 UTC) the deploy workflow runs `scripts/snapshot.ts` on GitHub Actions, where CORS does not apply. The job fetches:

- two years of daily bars for about 1,840 underlyings (S&P 500, Nikkei 225, FTSE 350, the main European national indices, Hang Seng, ASX 200, TSX 60, STI, plus indices and ETFs), every FX cross between two note currencies, and the vol indices the vol pipeline reads;
- every overnight fixing and the EUR and USD zero curves.

It writes them into the site as static JSON. The app reads its own origin first, so spot, vol, dividends, correlations, FX and rates load even when every relay is down. A fresh entry (at most five days old) wins. If the entry is stale, the app tries the live source first and uses the stale entry only when that fails, labelled `STALE snapshot`. A symbol outside the list fetches live, as before. A day on which a source fails keeps the previous day's file, marked as carried.

The list of symbols is `src/data/snapshotUniverse.json`. Regenerate it with `python3 scripts/refresh_universe.py` when index memberships change. The script verifies every symbol against Yahoo before it writes the list. To build a snapshot locally: `npm run snapshot -- dist/snapshot`.

The data is end-of-day. That suits every input here: vol, dividends and correlations are measured from daily bars, rates are daily fixings, and spot does not move an at-inception price.

## Development

```bash
npm install
npm run dev      # dev server
npm test         # vitest: MC vs closed-form benchmarks, payoff unit tests, solver tests
npm run build    # static bundle in dist/
```

Deploy `dist/` to any static host (Vercel/Netlify zero-config; for GitHub Pages set `GITHUB_PAGES=1` at build time to get the `/EQSP-Pricer/` base path).

## Caveats

Indicative pricing only. Not investment advice.

What the model does now:

- **Volatility carries a skew and a term structure.** It is built from price history (Yang-Zhang plus GJR-GARCH, scaled by a volatility risk premium) when no option chain is reachable, and each product prices at the volatility of its own risk strike rather than one at-the-money number.
- **Worst-of baskets**, two to four underlyings, for the coupon and participation families. Validated against the Stulz closed form. Legs may sit in DIFFERENT currencies: each leg outside the note currency drifts at its own quanto drift, `r_leg - q_leg - borrow - rho(leg, FX) * vol_leg * volFX`. A leg missing those inputs is refused, never priced as if it were in the note currency.
- **Funding spread, borrow and fee** are modelled. A note discounts on the issuer's funding curve, not the risk-free curve.
- **Dividends and rates are measured**, not typed: dividends from the gap between the adjusted close and the close, rates from the ECB zero curve (EUR) and the Treasury constant-maturity curve bootstrapped to zero rates (USD).
- **Twelve note currencies**: EUR, USD, GBP, CHF, JPY, HKD, SGD, AUD, CAD, SEK, NOK, DKK. Seven of them have a keyless official overnight fixing (EUR, USD, GBP, CHF, JPY, HKD, CAD); the rest price on a rate you type, and the fetch log says so rather than substituting another currency's rate. Only EUR and USD have a free multi-tenor zero curve.

What it still does not do:

- **No real holiday calendar.** The grid is a uniform 252 steps a year. Observation dates land on grid steps, not on exchange business days.
- **Prices are at-inception fair values.** All payoffs use performance relative to the initial fixing, so spot delta is structurally zero. Seasoned trades, where the current spot differs from the fixing, are not modelled.
- **No currency with capital controls or an NDF market** (INR, KRW, TWD, BRL, onshore CNY). Their forwards are NDF-based and carry an onshore/offshore basis this model has no term for, the quanto hedge is restricted, and the equity-FX correlation is measured against a rate that is not the one the hedge settles on. A desk quotes those notes by pricing the basis; this app would print a number nobody could trade on.
- **An accumulator is single-underlying**, permanently, which is a real product boundary rather than a gap.
- **Correlations fall back to 0.5** when they cannot be measured from history. The panel says which pairs are measured and which are defaulted.
- **A fair value is not a quote.** The retained fee is the main reason a bank's price is less aggressive than this one.
