# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Two halves wired together by one Google Sheet:

1. **Python scrapers** (repo root) — run daily by GitHub Actions, scrape Google
   Flights round-trip prices, append rows to a Google Sheet, and email an HTML
   summary.
2. **Next.js dashboard** (`dashboard/`) — reads the same Sheet and renders price
   history/charts. Deployed on Vercel.

The Google Sheet is the database. There is no other store. Scrapers write,
dashboard reads, both authenticate with the same service-account JSON.

## Architecture

### Scrapers

`flight_core.py` is the shared engine; the five `*_monitor.py` files are thin
route scripts that import it. Keep this split — `flight_core` holds everything
that was once copy-pasted across routes:

- `scrape_body` / `scrape_with_retry` — Playwright load + render-wait poll loop,
  rate-limit/CAPTCHA detection, retry with backoff.
- `iter_fares(text, link)` — the parser. Google Flights is scraped as **rendered
  body text, not an API**. A fare is detected by line layout: a departure-time
  line, then arrival at `+2`, airline name at `+3`, duration at `+4`, price
  within the next ~12 lines. This is inherently brittle; if scraping breaks,
  suspect Google changed the page text/layout. `clean()` normalizes the U+202F /
  U+00A0 spaces Google uses.
- `gf_url(query)` vs `gf_tfs_url(origin, dest, dep, ret, max_stops)` — **the
  free-text `?q=` URL stopped returning results (Dec 2026: Google renders the
  empty home page)**. `gf_tfs_url` builds the structured `/search?tfs=` URL
  (base64 protobuf, round-trip/1 adult/economy). CAN uses it; NRT/KIX/HRB/AAT
  still use `?q=` and will need switching before they're re-enabled (NRT's
  per-airline filter would need the protobuf airlines field).
- `open_sheet`, `send_email` — Sheets auth + SMTP. Uses gspread ≥6, whose
  `Worksheet.update` takes `(values, range_name)` order — pass them as keywords.

Each route script supplies only what genuinely differs and nothing more:

| Route | File | Worksheet | Query / selection | Output |
|-------|------|-----------|-------------------|--------|
| BKK→NRT | `flights_monitor.py` | `FlightPrices` (A:I) | one filtered query per fixed carrier (ANA/JAL/THAI) | 3-airline table + 3-line chart |
| BKK→KIX | `bkk_kix_monitor.py` | `BKKKIXPrices` (A:I) | one query/date `…nonstop`, top-N cheapest **direct** carriers | top-N table + 1-line chart |
| BKK→HRB | `bkk_hrb_monitor.py` | `BKKHRBPrices` (A:I) | one query/date, top-N cheapest carriers (any airline) | top-N table + 1-line chart |
| BKK→AAT | `bkk_aat_monitor.py` | `BKKAATPrices` (A:I) | one query/date, top-N cheapest carriers (any airline) | top-N table + 1-line chart |
| BKK→CAN | `bkk_can_monitor.py` | `BKKCANPrices` (A:I) | one query/date `…nonstop`, top-N cheapest **direct** carriers (Aug 1–Sep 30 2027, 5d/4n) | top-N table + 1-line chart |

The direct-only routes (KIX, CAN) filters twice: the query appends `nonstop` (Google
pre-filter) and `cheapest_direct_per_airline` drops any fare `iter_fares` tags
with `stops >= 1`. `iter_fares` now yields a `stops` field (0 = nonstop, N, or
`None` when the page text didn't expose it); `None` is kept — the URL filter is
trusted when the text is silent.

Skyscanner is **not** scraped: it serves a "Are you a person or a robot?"
CAPTCHA to headless browsers, and bypassing it is off the table. HRB and AAT
instead link out to a prefilled Skyscanner search for each date pair
(`flight_core.skyscanner_url` in emails, `dashboard/lib/skyscanner.ts` in the
detail modal). A real price feed would need an official API (Skyscanner
Partners, or another provider such as Amadeus).

The email HTML layouts are deliberately *not* shared — they differ enough that a
common builder would be more complex than four. Don't merge them.

### Dashboard

Next.js 14 App Router. `app/page.tsx` server-fetches all four worksheets in
parallel (`FlightPrices!A:I`, `BKKKIXPrices!A:I`, `BKKHRBPrices!A:I`,
`BKKAATPrices!A:I`, `BKKCANPrices!A:I`) and passes them to `components/RouteView.tsx` (sidebar +
content layout, modal on row "ดูราคา"). KIX/HRB/AAT render top-3 with
dynamic carriers; NRT renders its three fixed carriers. Charts use `recharts`. `app/api/flights/` exposes the same
data as a JSON route. Sheet reads are cached
1h (`revalidate = 3600`); the `FlightRecord` type in `api/flights/route.ts` is
the canonical row shape and must stay in sync with the scrapers' header lists.

## Environment

All four are required by every scraper (set as GitHub Actions secrets; the
dashboard needs the same `GOOGLE_SERVICE_ACCOUNT_JSON` + `GOOGLE_SHEET_ID` in
Vercel):

- `GMAIL_USER`, `GMAIL_APP_PASSWORD` — Gmail SMTP sender (app password, not login).
- `GOOGLE_SERVICE_ACCOUNT_JSON` — service-account credentials, raw JSON.
- `GOOGLE_SHEET_ID` — the one spreadsheet holding all four worksheets.
- Optional `LINE_CHANNEL_ACCESS_TOKEN` + `LINE_TO` (comma-separated user/group IDs)
  — LINE Messaging API push via `flight_core.send_line`; skipped when unset.
  Only CAN sends LINE so far. (LINE Notify is dead since 2025; don't use it.)

## Commands

Scrapers (need the env vars above; otherwise import fails immediately):

```bash
pip install -r requirements.txt
playwright install chromium          # first run only
python flights_monitor.py            # or bkk_kix_monitor.py / bkk_hrb_monitor.py / bkk_aat_monitor.py

python -m py_compile flight_core.py *_monitor.py   # syntax check, no env needed
```

There is no test suite. To validate parser/selection logic without network,
exercise `flight_core.iter_fares` and a route's reduction (`match_airline`,
`cheapest_direct_per_airline`, `cheapest_per_airline`) against a synthetic
body string built with the `dep / - / arr / name / dur / stops / "THB n"` line
layout. `test_nonstop.py` does exactly this for the KIX direct filter — run it
with dummy env vars.

Dashboard (`cd dashboard`):

```bash
npm install
npm run dev      # local
npm run build
```

## Schedules

GitHub Actions cron in `.github/workflows/`, times in UTC (ICT = UTC+7):
all four run once daily at `18:00 UTC` (01:00 ICT): `daily_flights.yml` (NRT),
`bkk_kix_flights.yml` (KIX), `bkk_hrb_flights.yml` (HRB), and
`bkk_aat_flights.yml` (AAT). Workflows invoke the scripts by filename — renaming a
`*_monitor.py` means updating its workflow too.

## Adding a route

New `<route>_monitor.py` that imports `flight_core`; reuse `iter_fares`,
`scrape_with_retry`, `open_sheet`, `send_email`. Add a worksheet name + header
list, a workflow yml, and (if surfacing it in the dashboard) a `fetchSheet`
range in `page.tsx`.
