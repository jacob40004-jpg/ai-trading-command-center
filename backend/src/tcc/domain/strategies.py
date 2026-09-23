"""Option strategy structures and their deterministic payoff metrics.

Initial scope (user's primary strategies), all defined-risk, all 1:1 vertical ratios:

* put credit spread      (bullish)
* call credit spread     (bearish)
* iron condor            (neutral)
* put debit spread       (bearish)
* call debit spread      (bullish)

``analyze_structure`` validates that the legs really form the declared strategy and
computes max loss / max profit / breakevens with Decimal arithmetic. It never guesses:
anything malformed raises ``StructureError`` listing every problem found.

Adding a strategy = add a ``StrategyType`` member and an analyzer in ``_ANALYZERS``.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date, datetime, time
from decimal import Decimal
from enum import StrEnum
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, field_validator

from tcc.domain.options import OptionRight, Settlement

NY = ZoneInfo("America/New_York")
ZERO = Decimal(0)


class StrategyType(StrEnum):
    PUT_CREDIT_SPREAD = "put_credit_spread"
    CALL_CREDIT_SPREAD = "call_credit_spread"
    IRON_CONDOR = "iron_condor"
    PUT_DEBIT_SPREAD = "put_debit_spread"
    CALL_DEBIT_SPREAD = "call_debit_spread"


class Bias(StrEnum):
    BULLISH = "bullish"
    BEARISH = "bearish"
    NEUTRAL = "neutral"


class PriceEffect(StrEnum):
    CREDIT = "credit"
    DEBIT = "debit"


STRATEGY_BIAS: dict[StrategyType, Bias] = {
    StrategyType.PUT_CREDIT_SPREAD: Bias.BULLISH,
    StrategyType.CALL_CREDIT_SPREAD: Bias.BEARISH,
    StrategyType.IRON_CONDOR: Bias.NEUTRAL,
    StrategyType.PUT_DEBIT_SPREAD: Bias.BEARISH,
    StrategyType.CALL_DEBIT_SPREAD: Bias.BULLISH,
}

STRATEGY_PRICE_EFFECT: dict[StrategyType, PriceEffect] = {
    StrategyType.PUT_CREDIT_SPREAD: PriceEffect.CREDIT,
    StrategyType.CALL_CREDIT_SPREAD: PriceEffect.CREDIT,
    StrategyType.IRON_CONDOR: PriceEffect.CREDIT,
    StrategyType.PUT_DEBIT_SPREAD: PriceEffect.DEBIT,
    StrategyType.CALL_DEBIT_SPREAD: PriceEffect.DEBIT,
}


class LegSide(StrEnum):
    BUY = "buy"
    SELL = "sell"


class OptionLeg(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    side: LegSide
    right: OptionRight
    strike: Decimal = Field(gt=0)
    expiration: date
    ratio: int = Field(default=1, ge=1)
    """Contracts of this leg per one unit of the strategy. v1 supports only 1."""


class StrategyStructure(BaseModel):
    """What is being proposed, independent of who proposed it."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    underlying: str
    strategy_type: StrategyType
    legs: list[OptionLeg] = Field(min_length=1, max_length=4)
    quantity: int = Field(ge=1, le=1000)
    """Number of strategy units (e.g. 2 = two iron condors)."""
    limit_price: Decimal = Field(gt=0)
    """Net price per unit, always positive; credit vs debit is implied by strategy_type."""
    multiplier: int = Field(default=100, ge=1)
    settlement: Settlement = Settlement.PM

    @field_validator("underlying")
    @classmethod
    def _upper(cls, v: str) -> str:
        return v.strip().upper()

    @property
    def expiration(self) -> date:
        return min(leg.expiration for leg in self.legs)

    def expiration_datetime(self) -> datetime:
        """Moment the position's final value is determined (US/Eastern).

        PM-settled: 16:00 ET on expiration. AM-settled (standard SPX monthlies): 09:30 ET.
        """
        t = time(9, 30) if self.settlement == Settlement.AM else time(16, 0)
        return datetime.combine(self.expiration, t, tzinfo=NY)


