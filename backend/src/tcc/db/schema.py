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

iv_observations = Table(
    "iv_observations",
    metadata,
    Column("id", BigInteger, Identity(), primary_key=True),
    Column("underlying", String(16), nullable=False),
    Column("series", String(40), nullable=False),
    Column("observed_at", DateTime(timezone=True), nullable=False),
    Column("session_date", Date, nullable=False),
    Column("value", Double, nullable=False),
    Column("kind", String(16), nullable=False),
    Column("method", Text, nullable=False),
    Column("source", String(64), nullable=False),
    Column("chain_snapshot_id", UUID(as_uuid=True)),
    Column("recorded_at", DateTime(timezone=True), nullable=False),
    UniqueConstraint("underlying", "series", "observed_at", name="uq_iv_observations_series_time"),
    Index("ix_iv_observations_series_date", "underlying", "series", "session_date"),
)
"""Append-only IV history (one row per source observation). Daily series = last observation per
session date; IV rank/percentile are recomputed from these rows, so they are reproducible."""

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
    Column("country", String(4)),
    Column("category", String(32)),
    Column("consensus", Double),
    Column("prior", Double),
    Column("actual", Double),
    Column("revised", Double),
    Column("unit", String(16)),
    Column("import_id", UUID(as_uuid=True)),
    Column("received_at", DateTime(timezone=True)),
    UniqueConstraint(
        "source", "event_type", "scheduled_at", "name", name="uq_economic_events_source_type_time_name"
    ),
)

