"""Versioned, configurable risk policy.

Policies live in ``config/risk_policies/*.yaml``. Every parameter is data, not code.
A policy is identified by ``(policy_id, version)`` and fingerprinted with a SHA-256 of
its canonical JSON; the persistence layer refuses to load a file whose contents changed
without a version bump, so limits cannot be silently loosened.
"""

from __future__ import annotations

import hashlib
import json
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

from tcc.domain.calendar import EventType
from tcc.domain.strategies import StrategyType


class EventBlackoutRule(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    event_types: list[EventType] = Field(min_length=1)
    minutes_before: int = Field(ge=0)
    minutes_after: int = Field(ge=0)
    block_if_before_expiration: bool = False
    """Also block opening a position that would still be open when the event occurs."""


class RevengeTradingPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    enabled: bool = True
    cooldown_minutes_after_loss: int = Field(default=30, ge=0)
    max_consecutive_losses_per_day: int = Field(default=2, ge=1)
    """After this many consecutive losing trades today, no new trades for the day."""


class MarketDataPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    max_snapshot_age_seconds: int = Field(default=300, ge=1)
    allow_delayed_data: bool = True
    """If False, proposals priced off delayed data are rejected (not just warned)."""


class CalendarPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    require_coverage: bool = False
    """If True, missing calendar coverage for a blackout event type is a FAIL, else a WARN."""


class RiskPolicy(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    policy_id: str = Field(pattern=r"^[a-z0-9_\-]+$")
    version: int = Field(ge=1)
    description: str = ""

    proposals_enabled: bool = True
    """Global kill switch: when False every proposal is rejected."""

    allowed_underlyings: list[str] = Field(min_length=1)
    allowed_strategies: list[StrategyType] = Field(min_length=1)

    max_risk_per_trade_pct: Decimal = Field(gt=0, le=100)
    """Max loss of a single new position, percent of account equity."""
    max_daily_loss_pct: Decimal = Field(gt=0, le=100)
    """Daily loss limit, percent of account equity (start-of-day equity)."""
    daily_budget_includes_new_trade: bool = True
    """If True, a new trade's max loss must fit inside the remaining daily loss budget."""
    max_open_positions: int = Field(ge=0)

    no_averaging_down: bool = True
    underlying_groups: list[list[str]] = [["SPX", "SPY", "XSP"]]
    """Underlyings treated as the same exposure (averaging down in SPX on a losing SPY
    position is still averaging down)."""
    revenge_trading: RevengeTradingPolicy = RevengeTradingPolicy()
    event_blackouts: list[EventBlackoutRule] = []
    market_data: MarketDataPolicy = MarketDataPolicy()
    calendar: CalendarPolicy = CalendarPolicy()

    @model_validator(mode="after")
    def _normalize(self) -> RiskPolicy:
        object.__setattr__(self, "allowed_underlyings", [u.upper() for u in self.allowed_underlyings])
        object.__setattr__(
            self, "underlying_groups", [[u.upper() for u in group] for group in self.underlying_groups]
        )
        return self

    def exposure_group(self, underlying: str) -> frozenset[str]:
        u = underlying.upper()
        for group in self.underlying_groups:
            if u in group:
                return frozenset(group)
        return frozenset({u})

    def canonical_json(self) -> str:
        return json.dumps(self.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))

    @property
    def fingerprint(self) -> str:
        return hashlib.sha256(self.canonical_json().encode()).hexdigest()


def load_policy(path: Path) -> RiskPolicy:
    data: Any = yaml.safe_load(path.read_text())
    return RiskPolicy.model_validate(data)
