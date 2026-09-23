"""Broker order -> journal reconciliation (pure, deterministic, idempotent by order ref).

A journal trade is a position lifecycle in one structure (see ``tcc.journal.lifecycle``).
An order is reconciled once its processed quantity is final: ``filled``, or a terminal state
(cancelled/expired/...) with a partial fill. For its filled quantity:
* all legs ``open``, no open trade in the same structure -> open a journal trade;
* all legs ``open``, an open trade in the same structure -> scale in (add a FIFO lot);
* all legs ``close`` matching an open trade (same legs, opposite sides) -> reduce it FIFO
  (closing it when the quantity reaches zero); closing more than is open needs review;
* anything else (rolls, unmatched closes, fractional fills) -> flagged for manual review.
Live orders (queued/confirmed/partially_filled) wait until their fills are final.
Nothing is ever inferred from prices the broker did not report.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal

from tcc.accounts.grouping import normalize_underlying
from tcc.bridge.schemas import TERMINAL_STATES, OrderIn
from tcc.domain.options import OptionRight
from tcc.domain.strategies import (
    STRATEGY_BIAS,
    STRATEGY_PRICE_EFFECT,
    Bias,
    LegSide,
    OptionLeg,
    PriceEffect,
    StrategyStructure,
    StrategyType,
    StructureError,
    StructureMetrics,
    analyze_structure,
)
from tcc.journal.models import JournalLeg, JournalTrade


@dataclass(frozen=True)
class OpenAction:
    order_ref: str
    underlying: str
    legs: list[JournalLeg]
    quantity: int
    entry_price: Decimal
    strategy_type: StrategyType | None
    metrics: StructureMetrics | None
    review_reason: str | None


@dataclass(frozen=True)
class ScaleInAction:
    order_ref: str
    trade: JournalTrade
    quantity: int
    price: Decimal
    at: datetime


@dataclass(frozen=True)
class ReduceAction:
    order_ref: str
    trade: JournalTrade
    quantity: int
    exit_price: Decimal
    """Per-unit net price, signed in the trade's own convention (debit to close a credit trade)."""
    at: datetime


@dataclass(frozen=True)
class ReviewAction:
    order_ref: str
    reason: str


@dataclass(frozen=True)
class IgnoreAction:
    order_ref: str
    reason: str
    final: bool
    """True when the order can never fill (terminal, nothing processed); False = wait."""


Action = OpenAction | ScaleInAction | ReduceAction | ReviewAction | IgnoreAction


def _legs(order: OrderIn) -> list[JournalLeg]:
    return [
        JournalLeg(
            side=LegSide(leg.side),
            right=OptionRight(leg.right),
            strike=leg.strike,
            expiration=leg.expiration,
            ratio=leg.ratio_quantity,
        )
        for leg in order.legs
    ]


def classify_structure(
    underlying: str, legs: list[JournalLeg], quantity: int, price: Decimal, direction: str | None
) -> tuple[StrategyType | None, StructureMetrics | None, str | None]:
    if any(leg.ratio != 1 for leg in legs):
        return None, None, "ratio legs are not a supported defined-risk structure"
    effect = PriceEffect(direction) if direction else None
    candidates = [st for st in StrategyType if effect is None or STRATEGY_PRICE_EFFECT[st] == effect]
    last_error = "no supported strategy matches these legs"
    for st in candidates:
        try:
            s = StrategyStructure(
                underlying=underlying,
                strategy_type=st,
                quantity=quantity,
                limit_price=price,
                legs=[
                    OptionLeg(side=leg.side, right=leg.right, strike=leg.strike, expiration=leg.expiration)
                    for leg in legs
                ],
            )
            return st, analyze_structure(s), None
        except (StructureError, ValueError) as e:
            last_error = str(e)
    return None, None, f"unclassified structure: {last_error}"


def _as_int_qty(q: Decimal) -> int | None:
    return int(q) if q == q.to_integral_value() else None


def _key(underlying: str, legs: list[JournalLeg]) -> tuple[str, list[tuple[str, Decimal, object, str]]]:
    return underlying, sorted((leg.right.value, leg.strike, leg.expiration, leg.side.value) for leg in legs)


def _flipped(legs: list[JournalLeg]) -> list[JournalLeg]:
    return [
        leg.model_copy(update={"side": LegSide.SELL if leg.side == LegSide.BUY else LegSide.BUY})
        for leg in legs
    ]


def reconcile_order(order: OrderIn, open_trades: list[JournalTrade]) -> Action:
    ref = order.broker_order_ref
    if order.state not in TERMINAL_STATES:
        return IgnoreAction(ref, f"state {order.state.value}: waiting for final fills", final=False)
    if order.processed_quantity == 0:
        return IgnoreAction(ref, f"state {order.state.value} with no fills", final=True)
    qty = _as_int_qty(order.processed_quantity)
    if qty is None or qty < 1:
        return ReviewAction(ref, "fractional filled quantity")
    price = order.average_net_fill_price
    assert price is not None  # schema guarantees it when processed_quantity > 0
    at = order.filled_at or order.updated_at
    underlying = normalize_underlying(order.legs[0].underlying, order.legs[0].option_root)
    legs = _legs(order)
    effects = {leg.position_effect for leg in order.legs}

    if effects == {"open"}:
        key = _key(underlying, legs)
        for t in open_trades:
            if t.remaining > 0 and _key(t.underlying, t.legs) == key:
                if t.price_effect is None:
                    return ReviewAction(ref, "adding to an unclassified trade needs review")
                return ScaleInAction(ref, t, qty, price, at)
        st, metrics, reason = classify_structure(underlying, legs, qty, price, order.direction)
        return OpenAction(ref, underlying, legs, qty, price, st, metrics, reason)

    if effects == {"close"}:
        key = _key(underlying, _flipped(legs))
        for t in open_trades:
            if _key(t.underlying, t.legs) != key or t.remaining <= 0:
                continue
            if qty > t.remaining:
                return ReviewAction(ref, f"closes {qty} but only {t.remaining} open; needs review")
            if t.price_effect is None:
                return ReviewAction(ref, "closing an unclassified trade needs review")
            # express the closing price in the trade's own convention
            closing_is_debit = order.direction == "debit" if order.direction else legs[0].side == LegSide.BUY
            if t.price_effect == PriceEffect.CREDIT:
                exit_price = price if closing_is_debit else -price
            else:
                exit_price = price if not closing_is_debit else -price
            return ReduceAction(ref, t, qty, exit_price, at)
        return ReviewAction(ref, "closing order matches no open journal trade")

    return ReviewAction(ref, "mixed open/close order (roll) needs review")


def bias_for(st: StrategyType | None) -> Bias | None:
    return STRATEGY_BIAS[st] if st else None
