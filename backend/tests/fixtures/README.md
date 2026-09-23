# Test fixtures

Real provider responses captured on 2026-09-23 (before the US open), trimmed for size.
They exist so parser tests run offline against *actual* provider formats. They are
never served by the application as live data.

| File | Source | Trimming |
|---|---|---|
| `cboe_quote_*.json` | cdn.cboe.com delayed quotes | none |
| `cboe_chain_SPY.json` | cdn.cboe.com delayed options | first 3 expiries, strikes within ±3% of spot |
| `cboe_history_SPX.json` | cdn.cboe.com daily history | first 3 + last 40 rows |
| `cboe_intraday_SPY.json` | cdn.cboe.com intraday | first 30 bars |
| `fred_DGS10.csv` | fred.stlouisfed.org | header + last 40 rows |
| `fomc_calendar.html` | federalreserve.gov | first two year sections |
| `robinhood_equity_quotes.json` | Robinhood MCP `get_equity_quotes` (read-only, market data only, no account data) | SPY, QQQ |
