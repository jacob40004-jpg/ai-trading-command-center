"""Robinhood market data via the read-only MCP gateway.

This adapter only ever receives a ``ReadOnlyMcpGateway``; it cannot reach write tools.
Account/position mapping into ``AccountState`` lands with the journal (Phase 2).
"""

from __future__ import annotations

import re
from datetime import UTC, datetime
from typing import Any

from tcc.domain.market import InstrumentType, Quote
from tcc.domain.provenance import DataQuality, Provenance
from tcc.gateway.mcp_gateway import ReadOnlyMcpGateway
from tcc.providers.base import ProviderError

PROVIDER_ID = "robinhood_mcp"


def _f(v: Any) -> float | None:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if x != 0 else None


_FRACTION = re.compile(r"\.(\d+)")


def _ts(v: Any) -> datetime | None:
    if not v:
        return None
    s = str(v).replace("Z", "+00:00")
    # Robinhood emits nanoseconds; Python supports microseconds.
    s = _FRACTION.sub(lambda m: "." + m.group(1)[:6], s, count=1)
    dt = datetime.fromisoformat(s)
    return dt if dt.tzinfo else None


def parse_equity_quotes(payload: Any, fetched_at: datetime) -> list[Quote]:
    try:
        results = payload["data"]["results"]
    except (KeyError, TypeError) as e:
        raise ProviderError("robinhood: unexpected get_equity_quotes payload") from e
    out = []
    for r in results:
        q = r.get("quote") or {}
        if q.get("state") != "active" or not q.get("has_traded", False):
            continue
        reg_t, ext_t = _ts(q.get("venue_last_trade_time")), _ts(q.get("venue_last_non_reg_trade_time"))
        use_ext = ext_t is not None and (reg_t is None or ext_t > reg_t)
        last = _f(q.get("last_non_reg_trade_price") if use_ext else q.get("last_trade_price"))
        last_at = ext_t if use_ext else reg_t
        prev = _f(q.get("adjusted_previous_close"))
        change = (last - prev) if last is not None and prev else None
        out.append(
            Quote(
                symbol=str(q.get("symbol", "")).upper(),
                instrument_type=InstrumentType.ETF,
                last=last,
                bid=_f(q.get("bid_price")),
                ask=_f(q.get("ask_price")),
                prev_close=prev,
                change=change,
                change_pct=(change / prev * 100) if change is not None and prev else None,
                last_trade_at=last_at,
                provenance=Provenance(
                    source=PROVIDER_ID,
                    fetched_at=fetched_at,
                    as_of=max(t for t in (last_at, _ts(q.get("venue_bid_time"))) if t is not None)
                    if last_at or q.get("venue_bid_time")
                    else None,
                    quality=DataQuality.REALTIME,
                    notes="extended-hours trade" if use_ext else None,
                ),
            )
        )
    return out


class RobinhoodMcpProvider:
    provider_id = PROVIDER_ID

    def __init__(self, gateway: ReadOnlyMcpGateway) -> None:
        self._gw = gateway

    async def get_quotes(self, symbols: list[str]) -> list[Quote]:
        payload = await self._gw.call_tool("get_equity_quotes", {"symbols": symbols})
        return parse_equity_quotes(payload, datetime.now(UTC))
