# ADR 0005: PostgreSQL 16 + TimescaleDB (optional) + append-only audit tables

Status: accepted (2026-09-23)

* PostgreSQL is the system of record. Time-series tables (`quote_snapshots`,
  `option_quotes`, `bars`) have composite keys including their time column and become
  Timescale hypertables when the extension exists (docker-compose image
  `timescale/timescaledb-ha:pg16`, which also ships pgvector for later news/journal search).
  Plain PostgreSQL works too (CI, minimal installs).
* `risk_decisions`, `audit_log`, `risk_policies` are append-only via triggers.
* Unchanged snapshots (same provider `as_of`) are not re-stored.
* Large historical options datasets (Phase 7) will live in Parquet queried with DuckDB,
  not in Postgres.
* Migrations: Alembic, hand-reviewed; never edit an applied migration.
