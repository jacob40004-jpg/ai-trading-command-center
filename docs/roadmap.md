# Roadmap

| Phase | Scope | Status |
|---|---|---|
| 0 | Repo, tooling, CI, docker-compose, config/secrets, ADRs | **done** |
| 0.5 | Thin real-data slice: Cboe/FRED/Fed → Postgres → API → workstation UI | **done** |
| 2a | Risk engine v1 (pure, versioned policy, property tests) + evaluation API + decision log | **done** |
| 1b | Robinhood backend connectivity (read-only gateway is built; needs reachable URL/auth) | blocked on access |
| 2b | Trading journal: schema, entry/exit capture, context snapshots (VIX, IV, regime), import from Robinhood order history, rule-violation tagging | next |
| 2c | Account state from broker positions → risk engine (replaces dev profile when available) | next |
| 3 | Options analytics v2: forward from put-call parity, own IV/greeks surface, IV rank/percentile (needs stored history), GEX estimate (labelled), SPX/SPY skew curves, 0DTE-specific metrics | |
| 3b | Risk engine v1.1: price-vs-market sanity check, strikes must exist in snapshot, liquidity (bid/ask width, OI) rules, per-underlying exposure | |
| 4 | Workstation v2: regime panel, vol surface (3D), journal views, layouts, market-holiday calendar | |
| 5 | AI agents (market, technical, options, macro, news, risk-explainer, journal, quant, trade-plan) + orchestrator; structured outputs citing snapshot ids; proposals only via RiskService | |
| 6 | News/macro intelligence: Bigdata.com / Alpha Vantage news, EDGAR, Fed speakers, economic calendar provider | |
| 7 | Backtesting: historical options data (purchase decision deferred), event-driven backtester, costs/slippage, walk-forward | |
| 8 | Shadow/paper trading: log what the system would do, score vs outcomes | |
| 9 | Gated execution — only by explicit decision, new ADR, separate service | not planned |
