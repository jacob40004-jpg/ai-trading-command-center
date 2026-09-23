# ADR 0003: Deterministic risk engine, independent of AI

Status: accepted (2026-09-23)

## Decision
* `tcc.risk.engine.evaluate(proposal, account, market, policy) -> RiskDecision` is a pure
  function: no I/O, no clock, no randomness, no LLM. Same inputs → identical decision,
  including a decision id derived from the SHA-256 of the inputs.
* Money is `Decimal`. Rules fail closed (unknown max loss → reject).
* v1 rules: kill switch, account sanity, allowed underlyings/strategies, structure validity
  (defined risk, correct strike ordering, credit < width), expiration, max risk per trade
  (% equity), max daily loss (including the new trade's max loss), max open positions,
  no averaging down (across correlated underlyings: SPX/SPY/XSP), revenge-trading cooldown
  and consecutive-loss stop, event blackouts (window + "don't hold through"), calendar
  coverage, market-data freshness.
* Policies are versioned YAML (`config/risk_policies/*.yaml`) fingerprinted with SHA-256.
  The database records each `(policy_id, version)`; the app refuses to start if a known
  version's contents change. Loosening a limit requires a new version.
* Callers submit only *what* is proposed. The server assembles clock, account, market
  snapshot, events and calendar coverage (`tcc.app.risk_service`). Proposal models forbid
  extra fields, so no caller (human or agent) can inject "approved", overrides, or its own
  risk numbers. There is no override API.
* Every decision is stored in the append-only `risk_decisions` table (DB triggers refuse
  UPDATE/DELETE/TRUNCATE) together with the proposal and an audit-log entry.

## Consequences
AI agents (Phase 5) will call the same `RiskService.submit` with `ProposalOrigin.AGENT`.
An agent can propose; only the engine can approve.
