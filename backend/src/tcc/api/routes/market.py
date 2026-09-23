from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, HTTPException, Query

from tcc.api.deps import Ctx
from tcc.domain.market import Timeframe

router = APIRouter(prefix="/api/market", tags=["market"])


@router.get("/quotes")
async def quotes(ctx: Ctx, symbols: str | None = None) -> list[dict[str, Any]]:
    syms = [s.strip().upper() for s in symbols.split(",")] if symbols else None
    return [q.model_dump(mode="json") for q in await ctx.repo.latest_quotes(syms)]


@router.get("/bars/{symbol}")
async def bars(
    ctx: Ctx,
    symbol: str,
    timeframe: Timeframe = Timeframe.D1,
    days: int = Query(default=365, ge=1, le=365 * 10),
) -> dict[str, Any]:
    start = datetime.now(UTC) - timedelta(days=days)
    rows, source = await ctx.repo.get_bars(symbol, timeframe, start)
    if not rows:
        raise HTTPException(404, f"no {timeframe.value} bars stored for {symbol.upper()} yet")
    if timeframe == Timeframe.M1:
        # show the most recent session only
        last_day = rows[-1].ts.date()
        rows = [b for b in rows if b.ts.date() == last_day]
    return {
        "symbol": symbol.upper(),
        "timeframe": timeframe.value,
        "source": source,
        "quality": "end_of_day" if timeframe == Timeframe.D1 else "delayed",
        "bars": [b.model_dump(mode="json") for b in rows],
    }
