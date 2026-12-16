"""
Rebuild src/data/snapshotUniverse.json: the list of symbols the daily
market-data snapshot covers.

Run it by hand when index memberships drift (a few times a year):

    python3 scripts/refresh_universe.py

Needs Python 3.10+ with pandas and lxml. The daily snapshot job does NOT run
this script. A scraper in a scheduled job breaks on the first change to a
Wikipedia table layout. The committed list changes only when a person reviews
the diff.

THE TWO STEPS
1. Candidates. The script reads constituent tables of the main equity
   indices from Wikipedia, plus the S&P 500 list from the datasets project,
   plus every symbol of the hand-kept list in src/services/localUniverse.ts.
2. Verification. The script asks Yahoo's chart endpoint for every candidate.
   It keeps a symbol only when Yahoo returns a price. It records Yahoo's own
   name, exchange, type and currency, not Wikipedia's. Wikipedia tables carry
   errors (Roche appears under a ticker Yahoo does not list), so the
   verification step is the authority.

A symbol that fails verification is dropped, not guessed. The script tries
the Copenhagen and Toronto share-class spellings (NOVO -> NOVO-B.CO,
CCL.B -> CCL-B.TO) before it drops a symbol.
"""
import concurrent.futures as cf
import io
import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "src" / "data" / "snapshotUniverse.json"
LOCAL = ROOT / "src" / "services" / "localUniverse.ts"

# The note currencies the pricer supports (src/model/market.ts), plus the
# minor-unit quotes Yahoo uses for some of them. A symbol in any other
# currency cannot be a basket leg, so the snapshot does not carry it.
SUPPORTED = {"EUR", "USD", "GBP", "CHF", "JPY", "HKD", "SGD", "AUD", "CAD", "SEK", "NOK", "DKK"}
MINOR_TO_MAJOR = {"GBp": "GBP", "GBX": "GBP"}

# (Wikipedia page, Yahoo suffix, minimum rows of the constituent table)
PAGES = [
    ("DAX", ".DE", 30), ("MDAX", ".DE", 40), ("CAC_40", ".PA", 30),
    ("FTSE_100_Index", ".L", 80), ("FTSE_250_Index", ".L", 150),
    ("Swiss_Market_Index", ".SW", 15), ("AEX_index", ".AS", 20), ("IBEX_35", ".MC", 30),
    ("FTSE_MIB", ".MI", 30), ("OMX_Stockholm_30", ".ST", 25), ("EURO_STOXX_50", "", 40),
    ("BEL_20", ".BR", 15), ("OBX_Index", ".OL", 20), ("OMX_Copenhagen_25", ".CO", 20),
    ("OMX_Helsinki_25", ".HE", 20), ("Hang_Seng_Index", ".HK", 50),
    ("S%26P/ASX_200", ".AX", 150), ("S%26P/TSX_60", ".TO", 50), ("Straits_Times_Index", ".SI", 25),
]
UA = {"User-Agent": "Mozilla/5.0"}


def get(url: str) -> str:
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30).read().decode()


def candidates_from_page(page: str, suffix: str, min_rows: int) -> list[str]:
    tables = pd.read_html(io.StringIO(get("https://en.wikipedia.org/wiki/" + page)))
    for t in tables:
        if len(t) < min_rows:
            continue
        cols = [c for c in t.columns if re.search(r"ticker|symbol|code", " ".join(map(str, c)) if isinstance(c, tuple) else str(c), re.I)]
        if not cols:
            continue
        series = t[cols[0]]
        if isinstance(series, pd.DataFrame):
            series = series.iloc[:, 0]
        out = []
        for raw in map(str, series.tolist()):
            v = re.sub(r"\[.*?\]", "", raw).strip()
            if ":" in v:  # "SEHK: 5", "EURONEXT: ABI"
                v = v.split(":", 1)[1].strip()
            v = v.split()[0] if v else ""
            if not v or v == "nan":
                continue
            if suffix == ".HK":
                m = re.search(r"\d+", v)
                if not m:
                    continue
                v = m.group(0).lstrip("0").zfill(4)
            if suffix == ".L":
                v = v.rstrip(".").replace(".", "-")
            if suffix and "." not in v:
                v += suffix
            out.append(v.upper())
        return out
    print(f"  no constituent table on {page}", file=sys.stderr)
    return []


