"""Today's account P/L from broker snapshots (pure, deterministic, fail-closed).

Robinhood's connector reports no prior-close equity (first real sync, 2026-09-23), so TCC
builds today's P/L from broker-reported components:

    day P/L = broker realized P/L for today (``get_realized_pnl``)
            + for each open leg: overnight qty x (mark - official prior close)
                                 + intraday qty x (mark - intraday average open)
              (signed: long +, short -; times the contract multiplier)

and start-of-day equity = current equity - day P/L. When the broker does report prior-close
equity, that is used directly. Any missing input (no realized figure for today, a leg without
a mark, an overnight leg without a prior close) makes today's P/L **unknown**: callers must
refuse to evaluate rather than assume zero.

Basis caveat: the broker's realized figure is measured against cost basis, so for a position
opened before today and closed today it includes P/L accrued on earlier days.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

CENT = Decimal("0.01")


def previous_weekday(d: date) -> date:
    """Prior trading day, weekends skipped. Exchange holidays are not modeled: on the day after a
    holiday this fails closed (P/L unknown) rather than guessing."""
    d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


@dataclass(frozen=True)
class DayPnl:
    basis: str  # "broker_prior_close" | "components"
    start_of_day_equity: Decimal
    day_pnl: Decimal
    realized_today: Decimal | None
    open_change_today: Decimal | None


@dataclass(frozen=True)
class DayPnlUnknown:
    reason: str


def _d(v: Any) -> Decimal | None:
    return None if v is None else Decimal(str(v))


def day_pnl(snapshot: dict[str, Any], legs: list[dict[str, Any]], today: date) -> DayPnl | DayPnlUnknown:
    equity = Decimal(str(snapshot["equity"]))
    prev = _d(snapshot.get("equity_previous_close"))
    if prev is not None:
        return DayPnl("broker_prior_close", prev, (equity - prev).quantize(CENT), None, None)

    realized = _d(snapshot.get("realized_pnl_today"))
    if realized is None or snapshot.get("realized_pnl_date") != today:
        return DayPnlUnknown("no broker realized P/L for today in the latest account snapshot")
    change = Decimal(0)
    for i, leg in enumerate(legs):
        qty = Decimal(str(leg["quantity"]))
        mark = _d(leg.get("mark_price"))
        intraday = _d(leg.get("intraday_quantity"))
        if mark is None:
            return DayPnlUnknown(f"position leg {i} has no mark")
        if intraday is None:
            return DayPnlUnknown(f"position leg {i} has no intraday quantity")
        overnight = qty - intraday
        per_share = Decimal(0)
        if overnight > 0:
            close = _d(leg.get("previous_close_price"))
            close_date = leg.get("previous_close_date")
            expected = previous_weekday(today)
            if close is None or close_date is None or close_date != expected:
                return DayPnlUnknown(
                    f"position leg {i} prior close is dated {close_date}, expected {expected} "
                    "(pre-market or stale quotes: the broker has not rolled to today yet)"
                )
            per_share += overnight * (mark - close)
        if intraday > 0:
            opened = _d(leg.get("intraday_average_open_price"))
            if opened is None:
                return DayPnlUnknown(f"position leg {i} has no intraday open price")
            per_share += intraday * (mark - opened)
        sign = 1 if leg["side"] == "long" else -1
        change += sign * per_share * int(leg["multiplier"])
    change = change.quantize(CENT, ROUND_HALF_UP)
    total = (realized + change).quantize(CENT, ROUND_HALF_UP)
    return DayPnl("components", (equity - total).quantize(CENT), total, realized, change)
