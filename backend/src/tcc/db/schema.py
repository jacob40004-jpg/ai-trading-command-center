"""Database schema (SQLAlchemy Core).

Time-series tables use composite primary keys that include their time column so they can
become TimescaleDB hypertables when the extension is available (see migration 0001).
``risk_decisions`` and ``audit_log`` are append-only (enforced by database triggers).
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    Column,
    Date,
    DateTime,
    Double,
    ForeignKey,
    Identity,
    Index,
    Integer,
    MetaData,
    Numeric,
    PrimaryKeyConstraint,
    String,
    Table,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID

metadata = MetaData(
    naming_convention={
        "ix": "ix_%(column_0_label)s",
        "uq": "uq_%(table_name)s_%(column_0_name)s",
        "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
        "pk": "pk_%(table_name)s",
    }
)


def _provenance_columns() -> list[Column[Any]]:
    return [
        Column("source", String(64), nullable=False),
        Column("quality", String(16), nullable=False),
        Column("fetched_at", DateTime(timezone=True), nullable=False),
        Column("as_of", DateTime(timezone=True)),
        Column("delay_seconds", Integer),
    ]


quote_snapshots = Table(
    "quote_snapshots",
    metadata,
    Column("id", BigInteger, Identity(), nullable=False),
    Column("symbol", String(16), nullable=False),
    Column("instrument_type", String(16), nullable=False),
    Column("last", Double),
    Column("bid", Double),
    Column("ask", Double),
    Column("open", Double),
    Column("high", Double),
    Column("low", Double),
    Column("prev_close", Double),
    Column("change", Double),
    Column("change_pct", Double),
    Column("volume", Double),
    Column("iv30", Double),
    Column("last_trade_at", DateTime(timezone=True)),
    *_provenance_columns(),
    PrimaryKeyConstraint("id", "fetched_at"),  # includes time column for hypertables
    Index("ix_quote_snapshots_symbol_fetched", "symbol", "fetched_at"),
)

option_chain_snapshots = Table(
    "option_chain_snapshots",
    metadata,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("underlying", String(16), nullable=False),
    Column("underlying_price", Double, nullable=False),
    Column("n_quotes", Integer, nullable=False),
    Column("notes", Text),
    *_provenance_columns(),
    Index("ix_chain_snapshots_underlying_fetched", "underlying", "fetched_at"),
)

option_quotes = Table(
    "option_quotes",
    metadata,
    Column(
        "snapshot_id",
        UUID(as_uuid=True),
        ForeignKey("option_chain_snapshots.id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("occ_symbol", String(32), primary_key=True),
    Column("fetched_at", DateTime(timezone=True), primary_key=True),
    Column("underlying", String(16), nullable=False),
    Column("root", String(8), nullable=False),
    Column("expiration", Date, nullable=False),
    Column("strike", Numeric(12, 3), nullable=False),
    Column("option_right", String(4), nullable=False),
    Column("bid", Double),
    Column("ask", Double),
    Column("last", Double),
    Column("volume", Double),
    Column("open_interest", Double),
    Column("iv", Double),
    Column("delta", Double),
    Column("gamma", Double),
    Column("theta", Double),
    Column("vega", Double),
    Index("ix_option_quotes_contract", "underlying", "expiration", "strike", "option_right"),
)

bars = Table(
    "bars",
    metadata,
    Column("symbol", String(16), primary_key=True),
    Column("timeframe", String(8), primary_key=True),
    Column("ts", DateTime(timezone=True), primary_key=True),
    Column("source", String(64), primary_key=True),
    Column("open", Double),
    Column("high", Double, nullable=False),
    Column("low", Double, nullable=False),
    Column("close", Double, nullable=False),
    Column("volume", Double),
)

economic_series = Table(
    "economic_series",
    metadata,
    Column("series_id", String(32), primary_key=True),
    Column("date", Date, primary_key=True),
    Column("source", String(64), primary_key=True),
    Column("value", Double, nullable=False),
)

economic_events = Table(
    "economic_events",
    metadata,
    Column("id", BigInteger, Identity(), primary_key=True),
    Column("event_type", String(32), nullable=False),
    Column("name", Text, nullable=False),
    Column("scheduled_at", DateTime(timezone=True), nullable=False),
    Column("importance", String(8), nullable=False),
    Column("source", String(64), nullable=False),
    UniqueConstraint("source", "event_type", "scheduled_at", name="uq_economic_events_source_type_time"),
)

risk_policies = Table(
    "risk_policies",
    metadata,
    Column("policy_id", String(64), primary_key=True),
    Column("version", Integer, primary_key=True),
    Column("fingerprint", String(64), nullable=False),
    Column("body", JSONB, nullable=False),
    Column("first_loaded_at", DateTime(timezone=True), nullable=False),
)

trade_proposals = Table(
    "trade_proposals",
    metadata,
    Column("proposal_id", UUID(as_uuid=True), primary_key=True),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("origin", String(16), nullable=False),
    Column("origin_detail", Text),
    Column("underlying", String(16), nullable=False),
    Column("strategy_type", String(32), nullable=False),
    Column("structure", JSONB, nullable=False),
    Column("rationale", Text, nullable=False, server_default=""),
    Column(
        "chain_snapshot_id", UUID(as_uuid=True), ForeignKey("option_chain_snapshots.id", ondelete="SET NULL")
    ),
)

risk_decisions = Table(
    "risk_decisions",
    metadata,
    Column("decision_id", UUID(as_uuid=True), primary_key=True),
    Column("proposal_id", UUID(as_uuid=True), ForeignKey("trade_proposals.proposal_id"), nullable=False),
    Column("verdict", String(16), nullable=False),
    Column("results", JSONB, nullable=False),
    Column("metrics", JSONB),
    Column("sizing", JSONB),
    Column("account_source", String(64), nullable=False),
    Column("policy_id", String(64), nullable=False),
    Column("policy_version", Integer, nullable=False),
    Column("policy_fingerprint", String(64), nullable=False),
    Column("input_fingerprint", String(64), nullable=False),
    Column("engine_version", String(16), nullable=False),
    Column("evaluated_at", DateTime(timezone=True), nullable=False),
    Column("recorded_at", DateTime(timezone=True), nullable=False),
    Index("ix_risk_decisions_proposal", "proposal_id"),
)

audit_log = Table(
    "audit_log",
    metadata,
    Column("id", BigInteger, Identity(), primary_key=True),
    Column("at", DateTime(timezone=True), nullable=False),
    Column("actor", String(64), nullable=False),
    Column("action", String(64), nullable=False),
    Column("detail", JSONB, nullable=False),
    Index("ix_audit_log_at", "at"),
)

APPEND_ONLY_TABLES = ("risk_decisions", "audit_log", "risk_policies")
HYPERTABLES = {"quote_snapshots": "fetched_at", "option_quotes": "fetched_at", "bars": "ts"}
