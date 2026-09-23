# Test fixtures

Real provider responses captured on 2026-09-23 (before the US open), trimmed for size.
(Bridge *schema* tests build their inputs inline: those validate TCC's own import format,
not a vendor's.)
They exist so parser tests run offline against *actual* provider formats. They are
never served by the application as live data.

| File | Source | Trimming |
|---|---|---|
| `cboe_quote_*.json` | cdn.cboe.com delayed quotes | none |
| `cboe_chain_SPY.json` | cdn.cboe.com delayed options | first 3 expiries, strikes within ±3% of spot |
| `cboe_history_SPX.json` | cdn.cboe.com daily history | first 3 + last 40 rows |
| `cboe_history_VIX.json` | cdn.cboe.com daily history of the VIX index (captured 2026-09-23) | last 300 rows |
| `cboe_intraday_SPY.json` | cdn.cboe.com intraday | first 30 bars |
| `fred_DGS10.csv` | fred.stlouisfed.org | header + last 40 rows |
| `fomc_calendar.html` | federalreserve.gov | first two year sections |
| `robinhood_equity_quotes.json` | Robinhood MCP `get_equity_quotes` (read-only, market data only, no account data) | SPY, QQQ |
| `bigdata_economic_calendar.json` | Bigdata.com connector `bigdata_events_calendar` (US, HIGH impact, 2026-09-23..2026-10-31), captured via a Claude session | fields reduced to those the bridge maps |

## `robinhood/`: first real account sync (2026-09-23, 11:18 ET)

Captured through the Robinhood connector's **read-only** tools during the first real bridge sync
of the pinned live account. Sanitized with `backend/scripts/sanitize_robinhood_capture.py`:
account numbers replaced with `000000000`, connector `guide` text and nicknames removed, broker
UUIDs replaced by consistent uuid5 pseudonyms. Prices, strikes, quantities and timestamps are
verbatim. The account's balance figures are kept because the day-P/L tests reproduce the
broker's numbers from them.

| File | Tool |
|---|---|
| `portfolio.json` | `get_portfolio` |
| `positions.json` | `get_option_positions` (nonzero) |
| `instruments.json` | `get_option_instruments` (ids of the positions) |
| `quotes.json` | `get_option_quotes` (same ids; includes official prior closes) |
| `option_orders.json` | `get_option_orders` (full history, 38 orders, one page) |
| `realized_pnl_week.json` | `get_realized_pnl` (span=week) |
| `pnl_trade_history_week.json` | `get_pnl_trade_history` (span=week) |
