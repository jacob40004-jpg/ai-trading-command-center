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
**Build the payloads with the mappers in `tcc.bridge.mappers`, not by hand.** They were validated
against the first real sync (ADR 0008) and refuse to guess. Bridge schema version: **2**.

### A. Account snapshot → `import_account_snapshot`
Tools: `get_accounts` (to confirm the account the user named), `get_portfolio`, and
`get_realized_pnl` (`span="day"`), all with the account number **you** were given.
`robinhood_account_snapshot(portfolio, realized_pnl, account_number=..., captured_at=...)`.
* `equity` = `total_value`. Robinhood reports no prior-close equity, and none is sent.
* `realized_pnl_today` comes from today's New York bucket. If it's missing, the field is omitted and
  TCC refuses live evaluation (today's P/L unknown).

### B. Positions → `import_positions`
Tools: `get_option_positions` (`nonzero=true`), `get_option_instruments` (`ids` = the positions'
`option_id`s), `get_option_quotes` (same ids).
`robinhood_positions(positions, instruments, quotes, account_number=..., captured_at=...)`.
* Robinhood `average_price` is **per contract and negative for short legs**. The mapper uses
  abs(average_price) / multiplier.
* It sends each leg's mark, official prior close (not when `interpolated`), and intraday quantity
  and open price. These let TCC compute today's P/L.
* Legs without a quote carry no mark, so their P/L is unknown and fails closed.

### C. Orders → `import_orders`
Tool: `get_option_orders` (all pages; merge `orders` arrays).
`robinhood_orders(orders, account_number=..., captured_at=...)`.
* Legs already include strike, expiration and type.
* The fill price is `processed_premium / (processed_quantity × 100)`, and `filled_at` is the
  last execution time.
* Filled orders, **and cancelled orders with partial fills**, are reconciled into position
  lifecycles:
  - opening orders into the same structure are scale-ins;
  - closing orders reduce the position FIFO, as Robinhood does;
  - rolls and unmatched closes are flagged for review.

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
