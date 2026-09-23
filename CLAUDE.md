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
* New data vendor = a new adapter implementing a protocol in `tcc/providers/base.py`.
* Record important decisions as an ADR in `docs/adr/`.
