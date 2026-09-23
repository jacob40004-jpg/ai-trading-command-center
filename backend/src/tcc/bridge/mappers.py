"""Client-side helpers that turn raw connector output into bridge payloads.

These run in (or on behalf of) the Claude bridge session, *before* data reaches TCC; the
server still validates everything independently. Only mappers verified against captured
real connector output live here.
"""

from __future__ import annotations

import re
from datetime import date, datetime
from decimal import ROUND_HALF_UP, Decimal
from typing import Any
from zoneinfo import ZoneInfo

from tcc.bridge.schemas import SCHEMA_VERSION

NY = ZoneInfo("America/New_York")
_UNIT_OK = frozenset({"%", "K", "M", "B"})
_FRACTION = re.compile(r"\.(\d{6})\d+")
_SIX = Decimal("0.000001")


class MappingError(ValueError):
    """The connector output cannot be mapped without guessing; nothing should be imported."""


def bigdata_calendar_to_import(
    raw_events: list[dict[str, Any]],
    *,
    countries: list[str],
    impacts: list[str] | None,
    categories: list[str] | None,
    start_date: date,
    end_date: date,
    captured_at: datetime,
) -> dict[str, Any]:
    """Map ``bigdata_events_calendar`` (economic_calendar) output to an import_economic_events payload.

    ``countries/impacts/categories/start_date/end_date`` must be exactly the filters used in the
    connector call: they determine which event types TCC may treat as covered.
    """
    events = []
    for e in raw_events:
        unit = e.get("metric_unit")
        events.append(
            {
                "name": e["name"],
                "country": e["country"],
                "category": e.get("category"),
                "impact": e["impact"],
                "scheduled_at": e["date"],
                "consensus": e.get("consensus"),
                "prior": e.get("previous"),
                "actual": e.get("actual"),
                "revised": e.get("revised"),
                "unit": unit if unit in _UNIT_OK else None,
            }
        )
    return {
        "schema_version": SCHEMA_VERSION,
        "source": "bigdata_via_claude",
        "captured_at": captured_at.isoformat(),
        "retrieved_with": ["bigdata_events_calendar"],
        "query": {
            "countries": countries,
            "impacts": impacts,
            "categories": categories,
            "start_date": start_date.isoformat(),
            "end_date": end_date.isoformat(),
        },
        "events": events,
    }


# ---------------------------------------------------------------------------- Robinhood
# Verified against the first real sync (2026-09-23); captured, sanitized payloads live in
# tests/fixtures/robinhood/. Robinhood facts these mappers rely on:
# * option ``average_price`` / ``intraday_average_open_price`` are PER CONTRACT and NEGATIVE for
#   short legs; positions carry no strike/right (resolved via get_option_instruments);
# * quotes carry nanosecond timestamps and an official prior close (``close``);
# * get_portfolio has no timestamp and no prior-close equity;
# * orders carry leg strike/expiration/type, per-leg executions, ``processed_premium`` in
#   dollars, and ``placed_agent``; a cancelled order can still have partial fills.


def _ts(value: str) -> str:
    """Normalize broker timestamps: truncate sub-microsecond digits, keep the offset."""
    return _FRACTION.sub(lambda m: "." + m.group(1), value.replace("Z", "+00:00"))


def _dec(value: Any) -> Decimal:
    return Decimal(str(value))


def _plain(d: Decimal) -> str:
    """Decimal as plain text without exponent (``Decimal('770').normalize()`` is ``7.7E+2``)."""
    return format(d.normalize(), "f")


def _per_share(per_contract: Any, multiplier: Decimal) -> str:
    return _plain((abs(_dec(per_contract)) / multiplier).quantize(_SIX, rounding=ROUND_HALF_UP))


def _data(raw: dict[str, Any]) -> dict[str, Any]:
    data = raw.get("data", raw)
    if not isinstance(data, dict):
        raise MappingError("connector output has no data object")
    return data


def _broker_envelope(
    *, account_number: str, profile_id: str, environment: str, captured_at: datetime, tools: list[str]
) -> dict[str, Any]:
    return {
        "schema_version": SCHEMA_VERSION,
        "source": "robinhood_via_claude",
        "environment": environment,
        "profile_id": profile_id,
        "account_number": account_number,
        "captured_at": captured_at.isoformat(),
        "retrieved_with": tools,
    }


