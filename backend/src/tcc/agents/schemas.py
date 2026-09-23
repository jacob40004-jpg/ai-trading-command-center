"""Strict agent output schemas (``extra="forbid"`` everywhere; invalid output is rejected).

Design rules:
* Agents interpret numbers; they do not produce them. Numeric readings are **fact references**
  (``*_ref`` / ``evidence``), never free numbers. The only free numbers are a proposal's chosen
  structure (strikes, quantity, limit) and its claimed economics, which TCC recomputes and
  must match (``tcc.agents.validate``).
* No field can express a verdict, an approval, a policy/limit change or an execution request.
"""

from __future__ import annotations

from datetime import date
from decimal import Decimal
from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from tcc.agents.evidence import FactId
from tcc.domain.options import OptionRight
from tcc.domain.strategies import LegSide, StrategyType

Text = Annotated[str, StringConstraints(pattern=r"^[^\x00-\x1f<>`{}\\]{1,600}$")]
"""Plain text: no control characters, markup, braces or backslashes."""


class _Strict(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class Confidence(StrEnum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


class Claim(_Strict):
    text: Text
    evidence: list[FactId] = Field(min_length=1, max_length=8)
    """Fact ids that support the claim (must exist in the pack and carry a value)."""


class Uncertainty(_Strict):
    text: Text
    evidence: list[FactId] = Field(default=[], max_length=8)
    """May cite unavailable/insufficient facts: that is what an uncertainty is about."""


class AgentOutput(_Strict):
    confidence: Confidence
    conflicts: list[Uncertainty] = Field(default=[], max_length=10)
    """Conflicting signals, missing/stale data, and anything the agent is unsure about."""


# ----------------------------------------------------------------------------- specialists
class IvRegime(StrEnum):
    LOW = "low"
    NORMAL = "normal"
    ELEVATED = "elevated"
    HIGH = "high"
    UNKNOWN = "unknown"


class StrikeRole(StrEnum):
    CALL_WALL = "call_wall"
    PUT_WALL = "put_wall"
    ZERO_GAMMA = "zero_gamma"
    EXPECTED_MOVE_LOW = "expected_move_low"
    EXPECTED_MOVE_HIGH = "expected_move_high"
    SIXTEEN_DELTA_PUT = "sixteen_delta_put"
    SIXTEEN_DELTA_CALL = "sixteen_delta_call"
    OTHER = "other"


class KeyStrike(_Strict):
    strike: Decimal = Field(gt=0, le=Decimal("1e6"), decimal_places=3, allow_inf_nan=False)
    """Must be a listed strike in the stored chain (checked)."""
    role: StrikeRole
    evidence: list[FactId] = Field(min_length=1, max_length=4)


class OptionsAnalysis(AgentOutput):
    iv_regime: IvRegime
    iv_regime_evidence: list[FactId] = Field(min_length=1, max_length=8)
    skew_read: Claim
    expected_move_ref: FactId
    """The expected-move fact the agent relies on (the number itself stays TCC's)."""
    expected_move_read: Claim
    term_structure_read: Claim
    gex_read: Claim
    key_strikes: list[KeyStrike] = Field(default=[], max_length=10)
    relevant_expirations: list[date] = Field(default=[], max_length=8)
    """Must be expirations present in the stored chain (checked)."""


class Trend(StrEnum):
    UP = "up"
    DOWN = "down"
    SIDEWAYS = "sideways"
    UNKNOWN = "unknown"


class TechnicalAnalysis(AgentOutput):
    trend: Trend
    trend_read: Claim
    momentum_read: Claim
    volatility_read: Claim
    key_level_refs: list[FactId] = Field(default=[], max_length=8)
    """Support/resistance levels as fact ids (e.g. prior high, 20-day low, SMA50)."""


class EventRisk(StrEnum):
    LOW = "low"
    MODERATE = "moderate"
    HIGH = "high"
    UNKNOWN = "unknown"


class EventRead(_Strict):
    event_ref: FactId
    read: Text


class MacroAnalysis(AgentOutput):
    event_risk: EventRisk
    upcoming_events: list[EventRead] = Field(default=[], max_length=10)
    rates_read: Claim
    calendar_coverage_ok: bool
    coverage_evidence: list[FactId] = Field(min_length=1, max_length=8)


class Sentiment(StrEnum):
    BULLISH = "bullish"
    BEARISH = "bearish"
    MIXED = "mixed"
    NEUTRAL = "neutral"


class NewsAnalysis(AgentOutput):
    sentiment: Sentiment
    headlines: list[Claim] = Field(min_length=1, max_length=10)


class Regime(StrEnum):
    CALM_UPTREND = "calm_uptrend"
    CALM_RANGE = "calm_range"
    VOLATILE_UPTREND = "volatile_uptrend"
    VOLATILE_RANGE = "volatile_range"
    STRESS_SELLOFF = "stress_selloff"
    EVENT_DRIVEN = "event_driven"
    UNKNOWN = "unknown"


class RegimeAnalysis(AgentOutput):
    regime: Regime
    drivers: list[Claim] = Field(min_length=1, max_length=6)
    favors: list[StrategyType] = Field(default=[], max_length=6)
    """Strategy types the regime tends to favor (advisory; the engine decides)."""


class RuleExplanation(_Strict):
    rule_id: Annotated[str, StringConstraints(pattern=r"^[a-z_]{3,40}$")]
    explanation: Text
    evidence: list[FactId] = Field(min_length=1, max_length=6)


class RiskExplanation(AgentOutput):
    summary: Text
    rules: list[RuleExplanation] = Field(default=[], max_length=20)
    """One entry per non-passing rule of the decision (checked against the decision)."""
    what_would_change_the_outcome: list[Text] = Field(default=[], max_length=6)
    """Advisory only: which inputs differ from what the policy requires. Not an override."""


# ----------------------------------------------------------------------------- strategist
class LegDraft(_Strict):
    side: LegSide
    right: OptionRight
    strike: Decimal = Field(gt=0, le=Decimal("1e6"), decimal_places=3, allow_inf_nan=False)
    expiration: date


class ProposalDraft(_Strict):
    underlying: Literal["SPX", "SPY", "XSP"]
    strategy_type: StrategyType
    legs: list[LegDraft] = Field(min_length=1, max_length=4)
    quantity: int = Field(ge=1, le=10)
    limit_price: Decimal = Field(gt=0, le=Decimal("1000"), decimal_places=2, allow_inf_nan=False)
    """Net price per unit (credit received or debit paid). Must lie inside the stored chain's
    natural..far quote range for the combo (checked)."""
    price_effect: Literal["credit", "debit"]
    max_profit: Decimal = Field(ge=0, le=Decimal("1e7"), decimal_places=2)
    """Claimed totals for ``quantity``; TCC recomputes and rejects a mismatch."""
    max_loss: Decimal = Field(ge=0, le=Decimal("1e7"), decimal_places=2)
    breakevens: list[Decimal] = Field(min_length=1, max_length=2)
    entry_assumptions: list[Claim] = Field(min_length=1, max_length=6)
    rationale: list[Claim] = Field(min_length=1, max_length=8)


class StrategistOutput(AgentOutput):
    decision: Literal["propose", "no_trade"]
    no_trade_reasons: list[Claim] = Field(default=[], max_length=8)
    proposal: ProposalDraft | None = None
