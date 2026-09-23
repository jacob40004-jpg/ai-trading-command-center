"""Inputs and outputs of the risk engine.

All models forbid extra fields. In particular a ``TradeProposal`` has no field through
which a caller (human or AI agent) could assert approval, override a rule, or supply
its own risk numbers: approval exists only as a ``RiskDecision`` produced by the engine.
"""

from __future__ import annotations

from decimal import Decimal
from enum import StrEnum
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from tcc.domain.calendar import EconomicEvent, EventType
from tcc.domain.provenance import DataQuality
from tcc.domain.strategies import Bias, StrategyStructure, StrategyType, StructureMetrics


class ProposalOrigin(StrEnum):
    HUMAN = "human"
    AGENT = "agent"


class TradeProposal(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    proposal_id: UUID
    created_at: AwareDatetime
    origin: ProposalOrigin
    origin_detail: str | None = None
    """e.g. the agent name / run id that generated it."""
    structure: StrategyStructure
    rationale: str = Field(default="", max_length=10_000)


class OpenPosition(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    position_id: str
    underlying: str
    strategy_type: StrategyType | None = None
    bias: Bias
    max_loss: Decimal = Field(ge=0)
    unrealized_pnl: Decimal
    opened_at: AwareDatetime | None = None


class ClosedTrade(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    trade_id: str
    underlying: str
    closed_at: AwareDatetime
    realized_pnl: Decimal


class AccountState(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    as_of: AwareDatetime
    source: str
    """``dev_profile`` or a broker adapter id; displayed so a test profile is never mistaken for live."""
    equity: Decimal
    """Start-of-day account equity (basis for percentage limits)."""
    realized_pnl_today: Decimal = Decimal(0)
    unrealized_pnl_today: Decimal = Decimal(0)
    open_positions: list[OpenPosition] = []
    closed_trades_today: list[ClosedTrade] = []


class MarketContext(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    now: AwareDatetime
    """Evaluation time. Passed in explicitly: the engine never reads a clock."""
    snapshot_as_of: AwareDatetime | None
    """The market moment the pricing data describes (provider as-of time; falls back to
    fetch time only if the provider gives none). None = unknown -> fail closed."""
    snapshot_quality: DataQuality | None
    events: list[EconomicEvent] = []
    calendar_coverage: list[EventType] = []
    """Event types the calendar providers actually cover for the relevant window."""


class RuleOutcome(StrEnum):
    PASS = "pass"  # noqa: S105 - not a password
    WARN = "warn"
    FAIL = "fail"
    SKIPPED = "skipped"


class RuleResult(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    rule_id: str
    outcome: RuleOutcome
    message: str
    observed: str | None = None
    limit: str | None = None


class Verdict(StrEnum):
    APPROVED = "approved"
    REJECTED = "rejected"


class SizingGuidance(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    max_loss_per_unit: Decimal
    per_trade_risk_budget: Decimal
    remaining_daily_budget: Decimal
    max_units_allowed: int
    """Largest quantity that would pass the per-trade and daily-loss limits."""


class RiskDecision(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    decision_id: UUID
    proposal_id: UUID
    verdict: Verdict
    results: list[RuleResult]
    metrics: StructureMetrics | None
    sizing: SizingGuidance | None
    policy_id: str
    policy_version: int
    policy_fingerprint: str
    input_fingerprint: str
    engine_version: str
    evaluated_at: AwareDatetime

    @property
    def failed_rules(self) -> list[RuleResult]:
        return [r for r in self.results if r.outcome == RuleOutcome.FAIL]
