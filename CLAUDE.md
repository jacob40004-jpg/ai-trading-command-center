# CLAUDE.md

Guidance for AI coding sessions working in this repository.

## Non-negotiable invariants
1. **No broker writes.** Never call or wire up Robinhood (or any broker) order, cancel,
   exercise, review/preview or other mutating tools, from code or from a Claude session.
   Don't add names to `ROBINHOOD_READ_ALLOWLIST` without checking they are read-only.
   Never weaken `tests/unit/test_broker_read_only.py`.
2. **No fabricated data.** Don't add mock, simulated or interpolated market data to
   application code paths. On a provider failure, surface the error. Test fixtures must
   be captured real payloads, documented in `backend/tests/fixtures/README.md`.
3. **The risk engine is pure and authoritative.** `tcc.risk` does no I/O and reads no
   clock. Don't add override parameters. Proposals only enter through
   `tcc.app.risk_service.RiskService.submit`.
4. **Policies are versioned.** Never edit a loaded `config/risk_policies/*.vN.yaml`.
   Add a new version instead.
5. **No secrets in the repo.** Keys come from env / `.env` only.
6. **Localhost by default.** Don't bind to non-loopback addresses or relax CORS without
   adding authentication first.
7. **The connector bridge is data-only and inbound.** Never add an import, tool, endpoint or
   code path that sends anything to a broker, and never relay or proxy connector write tools.
   Bridge payloads are untrusted input. Raw account numbers are never stored.
8. **Execution stays disabled.** `tcc.autonomy.stages.CURRENT_STAGE` is `PROPOSALS` (Stage B,
   approved 2026-09-30, ADR 0010): AI proposals are `PROPOSAL_ONLY`, judged once by the engine,
   and executed (if at all) by a human outside TCC. Do not start Stages C–E. Nothing
   may implement `ExecutionPort`. Advancing a stage needs a reviewed change plus a new ADR
   (see ADR 0007). Every new HTTP route must be added to `APPROVED_ROUTES` in
   `tests/integration/test_api.py`.
9. **Agents are advisory.** An agent gets exactly one tool (its output schema). Never give an
   agent broker/MCP tools, never add verdict, approval, policy or limit fields to agent schemas,
   and never let agent output reach the engine except through `RiskService.submit`. Invalid
   outputs are rejected, not repaired. Proposal runs stay gated by the autonomy stage (ADR 0010).
10. **Never mix environments.** An account's environment comes from its profile, never from a
   caller. Development profiles can't receive imports, and journal analytics are per profile.

When running the bridge sync, follow `.claude/skills/tcc-bridge-sync/SKILL.md`: read-only
connector tools only.

## Commands
```bash
cd backend && uv run pytest                 # unit + integration (integration needs Postgres)
cd backend && uv run ruff check src tests migrations && uv run ruff format --check src tests migrations
cd backend && uv run mypy && uv run lint-imports
cd frontend && pnpm typecheck && pnpm lint && pnpm test && pnpm build
make api / make web                         # run locally
```
Integration tests use `TCC_TEST_DATABASE_URL`
(default `postgresql+asyncpg://tcc:tcc@127.0.0.1:5432/tcc_test`).

## Conventions
* Money in the risk and strategy layers is `Decimal`. Analytics use floats.
* All datetimes are timezone-aware. Market-time logic uses `America/New_York`.
* Every datum carries a `Provenance`. Freshness is judged by `as_of`, not fetch time.
* Missing information fails closed. An unknown calendar, stale account or unknown P/L rejects;
  replayed journal checks that lack data are marked *unverifiable*, not violations.
* Bridge schema test inputs may be constructed inline (they validate TCC's own schema).
  Market-data fixtures must be captured real payloads.
* New data vendor = a new adapter implementing a protocol in `tcc/providers/base.py`.
* Robinhood bridge payloads are built with `tcc.bridge.mappers` (validated against real payloads,
  ADR 0008), never by hand. Journal trades are FIFO position lifecycles (`tcc.journal.lifecycle`).
* Record important decisions as an ADR in `docs/adr/`.
