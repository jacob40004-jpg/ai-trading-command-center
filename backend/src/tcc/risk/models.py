"""Inputs and outputs of the risk engine.

All models forbid extra fields. In particular a ``TradeProposal`` has no field through
which a caller (human or AI agent) could assert approval, override a rule, or supply
its own risk numbers: approval exists only as a ``RiskDecision`` produced by the engine.
"""

from __future__ import annotations

from datetime import date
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
    max_loss: Decimal | None = Field(ge=0)
    """None = undefined risk (e.g. an unmatched short option)."""
    unrealized_pnl: Decimal | None
    """None = unknown (no mark). Rules that depend on it fail closed."""
    opened_at: AwareDatetime | None = None


class ClosedTrade(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    trade_id: str
    underlying: str
    closed_at: AwareDatetime
    realized_pnl: Decimal


class AccountEnvironment(StrEnum):
    DEVELOPMENT = "development"
    """Static test profile. Never a real account."""
    PAPER = "paper"
    LIVE = "live"


class AccountState(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    as_of: AwareDatetime
    source: str
    """``dev_profile`` or a broker adapter id; displayed so a test profile is never mistaken for live."""
    profile_id: str
    environment: AccountEnvironment
    snapshot_as_of: AwareDatetime | None
    """When the broker account data was captured (None for static development profiles)."""
    equity: Decimal
    """Start-of-day account equity (basis for percentage limits)."""
    realized_pnl_today: Decimal = Decimal(0)
    unrealized_pnl_today: Decimal = Decimal(0)
    open_positions: list[OpenPosition] = []
    closed_trades_today: list[ClosedTrade] = []


class CalendarCoverage(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    event_type: EventType
    source: str
    covered_through: date
    refreshed_at: AwareDatetime


class MarketContext(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    now: AwareDatetime
    """Evaluation time. Passed in explicitly: the engine never reads a clock."""
    snapshot_as_of: AwareDatetime | None
    """The market moment the pricing data describes (provider as-of time; falls back to
    fetch time only if the provider gives none). None = unknown -> fail closed."""
    snapshot_quality: DataQuality | None
    events: list[EconomicEvent] = []
    calendar_coverage: list[CalendarCoverage] = []
    """What the calendar sources actually cover, and how recently they were refreshed.
    An event type with no (fresh) coverage is *unknown*, never "no events"."""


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
    account_source: str
    account_profile_id: str
    account_environment: AccountEnvironment
    policy_id: str
    policy_version: int
    policy_fingerprint: str
    input_fingerprint: str
    engine_version: str
    evaluated_at: AwareDatetime

    @property
    def failed_rules(self) -> list[RuleResult]:
        return [r for r in self.results if r.outcome == RuleOutcome.FAIL]
