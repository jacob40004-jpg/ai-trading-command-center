# ADR 0008: Mapping corrections from the first real Robinhood sync

Status: accepted (2026-09-23). Amends ADR 0007 (bridge schema v2).

## Context
The first real, read-only sync of the pinned live account (****7891) was compared against
the broker's own figures. The account had 3 open SPY credit spreads, 38 option orders since
2026-09-18 and realized P/L of −628 / +51 / +176 on 9/21, 9/22 and 9/23. Only read-only tools
were used: `get_accounts`, `get_portfolio`, `get_option_positions`, `get_option_instruments`,
`get_option_quotes`, `get_option_orders`, `get_realized_pnl` and `get_pnl_trade_history`.

## Findings → decisions

| Finding in real payloads | Pre-sync assumption | Decision |
|---|---|---|
| `get_portfolio` has **no prior-close equity** and no timestamp | the bridge sends `equity_previous_close` | Now optional. Today's P/L is computed by TCC (`tcc.accounts.pnl`): the broker's realized P/L for today, plus each open leg's change (overnight quantity against the official prior close, intraday quantity against the intraday open price). Start-of-day equity = equity − that. Any missing input → P/L unknown → live evaluation refused (HTTP 409). `as_of` = capture time. |
| Option `average_price` is per contract and **negative for short legs** (`-96.0000`) | divide by 100 | Use abs(average_price) / `trade_value_multiplier`. Negative prices are still rejected by the schema. |
| Averages carry 4 decimals per contract, e.g. `105.6667` → 1.056667 per share | 4 decimals per share | Prices are stored with 6 decimals. |
| Positions have no strike or right | — | These come from `get_option_instruments` (the mapper refuses to guess). |
| Quotes have nanosecond timestamps and an official prior close (`close`, with an `interpolated` flag) | — | Timestamps are truncated to microseconds. The prior close is used only when not interpolated. Positions `as_of` = oldest quote time. |
| Orders: `processed_premium` in dollars, per-leg executions, `placed_agent`; a **cancelled order with a partial fill** | `average_net_fill_price` sent directly; only `filled` orders count | Fill price = processed_premium / (qty × multiplier). `filled_at` = last execution. `placed_by` is kept. Terminal orders with fills are reconciled; live orders wait. |
| Traders **scale in and out**: 4 opening orders into one spread, and closes of 1 + 7 | one open order ↔ one close order; partial closes flagged for review | A journal trade is a **position lifecycle** with FIFO lots and a fill history (`tcc.journal.lifecycle`). |
| Robinhood realizes P/L **FIFO** (1 closed @0.95 against the first 0.20 lot = −75) | average cost | FIFO lots. Replaying the real history reproduces every broker per-close figure and daily total exactly (unit + integration tests). |
| Adds at higher credits to a losing credit spread | not detected (adds were reviews) | A `no_averaging_down` **violation** from fill analysis: the add's fill price is the market price of the same structure, so the existing position's loss is proven. |

## Consequences
+ The live account is evaluated against real data. The risk engine uses the computed
  start-of-day equity (1052.40 at the sync), so the per-trade limit is $10.52 and every current
  spread shape is rejected. The $10k policy is **not** changed to make them fit.
+ The journal matches the broker: −$401 net over 7 closed trades (the broker's week total), and
  3 open lifecycles that match the 3 open positions.
+ Real-payload fixtures and tests now guard the mapping (`tests/fixtures/robinhood/`).
− **Basis caveat:** the broker's realized figure is measured against cost basis, so for a
  position opened before today and closed today it includes earlier days' P/L. Replacing it with
  the exact change since the prior close needs prior closes for the legs closed today (a later
  improvement).
− The portfolio total and the quotes are fetched a few seconds apart, so computed
  start-of-day equity moved by $2.50 between two syncs.
− Expired positions (no closing order) still need review. None were in this history.
- The journal replay uses the same-day account snapshot's equity when the broker gives no
  prior close. That is the more lenient basis, so it avoids false positives.
