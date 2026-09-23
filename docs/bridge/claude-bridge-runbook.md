# Claude bridge runbook (data-only)

How a Claude Code session on **your computer** syncs connector-only data into the local
Trading Command Center (TCC). Background and security model: ADR 0007.

**Hard rules for this workflow**
- Use only the read-only connector tools listed below. TCC also enforces this: it rejects any
  payload whose `retrieved_with` names another tool.
- Never call a broker order, cancel, exercise, review or preview tool as part of a sync. The
  sync never needs to change anything at Robinhood.
- TCC's four import tools only store data. None of them can send anything to a broker.

## One-time setup
1. Generate two secrets and put them in `.env` (never commit them):
   ```bash
   python -c "import secrets;print('TCC_BRIDGE_TOKEN='+secrets.token_hex(32))" >> .env
   python -c "import secrets;print('TCC_ACCOUNT_HASH_SALT='+secrets.token_hex(32))" >> .env
   ```
2. Start TCC (`make api`). Open the **Account & Bridge** panel: the bridge shows "enabled".
3. Export `TCC_BRIDGE_TOKEN` in the shell you start Claude Code from. The repo's `.mcp.json`
   registers the local `tcc-bridge` MCP server; approve it when Claude Code asks.
4. After the first successful account sync, pin the account: set `expected_account_last4` in
   `config/profiles/robinhood_live.yaml`. Imports for any other account are then rejected.

## Sync procedure (ask Claude Code: "run the TCC bridge sync")
The `tcc-bridge-sync` project skill (`.claude/skills/tcc-bridge-sync`) contains these steps.

### A. Account snapshot → `import_account_snapshot`
Tools: `get_accounts`, `get_portfolio` (with the account number **you** specify).
```json
{"schema_version": 1, "source": "robinhood_via_claude", "environment": "live",
 "profile_id": "robinhood_live", "account_number": "<as returned>",
 "captured_at": "<now, ISO-8601 with offset>", "retrieved_with": ["get_accounts", "get_portfolio"],
 "as_of": "<portfolio timestamp>", "currency": "USD",
 "equity": "<total equity>", "equity_previous_close": "<equity at prior close>",
 "cash": "<optional>", "buying_power": "<optional>", "options_buying_power": "<optional>"}
```
If the portfolio response has no prior-close equity, **do not import**. TCC needs start-of-day
equity for the percentage limits, and it must not be guessed.

### B. Positions → `import_positions`
Tools: `get_option_positions` (`nonzero=true`), `get_option_instruments` (strike, expiration,
type), `get_option_quotes` (marks), and optionally `get_equity_positions`.
Each leg:
```json
{"instrument_type": "option", "underlying": "SPX", "option_root": "SPXW", "expiration": "YYYY-MM-DD",
 "strike": "6600", "right": "put", "side": "short", "quantity": "1",
 "average_open_price_per_share": "1.20", "mark_price_per_share": "0.85", "multiplier": 100}
```
**Robinhood option `average_price` is per contract. Divide it by `trade_value_multiplier`
(100).** Leave `mark_price_per_share` out if there is no quote: TCC then treats unrealized P/L
as unknown and fails closed.

### C. Orders → `import_orders`
Tools: `get_option_orders` (with the account number) and `get_option_instruments` (to resolve
each leg's strike, expiration and type). Each order:
```json
{"broker_order_ref": "<order id>", "created_at": "...", "updated_at": "...", "state": "filled",
 "order_type": "limit", "time_in_force": "gfd", "direction": "credit", "quantity": "1",
 "processed_quantity": "1", "limit_price": "0.30", "average_net_fill_price": "0.30",
 "legs": [{"side": "sell", "position_effect": "open", "option_root": "SPXW", "underlying": "SPX",
           "expiration": "YYYY-MM-DD", "strike": "6600", "right": "put", "ratio_quantity": 1}, ...]}
```
Filled orders are reconciled into the journal automatically:
- all-open fills open a trade;
- matching all-close fills close it;
- rolls, partial closes and unmatched closes are flagged for review.

### D. Economic calendar → `import_economic_events`
Tool: `bigdata_events_calendar` with `{"calendar_type": "economic_calendar", "countries": ["US"],
"impacts": ["HIGH"], "start_date": today, "end_date": today + 45 days}`.
Build the payload with `tcc.bridge.mappers.bigdata_calendar_to_import(...)`, passing **exactly**
the filters you used. TCC derives coverage from the query. It classifies events itself and
stores consensus, prior and actual values.

## Cadence
| Data | When |
|---|---|
| Account + positions | before evaluating a trade, and every 5–10 min while trading (snapshots older than 15 min fail the risk check) |
| Orders | after placing or closing trades at Robinhood |
| Economic calendar | daily (coverage older than 36 h fails the risk check) |

## Verifying
- `bridge_status` tool, or `GET /api/bridge/v1/status`: recent imports and warnings.
- The **Account & Bridge** panel shows snapshot age, grouped positions and reconciliation.
- Rejected imports return HTTP 422 with reasons, and each is recorded in `audit_log` without
  its payload.