def robinhood_account_snapshot(
    portfolio: dict[str, Any],
    realized_pnl: dict[str, Any] | None,
    *,
    account_number: str,
    captured_at: datetime,
    profile_id: str = "robinhood_live",
    environment: str = "live",
) -> dict[str, Any]:
    """``get_portfolio`` (+ ``get_realized_pnl`` span=day/week) -> import_account_snapshot.

    The portfolio response has no timestamp, so ``as_of`` is the capture time. Realized P/L for
    today is taken from the bucket covering today's New York date; a missing bucket or a null
    figure on a day with closing trades leaves it unknown (never zero-filled).
    """
    p = _data(portfolio)
    if p.get("currency") != "USD":
        raise MappingError("only USD accounts are supported")
    if p.get("total_value") is None:
        raise MappingError("portfolio has no total_value")
    tools = ["get_accounts", "get_portfolio"]
    out = _broker_envelope(
        account_number=account_number,
        profile_id=profile_id,
        environment=environment,
        captured_at=captured_at,
        tools=tools,
    )
    bp = p.get("buying_power") or {}
    out.update(
        as_of=captured_at.isoformat(),
        currency="USD",
        equity=str(_dec(p["total_value"])),
        cash=str(_dec(p["cash"])) if p.get("cash") is not None else None,
        buying_power=str(_dec(bp["buying_power"])) if bp.get("buying_power") is not None else None,
    )
    if realized_pnl is not None:
        tools.append("get_realized_pnl")
        r = _data(realized_pnl)
        if r.get("account_number") not in (None, account_number):
            raise MappingError("realized P/L belongs to a different account")
        today = captured_at.astimezone(NY).date()
        for b in r.get("data_points", []):
            start = datetime.fromisoformat(_ts(b["start_time"])).astimezone(NY)
            if start.date() != today:
                continue
            gain = b.get("realized_gain")
            if gain is None and int(b.get("number_of_trades") or 0) == 0:
                gain = "0"
            if gain is not None:
                out.update(realized_pnl_today=str(_dec(gain)), realized_pnl_date=today.isoformat())
            break
    return out


def robinhood_positions(
    positions: dict[str, Any],
    instruments: dict[str, Any],
    quotes: dict[str, Any] | None,
    *,
    account_number: str,
    captured_at: datetime,
    profile_id: str = "robinhood_live",
    environment: str = "live",
) -> dict[str, Any]:
    """``get_option_positions`` (nonzero) + ``get_option_instruments`` + ``get_option_quotes``.

    Legs without a quote carry no mark (TCC then treats their P/L as unknown). ``as_of`` is the
    oldest quote time, or the capture time when any leg has no quote.
    """
    inst = {i["id"]: i for i in _data(instruments).get("instruments", [])}
    qmap: dict[str, dict[str, Any]] = {}
    tools = ["get_option_positions", "get_option_instruments"]
    if quotes is not None:
        tools.append("get_option_quotes")
        for res in _data(quotes).get("results", []):
            q = res.get("quote") or {}
            if q.get("instrument_id"):
                qmap[q["instrument_id"]] = res
    legs = []
    quote_times: list[datetime] = []
    missing_quote = False
    for pos in _data(positions).get("positions", []):
        qty = _dec(pos["quantity"])
        if qty == 0:
            continue
        i = inst.get(pos["option_id"])
        if i is None:
            raise MappingError(f"no instrument for option position {pos['option_id']}")
        if i["expiration_date"] != pos["expiration_date"] or i["chain_symbol"] != pos["chain_symbol"]:
            raise MappingError("instrument does not match position")
        mult = _dec(pos["trade_value_multiplier"])
        leg: dict[str, Any] = {
            "instrument_type": "option",
            "underlying": pos["chain_symbol"],
            "option_root": i["chain_symbol"],
            "expiration": i["expiration_date"],
            "strike": _plain(_dec(i["strike_price"])),
            "right": i["type"],
            "side": pos["type"],
            "quantity": _plain(qty),
            "average_open_price_per_share": _per_share(pos["average_price"], mult),
            "multiplier": int(mult),
        }
        intraday = _dec(pos.get("intraday_quantity") or 0)
        leg["intraday_quantity"] = _plain(intraday)
        if intraday > 0:
            leg["intraday_average_open_price_per_share"] = _per_share(
                pos["intraday_average_open_price"], mult
            )
        res = qmap.get(pos["option_id"])
        if res is None:
            missing_quote = True
        else:
            q = res["quote"]
            if q.get("mark_price") is not None:
                leg["mark_price_per_share"] = _plain(_dec(q["mark_price"]))
            if q.get("updated_at"):
                quote_times.append(datetime.fromisoformat(_ts(q["updated_at"])))
            close = res.get("close")
            if close and close.get("price") is not None and not close.get("interpolated", True):
                leg["previous_close_price_per_share"] = _plain(_dec(close["price"]))
                leg["previous_close_date"] = close["date"]
        legs.append(leg)
    as_of = captured_at if missing_quote or not quote_times else min(quote_times)
    out = _broker_envelope(
        account_number=account_number,
        profile_id=profile_id,
        environment=environment,
        captured_at=captured_at,
        tools=tools,
    )
    out.update(as_of=as_of.isoformat(), legs=legs)
    return out


