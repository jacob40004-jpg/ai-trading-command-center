# ADR 0001: Modular monolith, Python backend, TypeScript frontend

Status: accepted (2026-09-23)

## Context
A single-user trading command center that needs quantitative libraries (options math,
backtesting), an LLM agent layer, a deterministic risk engine, and a rich browser UI.

## Decision
* One backend codebase (`backend/`, Python 3.11+, FastAPI, Pydantic v2, SQLAlchemy 2 async,
  Alembic) organised as strict modules: `domain`, `analytics`, `risk`, `providers`, `gateway`,
  `db`, `ingest`, `app`, `api`, `privacy`.
* Module boundaries are enforced by `import-linter` contracts (see `backend/pyproject.toml`):
  the risk engine, domain and analytics cannot import I/O, database, API or MCP code.
* A separate TypeScript frontend (`frontend/`, Vite + React) talks to the API over REST
  and a WebSocket.
* Services can be split out later along these module seams (e.g. a separate execution
  service) without rewriting the core.

## Consequences
+ Python quant ecosystem; one deployable; fast iteration.
+ Architecture rules are tested, not just documented.
− Python and TypeScript types are kept in sync by hand for now (`frontend/src/api/types.ts`).
  Follow-up: typed response models + generated client.
