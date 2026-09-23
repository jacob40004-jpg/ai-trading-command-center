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

## What works today (milestone 1)

| Area | Details |
|---|---|
| Market data | SPX, SPY, VIX, QQQ, IWM quotes; SPX/SPY option chains (IV, greeks, OI, volume) for the next 8 expiries; 1-minute session bars; 5 years of daily bars. Source: Cboe delayed feed (free, ~15 min delay). |
| Options analytics | ATM IV, expected move (ATM straddle and 1σ from IV), 25Δ skew, put/call OI and volume ratios, term structure. A Black-Scholes-Merton pricer, Greeks and IV solver are included and property-tested. |
| Macro | FOMC dates (federalreserve.gov) and Treasury yields (FRED). CPI, PPI, NFP and PCE dates come from a manual file, because BLS blocks automated access. Missing coverage is flagged. |
| Risk engine v1 | 1% max risk per trade, 2% max daily loss, max 3 open positions, no averaging down (SPX/SPY/XSP treated as one exposure group), loss cooldown and consecutive-loss stop, event blackouts, structure validation, data-freshness check, position sizing. |
| Workstation UI | Dockable dark panels: Market Watch, SPX/SPY chart with expected-move band, Options Chain (click to build), Term Structure, Risk Console (builder, payoff and verdict), Risk Policy, Decision Log, Macro, System. |
| Audit | Proposals and decisions are stored append-only, with policy fingerprint and input hash. |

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

* **Risk policy:** `config/risk_policies/default.v1.yaml`. To change a limit, copy the file
  to `default.v2.yaml`, bump `version`, and set `TCC_RISK_POLICY_FILE`. Editing a loaded
  version is refused at startup.
* **Account profile:** `config/profiles/dev.yaml`, which holds equity, today's P/L, open
  positions and closed trades.
* **Economic calendar:** `config/calendars/manual_events.yaml`. Add CPI, PPI, NFP and PCE
  release times from the BLS and BEA schedules, and declare `covers:` for the types you
  maintain.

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
