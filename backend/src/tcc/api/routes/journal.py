"""Trade journal endpoints (records and analysis only; nothing here places or sends orders)."""

from __future__ import annotations

import uuid
from typing import Any

from fastapi import APIRouter, HTTPException, Query

from tcc.api.deps import Ctx
from tcc.app.journal_service import AnnotateInput, CloseTradeInput, JournalError, ManualTradeInput
from tcc.journal.analytics import JournalAnalytics
from tcc.journal.models import JournalTrade, TradeStatus

router = APIRouter(prefix="/api/journal", tags=["journal"])


def _err(e: JournalError) -> HTTPException:
    return HTTPException(404 if "not found" in str(e) else 422, str(e))


@router.get("/trades")
async def trades(
    ctx: Ctx,
    profile_id: str,
    status: TradeStatus | None = None,
    limit: int = Query(default=200, ge=1, le=2000),
) -> list[JournalTrade]:
    if profile_id not in ctx.profiles:
        raise HTTPException(404, f"unknown profile {profile_id}")
    return await ctx.journal_repo.list_trades(profile_id, status, limit=limit)


@router.get("/trades/{trade_id}")
async def trade(ctx: Ctx, trade_id: uuid.UUID) -> dict[str, Any]:
    t = await ctx.journal_repo.get_trade(trade_id)
    if t is None:
        raise HTTPException(404, "trade not found")
    return {
        "trade": t.model_dump(mode="json"),
        "context": await ctx.journal_repo.get_context(trade_id),
        "violations": await ctx.journal_repo.violations(trade_id=trade_id),
    }


@router.post("/trades")
async def create_trade(ctx: Ctx, body: ManualTradeInput) -> JournalTrade:
    try:
        return await ctx.journal.create_manual(body)
    except JournalError as e:
        raise _err(e) from None


@router.post("/trades/{trade_id}/close")
async def close_trade(ctx: Ctx, trade_id: uuid.UUID, body: CloseTradeInput) -> JournalTrade:
    try:
        return await ctx.journal.close(trade_id, body)
    except JournalError as e:
        raise _err(e) from None


@router.post("/trades/{trade_id}/annotate")
async def annotate_trade(ctx: Ctx, trade_id: uuid.UUID, body: AnnotateInput) -> JournalTrade:
    try:
        return await ctx.journal.annotate(trade_id, body)
    except JournalError as e:
        raise _err(e) from None


@router.get("/analytics")
async def analytics(ctx: Ctx, profile_id: str) -> JournalAnalytics:
    try:
        return await ctx.journal.analytics(profile_id)
    except JournalError as e:
        raise _err(e) from None


@router.get("/violations")
async def violations(ctx: Ctx, profile_id: str) -> list[dict[str, Any]]:
    if profile_id not in ctx.profiles:
        raise HTTPException(404, f"unknown profile {profile_id}")
    return await ctx.journal_repo.violations(profile_id)
