# Architecture

```
┌──────────────────────── Frontend workstation (Vite + React, 127.0.0.1:5173) ───────────────────────┐
│ Market Watch · SPX/SPY chart (+expected-move band) · Options Chain · Term Structure · Risk Console │
│ Risk Policy · Decision Log · Macro calendar + yields · System health        (dockable, dark theme) │
└──────────────── REST /api/*  +  WebSocket /ws/stream  (proxied to 127.0.0.1:8000) ─────────────────┘
                                             │
┌────────────────────────────── FastAPI (tcc.api) ─────────────────────────────────────────────────┐
│ routes: system · market · options · macro · risk · stream        (GET + one POST: risk/evaluate)  │
├──────────────────────── application services (tcc.app) ──────────────────────────────────────────┤
│ RiskService.submit(): assembles clock/account/market/events server-side → risk engine → persist  │
├────────────────┬───────────────────┬────────────────────────┬────────────────────────────────────┤
│ tcc.ingest     │ tcc.analytics     │ tcc.risk (PURE)        │ tcc.gateway (only MCP importer)     │
│ scheduled jobs │ BSM greeks / IV,  │ policy (versioned),    │ ReadOnlyMcpGateway: allowlist +     │
│ → repo → hub   │ expected move,    │ rules, engine, sizing  │ write-verb denylist, audited        │
│                │ term, skew, P/C   │ no I/O, no clock, no AI│                                     │
├────────────────┴───────────────────┴────────────────────────┴────────────────────────────────────┤
│ tcc.providers: Cboe delayed · FRED · Fed FOMC · manual calendar · dev account · Alpha Vantage ·   │
│                Robinhood (via gateway)          — all behind protocols in providers/base.py       │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│ tcc.db: PostgreSQL 16 (+TimescaleDB when available). Append-only: risk_decisions, audit_log,      │
│         risk_policies.                                                                            │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

## Deterministic code vs AI

| Deterministic (tested; authoritative) | AI (advisory; Phase 5+) |
|---|---|
| Greeks, IV, expected move, skew, term structure, P/C ratios, GEX (Phase 3) | Interpreting regime and narrative |
| Strategy structure validation, max loss/profit, breakevens | Confluence / conflict between signals |
| Every risk rule and the verdict; position sizing | Candidate trade proposals + rationale |
| Event blackouts, data freshness | News relevance and impact |
| Journal statistics, rule-violation detection | Journal reflection, research hypotheses |

AI output is never an approval. Agents will submit proposals through the same
`RiskService` as a human; only the engine's `RiskDecision` can say "approved".

## Key invariants (enforced by tests)
1. No broker write tool is reachable (tests/unit/test_broker_read_only.py).
2. Risk/domain/analytics import no I/O (import-linter).
3. Proposals cannot carry verdicts, overrides, account or market context (422).
4. Decisions, audit log and policy versions are append-only (DB triggers).
5. A loaded policy version cannot change without a version bump.
6. Every datum has provenance; freshness is judged by `as_of`.

## Request flow: evaluating a proposal
1. UI builds legs from the chain snapshot; mid credit is a display estimate.
2. `POST /api/risk/evaluate {structure, rationale, chain_snapshot_id}`.
3. Server loads the snapshot (as-of + quality), events around the position's life,
   calendar coverage, account state (dev profile), and the active policy.
4. `evaluate()` → `RiskDecision` (per-rule PASS/WARN/FAIL/SKIPPED, metrics, sizing).
5. Proposal + decision + audit entry persisted; decision returned and shown.
