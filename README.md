# AI Trading Command Center

A personal trading workstation for SPY/SPX options. It combines market data, options
analytics, a macro calendar and a **deterministic risk engine**, with AI specialist agents to
come later. Everything runs locally and binds to `127.0.0.1`.

> **Safety posture of this build**
> * **No trade execution.** There is no code path that places, cancels or exercises orders.
>   Broker access is read-only through an allowlisting gateway, enforced by tests.
> * **No fabricated data.** Every number carries its source, quality (real-time / delayed /
>   end-of-day / computed) and age. When a source fails, the UI says so.
> * **AI can't approve trades.** Only the deterministic risk engine can approve a
>   proposal, against a versioned, fingerprinted policy.

## What works today (milestones 1–3)

| Area | Details |
|---|---|
| Market data | SPX, SPY, VIX, QQQ, IWM quotes; SPX/SPY option chains (IV, greeks, OI, volume) for the next 8 expiries; 1-minute session bars; 5 years of daily bars. Source: Cboe delayed feed (free, ~15 min delay). |
| Options analytics | ATM IV, expected move (ATM straddle and 1σ from IV), 25Δ skew, put/call OI and volume ratios, term structure. A Black-Scholes-Merton pricer, Greeks and IV solver are included and property-tested. |
| Options Analytics v2 | Labeled values (vendor / internal / estimate / proxy; ok / stale / insufficient history / unavailable). Covers: parity-implied forward, Black-76 internal IV checked against Cboe, 25Δ skew (RR/BF), expected moves (straddle, 1σ, 16Δ range), term structure with forward vols and 30-day constant maturity, IV rank/percentile from stored history (VIX-based, labeled), historical volatility, and a GEX estimate. See ADR 0009. |
| Macro | FOMC dates (federalreserve.gov) and Treasury yields (FRED). CPI, PPI, NFP, PCE and FOMC come from Bigdata.com through the bridge, with consensus and prior values. **Missing or stale calendar coverage rejects proposals (fail-safe).** |
| Risk engine v1.1 | 1% max risk per trade, 2% max daily loss, max 3 open positions, no averaging down (SPX/SPY/XSP treated as one exposure group), loss cooldown and consecutive-loss stop, event blackouts (fail-safe calendar), structure validation, market- and account-data freshness, position sizing. Policy v2: every field explicit and fingerprinted. |
| Workstation UI | Dockable dark panels: Market Watch, SPX/SPY chart with expected-move band, Options Chain (click to build), Term Structure, Risk Console (builder, payoff and verdict), Risk Policy, Decision Log, Macro, System. |
| Audit | Proposals and decisions are stored append-only, with policy fingerprint and input hash. |
| Real account sync | The first real read-only Robinhood sync was validated against the broker's own P/L. The journal reproduces Robinhood's FIFO realized P/L exactly, and today's P/L is computed from broker components (ADR 0008). |
| Connector bridge | A data-only, inbound bridge: a local Claude Code session imports read-only Robinhood account snapshots, positions and orders, plus the Bigdata.com economic calendar (CPI/PPI/NFP/PCE/FOMC with consensus and prior). Payloads are strictly validated, account numbers are masked, and every import is audited. See ADR 0007 and `docs/bridge/claude-bridge-runbook.md`. |
| Trade journal | Manual (development) and broker-synced (live) trades, with entry and exit market context, order reconciliation, analytics (win rate, expectancy, profit factor, drawdown; by strategy, DTE and underlying) and rule-violation tracking by replaying the risk engine. |
| Accounts | Development and live profiles are strictly separated. The risk engine can evaluate against the $10k dev profile or the bridge-synced live account, and live evaluation requires a fresh snapshot. |
| AI agents (Stage B, gated) | Specialists (options, technical, macro, news, regime, risk explanation) and a strategist. Agents use strict schemas and cite evidence by fact id; invalid output is rejected. A proposal becomes a decision only through the risk engine. Includes token and cost budgets, caching, and run and prompt versioning. Stage B is enabled: proposals are PROPOSAL_ONLY, a human executes them outside TCC (ADR 0010), and agents need `TCC_ANTHROPIC_API_KEY`. |
| Autonomy roadmap | Stages A–E are designed: signed time-limited approvals, an isolated-executor contract and idempotent order ids. **The current stage is B (AI proposals, PROPOSAL_ONLY), and nothing implements execution.** |

The initial account profile is a **$10,000 development profile** (`config/profiles/dev.yaml`),
labelled `DEV PROFILE` everywhere. It is not a live account.

## Quick start (your machine)

Prerequisites: Docker, [uv](https://docs.astral.sh/uv/), Node 22+ and pnpm.

```bash
make setup     # backend + frontend dependencies
make db-up     # PostgreSQL 16 + TimescaleDB on 127.0.0.1:5432
make migrate   # create schema
make api       # API + ingestion on http://127.0.0.1:8000   (terminal 1)
make web       # workstation on http://127.0.0.1:5173       (terminal 2)
```

No API keys are needed. Optional keys go in `.env` (copy `.env.example`), which git ignores.
Checks: `make check` runs lint, types, architecture contracts and tests. Backend integration
tests need the database.

## Configuration

* **Risk policy:** `config/risk_policies/default.v2.yaml`. To change a limit, copy the file
  to `default.v3.yaml`, bump `version`, and set `TCC_RISK_POLICY_FILE`. Editing a loaded
  version is refused at startup.
* **Account profiles:** `config/profiles/dev.yaml` (static $10k development profile) and
  `robinhood_live.yaml` (filled only by bridge imports). `TCC_ACCOUNT_PROFILE` selects which one
  the risk engine uses.
* **Bridge:** set `TCC_BRIDGE_TOKEN` and `TCC_ACCOUNT_HASH_SALT`, then follow
  `docs/bridge/claude-bridge-runbook.md`.
* **Economic calendar:** synced from Bigdata.com through the bridge (daily). `config/calendars/manual_events.yaml`
  remains available for extra events. Declare `covers:` only for the types you maintain.

## Layout

```
backend/   Python API: domain · analytics · risk (pure) · providers · gateway (MCP, read-only)
           db · ingest · app · api · privacy       tests/ (unit, integration, real fixtures)
frontend/  Vite + React workstation
config/    risk policies · account profiles · manual calendar
docs/      architecture.md · roadmap.md · adr/
```

See [docs/architecture.md](docs/architecture.md), [docs/roadmap.md](docs/roadmap.md) and the
[ADRs](docs/adr).
