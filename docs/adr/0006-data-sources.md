# ADR 0006: Free data first, behind provider interfaces

Status: accepted (2026-09-23)

| Need | Provider now | Quality | Notes |
|---|---|---|---|
| SPX/SPY/VIX/QQQ/IWM quotes | Cboe delayed JSON (no key) | ~15-min delayed | `timestamp` is UTC; trade times are ET |
| SPX/SPY option chains (IV, greeks, OI, volume) | Cboe delayed JSON | ~15-min delayed | vendor greeks; our own BSM solver cross-checks within ~1 vol pt |
| Intraday / daily bars | Cboe charts JSON | delayed / EOD | ETF daily history can lag index history by a session |
| Treasury yields | FRED CSV (no key) | EOD | FRED has no DXY; `DTWEXBGS` is a different (broad) index |
| FOMC calendar | federalreserve.gov | official | parser fails loudly on layout change |
| CPI/PPI/NFP/PCE dates | manual YAML | manual | BLS blocks automation; BEA ICS is stale. Missing coverage → risk WARN |
| Account | dev profile YAML ($10,000) | n/a | labelled `dev_profile` everywhere |
| Optional | Alpha Vantage REST (key), Robinhood MCP (read-only) | varies | |

Protocols in `tcc/providers/base.py` (`QuoteProvider`, `OptionChainProvider`,
`BarsProvider`, `EconomicCalendarProvider`, `EconomicSeriesProvider`, `AccountProvider`)
let ThetaData, Cboe DataShop, Polygon, Databento, ORATS, Schwab, etc. be added as adapters
with no change to analytics, risk, storage or API. Data purchases are deferred.

Cboe's public feeds are used for personal, non-commercial research at polite intervals
(≥30 s); review Cboe's terms before any other use.