calendar_coverage = Table(
    "calendar_coverage",
    metadata,
    Column("source", String(64), primary_key=True),
    Column("event_type", String(32), primary_key=True),
    Column("covered_from", Date, nullable=False),
    Column("covered_through", Date, nullable=False),
    Column("refreshed_at", DateTime(timezone=True), nullable=False),
    Column("import_id", UUID(as_uuid=True)),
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
    Column("account_profile_id", String(64)),
    Column("account_environment", String(16)),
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

# ---------------------------------------------------------------- connector bridge (data-only imports)
bridge_imports = Table(
    "bridge_imports",
    metadata,
    Column("import_id", UUID(as_uuid=True), primary_key=True),
    Column("kind", String(32), nullable=False),
    Column("schema_version", Integer, nullable=False),
    Column("source", String(64), nullable=False),
    Column("environment", String(16), nullable=False),
    Column("profile_id", String(64), nullable=False),
    Column("captured_at", DateTime(timezone=True), nullable=False),
    Column("received_at", DateTime(timezone=True), nullable=False),
    Column("payload_sha256", String(64), nullable=False, unique=True),
    Column("retrieved_with", JSONB, nullable=False),
    Column("record_count", Integer, nullable=False),
    Column("account_key", String(64)),
    Column("account_label", String(16)),
    Column("warnings", JSONB, nullable=False),
    Index("ix_bridge_imports_kind_received", "kind", "received_at"),
)

account_snapshots = Table(
    "account_snapshots",
    metadata,
    Column("import_id", UUID(as_uuid=True), ForeignKey("bridge_imports.import_id"), primary_key=True),
    Column("profile_id", String(64), nullable=False),
    Column("environment", String(16), nullable=False),
    Column("source", String(64), nullable=False),
    Column("account_key", String(64), nullable=False),
    Column("account_label", String(16), nullable=False),
    Column("as_of", DateTime(timezone=True), nullable=False),
    Column("currency", String(3), nullable=False),
    Column("equity", Numeric(18, 2), nullable=False),
    Column("equity_previous_close", Numeric(18, 2)),
    Column("realized_pnl_today", Numeric(18, 2)),
    Column("realized_pnl_date", Date),
    Column("cash", Numeric(18, 2)),
    Column("buying_power", Numeric(18, 2)),
    Column("options_buying_power", Numeric(18, 2)),
    Column("received_at", DateTime(timezone=True), nullable=False),
    Index("ix_account_snapshots_profile_asof", "profile_id", "as_of"),
)

position_snapshots = Table(
    "position_snapshots",
    metadata,
    Column("import_id", UUID(as_uuid=True), ForeignKey("bridge_imports.import_id"), primary_key=True),
    Column("leg_index", Integer, primary_key=True),
    Column("profile_id", String(64), nullable=False),
    Column("environment", String(16), nullable=False),
    Column("account_key", String(64), nullable=False),
    Column("as_of", DateTime(timezone=True), nullable=False),
    Column("instrument_type", String(8), nullable=False),
    Column("underlying", String(16), nullable=False),
    Column("occ_symbol", String(32)),
    Column("expiration", Date),
    Column("strike", Numeric(12, 3)),
    Column("option_right", String(4)),
    Column("side", String(5), nullable=False),
    Column("quantity", Numeric(18, 4), nullable=False),
    Column("average_open_price", Numeric(18, 6), nullable=False),
    Column("mark_price", Numeric(18, 6)),
    Column("previous_close_price", Numeric(18, 6)),
    Column("previous_close_date", Date),
    Column("intraday_quantity", Numeric(18, 4)),
    Column("intraday_average_open_price", Numeric(18, 6)),
    Column("multiplier", Integer, nullable=False),
    Index("ix_position_snapshots_profile_asof", "profile_id", "as_of"),
)

broker_orders = Table(
    "broker_orders",
    metadata,
    Column("profile_id", String(64), primary_key=True),
    Column("broker_order_ref", String(64), primary_key=True),
    Column("environment", String(16), nullable=False),
    Column("account_key", String(64), nullable=False),
    Column("last_import_id", UUID(as_uuid=True), ForeignKey("bridge_imports.import_id"), nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("updated_at", DateTime(timezone=True), nullable=False),
    Column("state", String(20), nullable=False),
    Column("order_type", String(16), nullable=False),
    Column("time_in_force", String(8)),
    Column("direction", String(6)),
    Column("quantity", Numeric(18, 4), nullable=False),
    Column("processed_quantity", Numeric(18, 4), nullable=False),
    Column("limit_price", Numeric(18, 6)),
    Column("average_net_fill_price", Numeric(18, 6)),
    Column("filled_at", DateTime(timezone=True)),
    Column("placed_by", String(16)),
    Column("legs", JSONB, nullable=False),
    Column("strategy_hint", String(40)),
    Column("first_seen_at", DateTime(timezone=True), nullable=False),
    Column("last_seen_at", DateTime(timezone=True), nullable=False),
    Column("reconcile_status", String(16), nullable=False),
    Column("reconcile_note", Text),
    Column("journal_trade_id", UUID(as_uuid=True)),
)

# ---------------------------------------------------------------- trade journal
journal_trades = Table(
    "journal_trades",
    metadata,
    Column("trade_id", UUID(as_uuid=True), primary_key=True),
    Column("profile_id", String(64), nullable=False),
    Column("environment", String(16), nullable=False),
    Column("origin", String(16), nullable=False),
    Column("status", String(16), nullable=False),
    Column("underlying", String(16), nullable=False),
    Column("strategy_type", String(32)),
    Column("bias", String(8)),
    Column("quantity", Integer, nullable=False),
    Column("open_quantity", Integer),
    Column("price_effect", String(8)),
    Column("entry_price", Numeric(18, 6), nullable=False),
    Column("exit_price", Numeric(18, 6)),
    Column("lots", JSONB, nullable=False, server_default="[]"),
    Column("fills", JSONB, nullable=False, server_default="[]"),
    Column("opened_at", DateTime(timezone=True), nullable=False),
    Column("closed_at", DateTime(timezone=True)),
    Column("max_loss", Numeric(18, 2)),
    Column("max_profit", Numeric(18, 2)),
    Column("realized_pnl", Numeric(18, 2)),
    Column("fees", Numeric(18, 2), nullable=False),
    Column("outcome", String(8)),
    Column("entry_reason", Text, nullable=False),
    Column("exit_reason", Text, nullable=False),
    Column("notes", Text, nullable=False),
    Column("tags", JSONB, nullable=False),
    Column("risk_decision_id", UUID(as_uuid=True), ForeignKey("risk_decisions.decision_id")),
    Column("broker_order_refs", JSONB, nullable=False),
    Column("review_reason", Text),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("updated_at", DateTime(timezone=True), nullable=False),
    Index("ix_journal_trades_profile_opened", "profile_id", "opened_at"),
)

journal_legs = Table(
    "journal_legs",
    metadata,
    Column(
        "trade_id",
        UUID(as_uuid=True),
        ForeignKey("journal_trades.trade_id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("leg_index", Integer, primary_key=True),
    Column("side", String(4), nullable=False),
    Column("option_right", String(4), nullable=False),
    Column("strike", Numeric(12, 3), nullable=False),
    Column("expiration", Date, nullable=False),
    Column("ratio", Integer, nullable=False),
)

journal_context = Table(
    "journal_context",
    metadata,
    Column(
        "trade_id",
        UUID(as_uuid=True),
        ForeignKey("journal_trades.trade_id", ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("phase", String(8), primary_key=True),
    Column("captured_at", DateTime(timezone=True), nullable=False),
    Column("available", Integer, nullable=False),
    Column("context", JSONB, nullable=False),
    Column("note", Text),
)

journal_violations = Table(
    "journal_violations",
    metadata,
    Column("id", BigInteger, Identity(), primary_key=True),
    Column("trade_id", UUID(as_uuid=True), ForeignKey("journal_trades.trade_id"), nullable=False),
    Column("rule_id", String(48), nullable=False),
    Column("kind", String(16), nullable=False),
    Column("detector", String(48), nullable=False),
    Column("policy_id", String(64), nullable=False),
    Column("policy_version", Integer, nullable=False),
    Column("message", Text, nullable=False),
    Column("observed", Text),
    Column("limit_value", Text),
    Column("detected_at", DateTime(timezone=True), nullable=False),
    UniqueConstraint("trade_id", "rule_id", "detector", "policy_version", name="uq_journal_violations_key"),
)

# ---------------------------------------------------------------- AI agents (stage B, advisory)
agent_steps = Table(
    "agent_steps",
    metadata,
    Column("step_id", UUID(as_uuid=True), primary_key=True),
    Column("run_id", UUID(as_uuid=True), nullable=False),
    Column("agent", String(32), nullable=False),
    Column("agent_version", String(16), nullable=False),
    Column("prompt_version", String(40), nullable=False),
    Column("model_requested", String(64)),
    Column("model_returned", String(64)),
    Column("input_digest", String(64), nullable=False),
    Column("cache_key", String(64), nullable=False),
    Column("cached_from", UUID(as_uuid=True)),
    Column("status", String(16), nullable=False),
    Column("reasons", JSONB, nullable=False),
    Column("output", JSONB),
    Column("usage", JSONB, nullable=False),
    Column("cost_usd", Numeric(12, 6)),
    Column("latency_ms", Integer),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Index("ix_agent_steps_run", "run_id"),
    Index("ix_agent_steps_cache", "cache_key", "created_at"),
)
"""One row per agent call (or cache hit / skip): prompt+model versions, usage, cost, latency."""

agent_runs = Table(
    "agent_runs",
    metadata,
    Column("run_id", UUID(as_uuid=True), primary_key=True),
    Column("started_at", DateTime(timezone=True), nullable=False),
    Column("finished_at", DateTime(timezone=True), nullable=False),
    Column("mode", String(16), nullable=False),
    Column("underlying", String(16), nullable=False),
    Column("stage", String(32), nullable=False),
    Column("status", String(24), nullable=False),
    Column("requested_by", String(64), nullable=False),
    Column("config_version", Integer, nullable=False),
    Column("pack_digest", String(64)),
    Column("pack_refs", JSONB, nullable=False),
    Column("proposal_id", UUID(as_uuid=True)),
    Column("decision_id", UUID(as_uuid=True)),
    Column("verdict", String(16)),
    Column("totals", JSONB, nullable=False),
    Column("summary", JSONB, nullable=False),
    Column("error", Text),
    Index("ix_agent_runs_started", "started_at"),
)
"""Written once when a run finishes (append-only)."""

APPEND_ONLY_TABLES = (
    "agent_steps",
    "agent_runs",
    "iv_observations",
    "risk_decisions",
    "audit_log",
    "risk_policies",
    "bridge_imports",
    "account_snapshots",
    "position_snapshots",
    "journal_violations",
)
HYPERTABLES = {"quote_snapshots": "fetched_at", "option_quotes": "fetched_at", "bars": "ts"}
