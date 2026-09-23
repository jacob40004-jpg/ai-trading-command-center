.PHONY: setup db-up db-down migrate api web check test lint fmt

setup:            ## install backend + frontend dependencies
	cd backend && uv sync
	cd frontend && pnpm install

db-up:            ## start PostgreSQL/TimescaleDB (localhost only)
	docker compose up -d db

db-down:
	docker compose down

migrate:          ## apply database migrations
	cd backend && uv run alembic upgrade head

api:              ## run the API on 127.0.0.1:8000 (starts ingestion)
	cd backend && uv run tcc serve

web:              ## run the workstation UI on 127.0.0.1:5173
	cd frontend && pnpm dev

lint:             ## all static checks
	cd backend && uv run ruff check src tests migrations && uv run ruff format --check src tests migrations
	cd backend && uv run mypy && uv run lint-imports
	cd frontend && pnpm typecheck && pnpm lint

test:             ## all tests (backend integration tests need the database)
	cd backend && uv run pytest
	cd frontend && pnpm test

check: lint test  ## what CI runs

fmt:
	cd backend && uv run ruff format src tests migrations && uv run ruff check --fix src tests migrations