_ORDER_TYPES = {
    ("limit", "immediate"): "limit",
    ("market", "immediate"): "market",
    ("limit", "stop"): "stop_limit",
    ("market", "stop"): "stop_market",
}


def robinhood_orders(
    orders: dict[str, Any],
    *,
    account_number: str,
    captured_at: datetime,
    profile_id: str = "robinhood_live",
    environment: str = "live",
) -> dict[str, Any]:
    """``get_option_orders`` (all pages, merged) -> import_orders."""
    out_orders = []
    for o in _data(orders).get("orders", []):
        otype = _ORDER_TYPES.get((o["type"], o.get("trigger", "immediate")))
        if otype is None:
            raise MappingError(f"unknown order type {o['type']}/{o.get('trigger')}")
        mult = _dec(o.get("trade_value_multiplier") or 100)
        processed = _dec(o["processed_quantity"])
        fill_price = None
        if processed > 0:
            premium = _dec(o["processed_premium"])
            fill_price = _plain((premium / (processed * mult)).quantize(_SIX, rounding=ROUND_HALF_UP))
        executions = [
            datetime.fromisoformat(_ts(ex["timestamp"]))
            for leg in o["legs"]
            for ex in leg.get("executions", [])
        ]
        placed = o.get("placed_agent")
        out_orders.append(
            {
                "broker_order_ref": o["id"],
                "created_at": _ts(o["created_at"]),
                "updated_at": _ts(o["updated_at"]),
                "state": o["state"],
                "order_type": otype,
                "time_in_force": o.get("time_in_force"),
                "direction": o.get("direction"),
                "quantity": _plain(_dec(o["quantity"])),
                "processed_quantity": _plain(processed),
                "limit_price": _plain(_dec(o["price"]))
                if otype in ("limit", "stop_limit") and o.get("price") is not None
                else None,
                "average_net_fill_price": fill_price,
                "filled_at": max(executions).isoformat() if executions and processed > 0 else None,
                "placed_by": placed if placed in ("user", "agentic") else ("other" if placed else None),
                "legs": [
                    {
                        "side": leg["side"],
                        "position_effect": leg["position_effect"],
                        "option_root": o["chain_symbol"],
                        "underlying": o["chain_symbol"],
                        "expiration": leg["expiration_date"],
                        "strike": _plain(_dec(leg["strike_price"])),
                        "right": leg["option_type"],
                        "ratio_quantity": int(leg["ratio_quantity"]),
                    }
                    for leg in o["legs"]
                ],
                "strategy_hint": o.get("opening_strategy") or o.get("closing_strategy"),
            }
        )
    out = _broker_envelope(
        account_number=account_number,
        profile_id=profile_id,
        environment=environment,
        captured_at=captured_at,
        tools=["get_option_orders"],
    )
    out.update(as_of=captured_at.isoformat(), orders=out_orders)
    return out