class StructureMetrics(BaseModel):
    """Deterministic payoff facts for a validated structure (per unit and total)."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    strategy_type: StrategyType
    bias: Bias
    price_effect: PriceEffect
    expiration: date
    width: Decimal
    """Widest vertical width in points."""
    net_price: Decimal
    max_loss_per_unit: Decimal
    max_profit_per_unit: Decimal
    total_max_loss: Decimal
    total_max_profit: Decimal
    breakevens: list[Decimal]
    reward_to_risk: Decimal


class StructureError(ValueError):
    def __init__(self, problems: list[str]) -> None:
        super().__init__("; ".join(problems))
        self.problems = problems


def _single_vertical(
    s: StrategyStructure, right: OptionRight, problems: list[str]
) -> tuple[OptionLeg, OptionLeg] | None:
    legs = [leg for leg in s.legs if leg.right == right]
    if len(legs) != 2:
        problems.append(f"expected exactly 2 {right} legs, got {len(legs)}")
        return None
    sells = [leg for leg in legs if leg.side == LegSide.SELL]
    buys = [leg for leg in legs if leg.side == LegSide.BUY]
    if len(sells) != 1 or len(buys) != 1:
        problems.append(f"{right} vertical needs one bought and one sold leg")
        return None
    short, long_ = sells[0], buys[0]
    if short.strike == long_.strike:
        problems.append(f"{right} vertical has zero width (both legs at {short.strike})")
        return None
    return short, long_


def _common_checks(s: StrategyStructure, expected_legs: int, problems: list[str]) -> None:
    if len(s.legs) != expected_legs:
        problems.append(f"{s.strategy_type} requires {expected_legs} legs, got {len(s.legs)}")
    if len({leg.expiration for leg in s.legs}) > 1:
        problems.append("all legs must share one expiration (calendars/diagonals not supported in v1)")
    if any(leg.ratio != 1 for leg in s.legs):
        problems.append("only 1:1 ratios are supported (no ratio spreads / naked exposure)")


def _analyze_credit_vertical(s: StrategyStructure, right: OptionRight) -> StructureMetrics:
    problems: list[str] = []
    _common_checks(s, 2, problems)
    pair = _single_vertical(s, right, problems)
    if pair is not None:
        short, long_ = pair
        # Put credit: short the higher strike. Call credit: short the lower strike.
        if right == OptionRight.PUT and not short.strike > long_.strike:
            problems.append("put credit spread must sell the higher strike and buy the lower strike")
        if right == OptionRight.CALL and not short.strike < long_.strike:
            problems.append("call credit spread must sell the lower strike and buy the higher strike")
    if problems or pair is None:
        raise StructureError(problems)
    short, long_ = pair
    width = abs(short.strike - long_.strike)
    credit = s.limit_price
    if credit >= width:
        raise StructureError([f"credit {credit} must be less than width {width} (arbitrage/bad price)"])
    be = short.strike - credit if right == OptionRight.PUT else short.strike + credit
    return _finish(s, width, max_loss=width - credit, max_profit=credit, breakevens=[be])


def _analyze_debit_vertical(s: StrategyStructure, right: OptionRight) -> StructureMetrics:
    problems: list[str] = []
    _common_checks(s, 2, problems)
    pair = _single_vertical(s, right, problems)
    if pair is not None:
        short, long_ = pair
        # Call debit: buy the lower strike. Put debit: buy the higher strike.
        if right == OptionRight.CALL and not long_.strike < short.strike:
            problems.append("call debit spread must buy the lower strike and sell the higher strike")
        if right == OptionRight.PUT and not long_.strike > short.strike:
            problems.append("put debit spread must buy the higher strike and sell the lower strike")
    if problems or pair is None:
        raise StructureError(problems)
    short, long_ = pair
    width = abs(short.strike - long_.strike)
    debit = s.limit_price
    if debit >= width:
        raise StructureError([f"debit {debit} must be less than width {width} (no profit possible)"])
    be = long_.strike + debit if right == OptionRight.CALL else long_.strike - debit
    return _finish(s, width, max_loss=debit, max_profit=width - debit, breakevens=[be])


def _analyze_iron_condor(s: StrategyStructure) -> StructureMetrics:
    problems: list[str] = []
    _common_checks(s, 4, problems)
    puts = _single_vertical(s, OptionRight.PUT, problems)
    calls = _single_vertical(s, OptionRight.CALL, problems)
    if puts is not None and not puts[0].strike > puts[1].strike:
        problems.append("iron condor put side must sell the higher put and buy the lower put")
    if calls is not None and not calls[0].strike < calls[1].strike:
        problems.append("iron condor call side must sell the lower call and buy the higher call")
    if puts is not None and calls is not None and not puts[0].strike < calls[0].strike:
        problems.append("iron condor short put strike must be below short call strike")
    if problems or puts is None or calls is None:
        raise StructureError(problems)
    put_width = puts[0].strike - puts[1].strike
    call_width = calls[1].strike - calls[0].strike
    width = max(put_width, call_width)
    credit = s.limit_price
    if credit >= width:
        raise StructureError([f"credit {credit} must be less than the wider wing {width}"])
    # Only one side can finish in the money, so risk is the wider wing minus total credit.
    return _finish(
        s,
        width,
        max_loss=width - credit,
        max_profit=credit,
        breakevens=[puts[0].strike - credit, calls[0].strike + credit],
    )


def _finish(
    s: StrategyStructure,
    width: Decimal,
    *,
    max_loss: Decimal,
    max_profit: Decimal,
    breakevens: list[Decimal],
) -> StructureMetrics:
    mult = Decimal(s.multiplier)
    loss_unit = max_loss * mult
    profit_unit = max_profit * mult
    return StructureMetrics(
        strategy_type=s.strategy_type,
        bias=STRATEGY_BIAS[s.strategy_type],
        price_effect=STRATEGY_PRICE_EFFECT[s.strategy_type],
        expiration=s.expiration,
        width=width,
        net_price=s.limit_price,
        max_loss_per_unit=loss_unit,
        max_profit_per_unit=profit_unit,
        total_max_loss=loss_unit * s.quantity,
        total_max_profit=profit_unit * s.quantity,
        breakevens=sorted(breakevens),
        reward_to_risk=(profit_unit / loss_unit).quantize(Decimal("0.0001")) if loss_unit > 0 else ZERO,
    )


_ANALYZERS: dict[StrategyType, Callable[[StrategyStructure], StructureMetrics]] = {
    StrategyType.PUT_CREDIT_SPREAD: lambda s: _analyze_credit_vertical(s, OptionRight.PUT),
    StrategyType.CALL_CREDIT_SPREAD: lambda s: _analyze_credit_vertical(s, OptionRight.CALL),
    StrategyType.PUT_DEBIT_SPREAD: lambda s: _analyze_debit_vertical(s, OptionRight.PUT),
    StrategyType.CALL_DEBIT_SPREAD: lambda s: _analyze_debit_vertical(s, OptionRight.CALL),
    StrategyType.IRON_CONDOR: _analyze_iron_condor,
}


def analyze_structure(s: StrategyStructure) -> StructureMetrics:
    """Validate a structure and compute its payoff metrics. Raises StructureError."""
    return _ANALYZERS[s.strategy_type](s)
