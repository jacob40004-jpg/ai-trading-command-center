# Architecture

```
┌──────────────────────── Frontend workstation (Vite + React, 127.0.0.1:5173) ───────────────────────┐
│ Market Watch · SPX/SPY chart (+expected-move band) · Options Chain · Term Structure · Risk Console │
│ Vol Analytics · AI Agents · Journal · Account & Bridge · Risk Policy · Decision Log · Macro · System│
└──────────────── REST /api/*  +  WebSocket /ws/stream  (proxied to 127.0.0.1:8000) ─────────────────┘
                                             │
┌────────────────────────────── FastAPI (tcc.api) ─────────────────────────────────────────────────┐
│ routes: system · market · options · macro · risk · stream        (GET + one POST: risk/evaluate)  │
├──────────────────────── application services (tcc.app) ──────────────────────────────────────────┤
│ RiskService.submit(): assembles clock/account/market/events server-side → risk engine → persist  │
│ OptionsAnalyticsService (stored inputs → labeled Metrics, IV history) · JournalService (FIFO)     │
│ AgentOrchestrator: evidence pack → specialists → strategist → RiskService.submit → explanation    │
├────────────────┬───────────────────┬────────────────────────┬────────────────────────────────────┤
│ tcc.ingest     │ tcc.analytics     │ tcc.risk (PURE)        │ tcc.gateway (only MCP importer)     │
│ scheduled jobs │ BSM greeks / IV,  │ policy (versioned),    │ ReadOnlyMcpGateway: allowlist +     │
│ → repo → hub   │ expected move,    │ rules, engine, sizing  │ write-verb denylist, audited        │
│                │ term, skew, P/C   │ no I/O, no clock, no AI│                                     │
├────────────────┴───────────────────┴────────────────────────┴────────────────────────────────────┤
│ tcc.providers: Cboe delayed · FRED · Fed FOMC · manual calendar · Alpha Vantage · (Robinhood gw) │
│ tcc.bridge (INBOUND, data-only): import_account_snapshot · import_positions · import_orders ·     │
│            import_economic_events  ← local Claude Code session using read-only connector tools    │
│ tcc.accounts: profiles (development | live) · snapshot account provider · position grouping      │
│ tcc.journal: trades · order reconciliation · analytics · engine-replay rule violations           │
│ tcc.agents (advisory): strict schemas, evidence ids, validator, LLM port + Anthropic adapter       │
│ tcc.autonomy: stages A–E, signed approvals, ExecutionPort (INTERFACES ONLY, stage = A)            │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│ tcc.db: PostgreSQL 16 (+TimescaleDB when available). Append-only: risk_decisions, audit_log,      │
│         risk_policies.                                                                            │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

## Deterministic code vs AI

| Deterministic (tested; authoritative) | AI (advisory; Stage B, ADR 0010) |
|---|---|
| Greeks, IV (Black-76 on the parity forward), expected move, skew, term structure, IV rank, HV, GEX estimate (ADR 0009) | Interpreting regime and narrative |
| Strategy structure validation, max loss/profit, breakevens | Confluence / conflict between signals |
| Every risk rule and the verdict; position sizing | Candidate trade proposals + rationale |
| Event blackouts, data freshness | News relevance and impact |
| Journal statistics, rule-violation detection | Journal reflection, research hypotheses |

AI output is never an approval. Agents cite fact ids from an evidence pack instead of producing
numbers. A proposal's economics are recomputed and must match. It then goes through the same
`RiskService.submit` as a human's proposal, and only the engine's `RiskDecision` can say
"approved". Stage B is enabled (ADR 0010): proposals are `PROPOSAL_ONLY` and submitted once.

## Connector bridge (ADR 0007)
```
Claude Code (your computer) ──read-only tools──> claude.ai connectors (Robinhood, Bigdata.com)
        │ typed snapshot + list of tools used
        ▼
tcc-bridge MCP (stdio, 5 tools, loopback only) ──HTTP + X-TCC-Bridge-Token──> /api/bridge/v1/import_*
        ▼
validate (strict schema, allowlisted tools, profile/env, timestamps) → mask account → store (append-only)
        → orders reconciled into journal → calendar coverage for fail-safe blackouts
```
Nothing flows the other way. TCC holds no broker credentials and has no execution path.

## Key invariants (enforced by tests)
1. No broker write tool is reachable (tests/unit/test_broker_read_only.py).
2. Risk/domain/analytics import no I/O (import-linter).
3. Proposals cannot carry verdicts, overrides, account or market context (422).
4. Decisions, audit log and policy versions are append-only (DB triggers).
5. A loaded policy version cannot change without a version bump.
6. Every datum has provenance; freshness is judged by `as_of`.
7. The exact HTTP route manifest is approved in a test. No execution verbs, no PUT/PATCH/DELETE.
8. The bridge rejects write tools, development profiles, environment mismatches and malicious
   text, and never stores raw account numbers.
9. Missing or stale calendar coverage rejects proposals. Stale broker snapshots reject.
   Unknown P/L fails closed.
10. `CURRENT_STAGE == PROPOSALS` (Stage B, PROPOSAL_ONLY), and no `ExecutionPort`
    implementation exists.
11. Agents get one tool (their output schema), cannot import broker, DB or engine internals, and
    their outputs are rejected on any schema or evidence violation (ADR 0010).
12. Analytics values carry kind and status; unavailable or insufficient values carry no number
    (ADR 0009).

## Request flow: evaluating a proposal
1. UI builds legs from the chain snapshot; mid credit is a display estimate.
2. `POST /api/risk/evaluate {structure, rationale, chain_snapshot_id}`.
3. Server loads the snapshot (as-of + quality), events around the position's life,
   calendar coverage, account state (dev profile), and the active policy.
4. `evaluate()` → `RiskDecision` (per-rule PASS/WARN/FAIL/SKIPPED, metrics, sizing).
5. Proposal + decision + audit entry persisted; decision returned and shown.
