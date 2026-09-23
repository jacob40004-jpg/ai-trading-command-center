"""Versioned, configurable risk policy (policy schema 2).

Policies live in ``config/risk_policies/*.yaml``. Every parameter is data, not code, and
**every field is required**: a policy file is a complete specification. There are no
defaults that a code change could silently alter, so a stored policy can never be
reinterpreted by a newer engine. A file written for an older schema fails to load
instead of being guessed at.

A policy is identified by ``(policy_id, version)`` and fingerprinted with a SHA-256 of its
canonical JSON; the persistence layer refuses to load a file whose contents changed
without a version bump, so limits cannot be silently loosened.
"""

from __future__ import annotations

import hashlib
import json
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

from tcc.domain.calendar import EventType
from tcc.domain.strategies import StrategyType

POLICY_SCHEMA = 2


class PolicySchemaError(ValueError):
    pass


class _Strict(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


class EventBlackoutRule(_Strict):
    event_types: list[EventType] = Field(min_length=1)
    minutes_before: int = Field(ge=0)
    minutes_after: int = Field(ge=0)
    block_if_before_expiration: bool
    """Also block opening a position that would still be open when the event occurs."""


class RevengeTradingPolicy(_Strict):
    enabled: bool
    cooldown_minutes_after_loss: int = Field(ge=0)
    max_consecutive_losses_per_day: int = Field(ge=1)
    """After this many consecutive losing trades today, no new trades for the day."""


class MarketDataPolicy(_Strict):
    max_snapshot_age_seconds: int = Field(ge=1)
    allow_delayed_data: bool
    """If False, proposals priced off delayed data are rejected (not just warned)."""


class CalendarPolicy(_Strict):
    require_coverage: bool
    """If True, missing coverage for a blackout event type is a FAIL (fail safe), else a WARN."""
    max_coverage_age_hours: int = Field(ge=1)
    """Coverage refreshed longer ago than this counts as missing."""


class AccountDataPolicy(_Strict):
    max_snapshot_age_seconds: int = Field(ge=1)
    """Broker account snapshots older than this cannot be used for approval."""
    allow_development_profile: bool
    """Whether proposals may be evaluated against a static development profile."""


class RiskPolicy(_Strict):
    policy_schema: Literal[2]
    policy_id: str = Field(pattern=r"^[a-z0-9_\-]+$")
    version: int = Field(ge=1)
    description: str

    proposals_enabled: bool
    """Global kill switch: when False every proposal is rejected."""

    allowed_underlyings: list[str] = Field(min_length=1)
    allowed_strategies: list[StrategyType] = Field(min_length=1)

    max_risk_per_trade_pct: Decimal = Field(gt=0, le=100)
    """Max loss of a single new position, percent of account equity."""
    max_daily_loss_pct: Decimal = Field(gt=0, le=100)
    """Daily loss limit, percent of account equity (start-of-day equity)."""
    daily_budget_includes_new_trade: bool
    """If True, a new trade's max loss must fit inside the remaining daily loss budget."""
    max_open_positions: int = Field(ge=0)

    no_averaging_down: bool
    underlying_groups: list[list[str]]
    """Underlyings treated as the same exposure (averaging down in SPX on a losing SPY
    position is still averaging down)."""
    revenge_trading: RevengeTradingPolicy
    event_blackouts: list[EventBlackoutRule]
    market_data: MarketDataPolicy
    calendar: CalendarPolicy
    account: AccountDataPolicy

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

    def blackout_event_types(self) -> set[EventType]:
        return {t for rule in self.event_blackouts for t in rule.event_types}

    def canonical_json(self) -> str:
        return json.dumps(self.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))

    @property
    def fingerprint(self) -> str:
        return hashlib.sha256(self.canonical_json().encode()).hexdigest()


def load_policy(path: Path) -> RiskPolicy:
    data: Any = yaml.safe_load(path.read_text())
    schema = data.get("policy_schema") if isinstance(data, dict) else None
    if schema != POLICY_SCHEMA:
        raise PolicySchemaError(
            f"{path.name}: policy_schema {schema!r} is not supported by this engine (needs {POLICY_SCHEMA}). "
            "Older policy files are kept as historical records; their contents are stored with every "
            "decision that used them."
        )
    return RiskPolicy.model_validate(data)
