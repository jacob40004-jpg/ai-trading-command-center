"""Journal domain models."""

from __future__ import annotations

from datetime import date
from decimal import ROUND_HALF_UP, Decimal
from enum import StrEnum
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from tcc.domain.options import OptionRight
from tcc.domain.strategies import (
    Bias,
    LegSide,
    OptionLeg,
    PriceEffect,
    StrategyStructure,
    StrategyType,
)
from tcc.risk.models import AccountEnvironment


class TradeOrigin(StrEnum):
    MANUAL = "manual"
    BROKER_SYNC = "broker_sync"
    SHADOW = "shadow"  # stage C (not enabled yet)


class TradeStatus(StrEnum):
    OPEN = "open"
    CLOSED = "closed"
    NEEDS_REVIEW = "needs_review"


class Outcome(StrEnum):
    WIN = "win"
    LOSS = "loss"
    SCRATCH = "scratch"


class FillKind(StrEnum):
    OPEN = "open"
    ADD = "add"
    REDUCE = "reduce"
    CLOSE = "close"


class Fill(BaseModel):
    """One execution against a journal trade. ``price`` is per unit in the trade's own convention:
    the credit received / debit paid to open, the debit paid / credit received to close."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    kind: FillKind
    quantity: int = Field(ge=1)
    price: Decimal
    at: AwareDatetime
    order_ref: str | None = None
    realized_pnl: Decimal | None = None


class Lot(BaseModel):
    """An open FIFO lot (Robinhood realizes P/L first-in, first-out)."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    quantity: int = Field(ge=1)
    price: Decimal
    opened_at: AwareDatetime
    order_ref: str | None = None


class JournalLeg(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    side: LegSide
    right: OptionRight
    strike: Decimal
    expiration: date
    ratio: int = 1


class JournalTrade(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    trade_id: UUID
    profile_id: str
    environment: AccountEnvironment
    origin: TradeOrigin
    status: TradeStatus
    underlying: str
    strategy_type: StrategyType | None
    bias: Bias | None
    quantity: int
    """Total quantity ever opened in this position lifecycle (initial open plus adds)."""
    price_effect: PriceEffect | None
    entry_price: Decimal
    """Quantity-weighted average opening price over all opening fills."""
    exit_price: Decimal | None = None
    """Quantity-weighted average closing price over all closing fills."""
    open_quantity: int | None = None
    """Quantity still open (None on legacy rows: ``quantity`` if open, 0 if closed)."""
    lots: list[Lot] = []
    fills: list[Fill] = []
    opened_at: AwareDatetime
    closed_at: AwareDatetime | None = None
    max_loss: Decimal | None
    max_profit: Decimal | None
    realized_pnl: Decimal | None = None
    fees: Decimal = Decimal(0)
    outcome: Outcome | None = None
    entry_reason: str = ""
    exit_reason: str = ""
    notes: str = ""
    tags: list[str] = []
    risk_decision_id: UUID | None = None
    broker_order_refs: list[str] = []
    review_reason: str | None = None
    legs: list[JournalLeg] = Field(min_length=1, max_length=4)

    @property
    def remaining(self) -> int:
        if self.open_quantity is not None:
            return self.open_quantity
        return self.quantity if self.status == TradeStatus.OPEN else 0

    @property
    def expiration(self) -> date:
        return min(leg.expiration for leg in self.legs)

    def structure(self) -> StrategyStructure | None:
        if self.strategy_type is None or self.entry_price <= 0:
            return None
        return StrategyStructure(
            underlying=self.underlying,
            strategy_type=self.strategy_type,
            legs=[
                OptionLeg(side=leg.side, right=leg.right, strike=leg.strike, expiration=leg.expiration)
                for leg in self.legs
            ],
            quantity=self.quantity,
            limit_price=self.entry_price,
        )


def realized_pnl(
    effect: PriceEffect,
    entry: Decimal,
    exit_: Decimal,
    quantity: int,
    multiplier: int = 100,
    fees: Decimal = Decimal(0),
) -> Decimal:
    """Credit trade: keep entry credit minus exit debit. Debit trade: exit credit minus entry debit."""
    per_unit = (entry - exit_) if effect == PriceEffect.CREDIT else (exit_ - entry)
    return (per_unit * multiplier * quantity - fees).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def outcome_for(pnl: Decimal) -> Outcome:
    if pnl > 0:
        return Outcome.WIN
    if pnl < 0:
        return Outcome.LOSS
    return Outcome.SCRATCH
