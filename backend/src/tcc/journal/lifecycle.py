"""Position lifecycle for journal trades (pure, deterministic).

A journal trade is one position in one structure (same legs) from its first opening fill until
its quantity returns to zero. Real Robinhood history (first sync, 2026-09-23) showed traders
scale in (several opening orders into one spread) and scale out (partial closes, including a
cancelled order with a partial fill), and that Robinhood realizes P/L **first-in, first-out**.
These functions reproduce the broker's realized figures exactly from fills.
"""

from __future__ import annotations

from datetime import datetime
from decimal import ROUND_HALF_UP, Decimal

from tcc.domain.strategies import PriceEffect
from tcc.journal.models import Fill, FillKind, JournalTrade, Lot, TradeStatus, outcome_for

CENT = Decimal("0.01")
PRICE_Q = Decimal("0.000001")
MULTIPLIER = 100


class LifecycleError(ValueError):
    pass


def _wavg(fills: list[Fill]) -> Decimal:
    qty = sum(f.quantity for f in fills)
    return (sum((f.price * f.quantity for f in fills), Decimal(0)) / qty).quantize(PRICE_Q, ROUND_HALF_UP)


def initial(t: JournalTrade, order_ref: str | None) -> JournalTrade:
    """Attach the opening lot and fill to a freshly built trade."""
    return t.model_copy(
        update={
            "open_quantity": t.quantity,
            "lots": [
                Lot(quantity=t.quantity, price=t.entry_price, opened_at=t.opened_at, order_ref=order_ref)
            ],
            "fills": [
                Fill(
                    kind=FillKind.OPEN,
                    quantity=t.quantity,
                    price=t.entry_price,
                    at=t.opened_at,
                    order_ref=order_ref,
                )
            ],
        }
    )


def _lots(t: JournalTrade) -> list[Lot]:
    if t.lots:
        return list(t.lots)
    if t.remaining > 0:  # legacy row without lots
        return [Lot(quantity=t.remaining, price=t.entry_price, opened_at=t.opened_at)]
    return []


def _fills(t: JournalTrade) -> list[Fill]:
    if t.fills:
        return list(t.fills)
    return [Fill(kind=FillKind.OPEN, quantity=t.quantity, price=t.entry_price, at=t.opened_at)]


def open_average(t: JournalTrade) -> Decimal:
    lots = _lots(t)
    if not lots:
        raise LifecycleError("position has no open lots")
    q = sum(lot.quantity for lot in lots)
    return (sum((lot.price * lot.quantity for lot in lots), Decimal(0)) / q).quantize(PRICE_Q, ROUND_HALF_UP)


def adds_to_loser(t: JournalTrade, add_price: Decimal) -> bool:
    """True when an add proves the existing position was losing at that moment.

    The add's fill price is the market price of the same structure. A credit position is
    underwater when that price is above its average credit; a debit position when below.
    """
    avg = open_average(t)
    if t.price_effect == PriceEffect.CREDIT:
        return add_price > avg
    if t.price_effect == PriceEffect.DEBIT:
        return add_price < avg
    return False


def add(t: JournalTrade, quantity: int, price: Decimal, at: datetime, order_ref: str | None) -> JournalTrade:
    if t.status != TradeStatus.OPEN or t.remaining <= 0:
        raise LifecycleError("can only add to an open position")
    if quantity < 1:
        raise LifecycleError("quantity must be positive")
    lots = [*_lots(t), Lot(quantity=quantity, price=price, opened_at=at, order_ref=order_ref)]
    fills = [*_fills(t), Fill(kind=FillKind.ADD, quantity=quantity, price=price, at=at, order_ref=order_ref)]
    opens = [f for f in fills if f.kind in (FillKind.OPEN, FillKind.ADD)]
    return t.model_copy(
        update={
            "quantity": t.quantity + quantity,
            "open_quantity": t.remaining + quantity,
            "entry_price": _wavg(opens),
            "lots": lots,
            "fills": fills,
            "broker_order_refs": [*t.broker_order_refs, order_ref] if order_ref else t.broker_order_refs,
        }
    )


def reduce(
    t: JournalTrade,
    quantity: int,
    price: Decimal,
    at: datetime,
    order_ref: str | None,
    fees: Decimal = Decimal(0),
    reason: str = "",
) -> tuple[JournalTrade, Decimal]:
    """Close ``quantity`` units FIFO at ``price`` (trade convention). Returns (trade, realized piece)."""
    if t.status != TradeStatus.OPEN:
        raise LifecycleError(f"trade is {t.status.value}, not open")
    if t.price_effect is None:
        raise LifecycleError("cannot compute P/L for an unclassified trade")
    if quantity < 1 or quantity > t.remaining:
        raise LifecycleError(f"cannot close {quantity} of {t.remaining} open")
    if at < t.opened_at:
        raise LifecycleError("closing fill is before the position opened")
    lots = _lots(t)
    left, piece = quantity, Decimal(0)
    while left:
        lot = lots[0]
        q = min(left, lot.quantity)
        per_unit = (lot.price - price) if t.price_effect == PriceEffect.CREDIT else (price - lot.price)
        piece += per_unit * q * MULTIPLIER
        left -= q
        if q == lot.quantity:
            lots.pop(0)
        else:
            lots[0] = lot.model_copy(update={"quantity": lot.quantity - q})
    piece = (piece - fees).quantize(CENT, ROUND_HALF_UP)
    remaining = t.remaining - quantity
    final = remaining == 0
    fills = [
        *_fills(t),
        Fill(
            kind=FillKind.CLOSE if final else FillKind.REDUCE,
            quantity=quantity,
            price=price,
            at=at,
            order_ref=order_ref,
            realized_pnl=piece,
        ),
    ]
    closes = [f for f in fills if f.kind in (FillKind.REDUCE, FillKind.CLOSE)]
    total = ((t.realized_pnl or Decimal(0)) + piece).quantize(CENT, ROUND_HALF_UP)
    upd: dict[str, object] = {
        "open_quantity": remaining,
        "lots": lots,
        "fills": fills,
        "exit_price": _wavg(closes),
        "realized_pnl": total,
        "fees": t.fees + fees,
        "broker_order_refs": [*t.broker_order_refs, order_ref] if order_ref else t.broker_order_refs,
    }
    if final:
        upd.update(status=TradeStatus.CLOSED, closed_at=at, outcome=outcome_for(total), exit_reason=reason)
    return t.model_copy(update=upd), piece
