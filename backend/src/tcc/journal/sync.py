"""Broker order -> journal reconciliation (pure, deterministic, idempotent by order ref).

Only FILLED orders are reconciled:
* all legs ``open``  -> open a journal trade (strategy classified by the structure analyzer)
* all legs ``close`` -> close the matching open trade (same legs, opposite sides, same qty)
* anything else (rolls, partial closes, unmatched closes) -> flagged for manual review.
Nothing is ever inferred from prices the broker did not report.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal

from tcc.accounts.grouping import normalize_underlying
from tcc.bridge.schemas import OrderIn, OrderState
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
class CloseAction:
    order_ref: str
    trade: JournalTrade
    exit_price: Decimal
    """Per-unit net price, signed in the trade's own convention (debit to close a credit trade)."""


@dataclass(frozen=True)
class ReviewAction:
    order_ref: str
    reason: str


@dataclass(frozen=True)
class IgnoreAction:
    order_ref: str
    reason: str


Action = OpenAction | CloseAction | ReviewAction | IgnoreAction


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


def reconcile_order(order: OrderIn, open_trades: list[JournalTrade]) -> Action:
    if order.state != OrderState.FILLED:
        return IgnoreAction(order.broker_order_ref, f"state {order.state.value}")
    qty = _as_int_qty(order.processed_quantity)
    if qty is None or qty < 1:
        return ReviewAction(order.broker_order_ref, "fractional or zero filled quantity")
    price = order.average_net_fill_price
    assert price is not None  # schema guarantees for filled orders
    underlying = normalize_underlying(order.legs[0].underlying, order.legs[0].option_root)
    legs = _legs(order)
    effects = {leg.position_effect for leg in order.legs}

    if effects == {"open"}:
        st, metrics, reason = classify_structure(underlying, legs, qty, price, order.direction)
        return OpenAction(order.broker_order_ref, underlying, legs, qty, price, st, metrics, reason)

    if effects == {"close"}:
        key = sorted(
            (leg.right.value, leg.strike, leg.expiration, "buy" if leg.side == LegSide.SELL else "sell")
            for leg in legs
        )
        for t in open_trades:
            if t.underlying != underlying:
                continue
            tkey = sorted((leg.right.value, leg.strike, leg.expiration, leg.side.value) for leg in t.legs)
            if tkey != key:
                continue
            if qty != t.quantity:
                return ReviewAction(
                    order.broker_order_ref, f"partial close ({qty} of {t.quantity}) needs review"
                )
            if t.price_effect is None:
                return ReviewAction(order.broker_order_ref, "closing an unclassified trade needs review")
            # express the closing price in the trade's own convention
            closing_is_debit = order.direction == "debit" if order.direction else legs[0].side == LegSide.BUY
            if t.price_effect == PriceEffect.CREDIT:
                exit_price = price if closing_is_debit else -price
            else:
                exit_price = price if not closing_is_debit else -price
            return CloseAction(order.broker_order_ref, t, exit_price)
        return ReviewAction(order.broker_order_ref, "closing order matches no open journal trade")

    return ReviewAction(order.broker_order_ref, "mixed open/close order (roll) needs review")


def bias_for(st: StrategyType | None) -> Bias | None:
    return STRATEGY_BIAS[st] if st else None
