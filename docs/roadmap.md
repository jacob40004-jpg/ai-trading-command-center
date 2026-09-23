# Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Repo, tooling, CI, docker-compose, config/secrets, ADRs | **done** |
| 0.5 | Thin real-data slice: Cboe/FRED/Fed → Postgres → API → workstation UI | **done** |
| 2a | Risk engine v1 (pure, versioned policy, property tests) + evaluation API + decision log | **done** |
| 1b | Robinhood connectivity via the **data-only Claude bridge** (ADR 0007); backend-direct remains blocked (no public endpoint) | **done** (bridge) |
| 2b | Trading journal: trades, legs, entry/exit context, manual + broker-synced trades | **done** |
| 2c | Real account read-only snapshots → risk engine (`robinhood_live` profile, freshness-checked) | **done** |
| 2d | Position synchronization (strategy grouping, reconciliation vs journal) | **done** |
| 2e | Order-history synchronization (filled orders → journal open/close, review flags) | **done** |
| 2f | Economic-calendar synchronization (Bigdata.com via bridge; fail-safe coverage, consensus/prior) | **done** |
| 2g | Journal analytics (win rate, expectancy, PF, drawdown, by strategy/DTE/underlying) | **done** |
| 2h | Rule-violation tracking (engine replay at entry; process findings; unverifiable ≠ violation) | **done** |
| 2i | Autonomy interfaces (stages A–E, signed approvals, ExecutionPort contract) — design only | **done** |
| 3 | Options analytics v2: forward from put-call parity, own IV/greeks, IV rank, IV percentile (stored history), improved expected move, skew curves, term structure, GEX estimate (labelled) | **next** |
| 3b | Risk engine v1.1: price-vs-market sanity check, strikes must exist in snapshot, liquidity (bid/ask width, OI) rules, per-underlying exposure | |
| 4 | Workstation v2: regime panel, vol surface (3D), journal views, layouts, market-holiday calendar | |
| 5 | AI agents (market, technical, options, macro, news, risk-explainer, journal, quant, trade-plan) + orchestrator; structured outputs citing snapshot ids; proposals only via RiskService | |
| 6 | News/macro intelligence: Bigdata.com / Alpha Vantage news, EDGAR, Fed speakers, economic calendar provider | |
| 7 | Backtesting: historical options data (purchase decision deferred), event-driven backtester, costs/slippage, walk-forward | |
| 8 | Stage C shadow trading: record engine-approved agent proposals as hypothetical trades | designed |
| 9 | Stage D gated execution: preview + explicit confirmation, isolated executor, signed approvals | designed, not built |
| 10 | Stage E autonomous execution under hard limits | designed, not built |

## Milestone 3 (2026-09-23)
* First real Robinhood sync validated. Mapping corrected: schema v2, FIFO position lifecycles,
  and day P/L from components (ADR 0008).
* Options Analytics v2 (dev items 8–14): IV history, IV rank and percentile, improved expected
  move, 25Δ skew, term structure, GEX estimate, HV context, vendor-vs-internal comparison, and
  data-quality labels (ADR 0009).
* Stage B agent architecture: advisory and proposal-only; proposal runs gated until the stage is advanced (ADR 0010).