def nikkei_candidates() -> list[str]:
    # The Nikkei 225 page lists members in prose with a {{tyo}} template per
    # code, not in a table.
    html = get("https://en.wikipedia.org/wiki/Nikkei_225")
    codes = set(re.findall(r'Template:Tyo2?"\},"params":\{"1":\{"wt":"(\d{4})"', html, re.I))
    return sorted(c + ".T" for c in codes)


def sp500_candidates() -> list[str]:
    csv = get("https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv")
    return [line.split(",")[0].replace(".", "-") for line in csv.strip().split("\n")[1:]]


def local_candidates() -> list[str]:
    return re.findall(r"symbol:\s*'([^']+)'", LOCAL.read_text())


def yahoo_meta(sym: str):
    """Yahoo's meta block for a symbol, None when Yahoo has no price, "ERR"
    when every attempt failed on the network."""
    url = "https://query1.finance.yahoo.com/v8/finance/chart/%s?range=5d&interval=1d" % urllib.parse.quote(sym)
    for attempt in range(3):
        try:
            d = json.loads(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20).read())
            m = d["chart"]["result"][0]["meta"]
            return m if m.get("regularMarketPrice") else None
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            time.sleep(2 * (attempt + 1))
        except Exception:
            time.sleep(2 * (attempt + 1))
    return "ERR"


def share_class_spellings(sym: str) -> list[str]:
    base, _, suffix = sym.rpartition(".")
    if suffix == "CO":
        return [base + "-B.CO", base + "-A.CO"]
    if suffix in ("A", "B", "UN"):  # TSX "CCL.B" read without its exchange suffix
        return [f"{base}-{suffix}.TO"]
    return []


def main() -> None:
    cands: set[str] = set()
    for page, suffix, min_rows in PAGES:
        syms = candidates_from_page(page, suffix, min_rows)
        print(f"{page}: {len(syms)}", file=sys.stderr)
        cands.update(syms)
    for name, fn in (("Nikkei 225", nikkei_candidates), ("S&P 500", sp500_candidates), ("local list", local_candidates)):
        syms = fn()
        print(f"{name}: {len(syms)}", file=sys.stderr)
        cands.update(syms)

    rows: dict[str, list[str]] = {}
    dropped, failed = [], []

    def keep(meta) -> None:
        ccy = MINOR_TO_MAJOR.get(meta.get("currency"), meta.get("currency"))
        qtype = meta.get("instrumentType")
        if ccy not in SUPPORTED or qtype not in ("EQUITY", "INDEX", "ETF"):
            return
        name = meta.get("longName") or meta.get("shortName") or meta["symbol"]
        exch = meta.get("fullExchangeName") or meta.get("exchangeName") or ""
        rows[meta["symbol"]] = [meta["symbol"], name, exch, qtype, ccy]

    with cf.ThreadPoolExecutor(8) as ex:
        for sym, meta in zip(sorted(cands), ex.map(yahoo_meta, sorted(cands))):
            if meta == "ERR":
                failed.append(sym)
            elif meta is None:
                alts = [m for m in map(yahoo_meta, share_class_spellings(sym)) if isinstance(m, dict)]
                for m in alts:
                    keep(m)
                if not alts:
                    dropped.append(sym)
            else:
                keep(meta)

    if failed and len(failed) > len(cands) // 10:
        sys.exit(f"{len(failed)} of {len(cands)} lookups failed on the network; the list is not written.")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "generated": time.strftime("%Y-%m-%d"),
        "note": "Written by scripts/refresh_universe.py. Every row is verified against Yahoo.",
        "columns": ["symbol", "name", "exchange", "quoteType", "currency"],
        "rows": sorted(rows.values()),
    }, ensure_ascii=False, indent=0) + "\n")
    print(f"wrote {len(rows)} symbols to {OUT}", file=sys.stderr)
    print(f"dropped (Yahoo has no price): {dropped}", file=sys.stderr)
    if failed:
        print(f"network failures, not written: {failed}", file=sys.stderr)


if __name__ == "__main__":
    main()
