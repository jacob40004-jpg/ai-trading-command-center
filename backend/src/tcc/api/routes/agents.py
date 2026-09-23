"""Stage B agent runs (advisory). No route here, or anywhere, can execute a trade."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from tcc.api.deps import Ctx
from tcc.app.agent_service import AgentsUnavailable

router = APIRouter(prefix="/api/agents", tags=["agents"])


class RunRequest(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    underlying: str = Field(pattern=r"^[A-Z]{1,6}$")
    mode: Literal["analysis", "proposal"] = "analysis"


@router.get("/status")
async def status(ctx: Ctx) -> dict[str, Any]:
    return ctx.agents.status()


@router.post("/runs")
async def start_run(ctx: Ctx, body: RunRequest) -> dict[str, Any]:
    try:
        return await ctx.agents.run(body.underlying, body.mode, datetime.now(UTC), requested_by="human:ui")
    except AgentsUnavailable as e:
        raise HTTPException(409, str(e)) from None


@router.post("/explanations/{decision_id}")
async def explain(ctx: Ctx, decision_id: uuid.UUID) -> dict[str, Any]:
    try:
        return await ctx.agents.explain_decision(decision_id, datetime.now(UTC), requested_by="human:ui")
    except AgentsUnavailable as e:
        raise HTTPException(409, str(e)) from None


@router.get("/runs")
async def runs(ctx: Ctx, limit: int = 30) -> list[dict[str, Any]]:
    return await ctx.agents.list_runs(min(max(limit, 1), 200))


@router.get("/runs/{run_id}")
async def run(ctx: Ctx, run_id: uuid.UUID) -> dict[str, Any]:
    head, steps = await ctx.agents.get_run(run_id)
    if head is None:
        raise HTTPException(404, "run not found")
    return {"run": head, "steps": steps}
