# ADR 0009: Options Analytics v2: labeled values, reproducible IV history

Status: accepted (2026-09-23).

## Decision
All v2 analytics are computed deterministically from **stored** inputs (chain snapshots, daily
bars, IV observations). Each value is a `Metric` (`tcc.analytics.quality`) that carries:
* `kind`:
  - `vendor`: reported by Cboe as-is;
  - `internal`: computed by TCC;
  - `estimate`: computed under unverifiable assumptions;
  - `proxy`: another instrument standing in, labeled with what it stands in for.
* `status`:
  - `ok`;
  - `stale`: inputs older than `analytics_max_age_seconds`, default 900 s;
  - `insufficient_history`: value None, with observed/required counts;
  - `unavailable`: value None, with the reason.
* `method`, `source`, `as_of` (data time, not compute time), and the input references.

The model validator makes it impossible to attach a value to an `unavailable` or
`insufficient_history` metric.

| Area | Method |
|---|---|
| Forward, discount | Put-call parity OLS within ±1.5% of spot (no assumed rates or dividends). American options can push the fitted D above 1. For expiries under 60 days TCC then fixes D = 1 and uses the median of K+C−P. The fit method is labeled. |
| Internal IV/greeks | Black-76 on that forward, from two-sided mids. For SPY, labeled as an approximation because the options are American. |
| Time to expiry | Calendar time from the **quote time** to 16:00 ET. The quote time is the snapshot's as-of in session, else the last close. |
| ATM IV | Linear in strike at the forward, OTM convention |
| 25Δ / 16Δ | Interpolated in delta between bracketing strikes, never extrapolated. RR25, BF25 and normalized skew are reported. |
| Expected move | ATM straddle (at the forward), F·σ·√T, the lognormal 1σ range and the 16Δ strike range |
| Term structure | Per-expiry ATM IV, forward volatility between expiries, a flag for negative forward variance, 30-day constant maturity (total-variance interpolation, no extrapolation), and the 30d−front slope |
| IV history | Append-only `iv_observations` table: internal and vendor-interpolated 30d constant-maturity IV per stored snapshot, plus Cboe `iv30` per quote. The daily series is the last observation per session date. Pre-open data counts toward the prior session. |
| IV rank / percentile | 252-observation window ending at the as-of date (no look-ahead), minimum 200 observations. Percentile = share of *prior* observations below the current one. Rank is computed from the Cboe VIX daily history: vendor for SPX, a labeled **proxy** for SPY. |
| Vendor term structure | Cboe VIX1D / VIX9D / VIX / VIX3M / VIX6M daily closes (SPX IV at 1d–6m) |
| Historical vol | Close-to-close 10/20/30/60, Parkinson 20 (zero high/low bars skipped), HV20 percentile over 1 year, and IV − HV20 |
| GEX | **Estimate**: sign × γ × OI × 100 × S² × 1%. Assumes dealers are long calls and short puts, and OI is prior-session. Reports coverage, call and put walls, and the zero-gamma level by re-pricing γ over ±6% (reported only if the sign changes). |
| Vendor vs internal | Per expiry: median \|vendor IV − internal IV\| on OTM contracts and the share within 1 vol point. When the vendor/internal ratio is uniform across strikes, the time offset that would reconcile them is reported. |

## Findings from real data (2026-09-22 close snapshots)
* **Time convention matters.** Measuring time from Cboe's after-hours publish time (23:56 ET)
  instead of the 16:00 close inflated next-day IV by about 23%. Measured from the quote time,
  internal SPY IV matches Cboe within a median of 0.03 vol points. That independently validates
  the forward, Black-76 and time handling.
* **Cboe's after-hours SPX IVs use a later clock.** Across all strikes, vendor/internal = 1.092
  for the 2-day expiry and 1.005 for the 31-day. Both imply Cboe measured time from about 7.9 h
  after the close, i.e. from its publish time, while the prices are closing prices. TCC reports this as
  `vendor_time_offset_hours` rather than silently preferring either number. In-session
  snapshots should not show it.
* **American parity bias.** The SPY OLS fit gave D = 1.0028 (> 1) over ±3%, because of the
  early-exercise premium in deep ITM puts. Hence the narrower band and the labeled D = 1
  fallback.
* The free Cboe feed stayed at the prior close for the whole morning of 2026-09-23. Every
  analytic therefore shows STALE, which is the fail-safe we want.

## Consequences
+ Internal IV-rank series start now. They report `insufficient_history` (e.g. 1/200) until
  about 10 months of sessions accumulate, and are never back-filled with invented values. The
  VIX-based rank is available immediately and labeled.
+ Chain ingestion also keeps the expiries bracketing 30 and 60 days, so the constant maturity
  interpolates rather than extrapolates.
− The GEX sign convention is an industry assumption. OI updates only once per day.
− Exchange holidays aren't modeled in the quote-time rule (the prior weekday is used).
