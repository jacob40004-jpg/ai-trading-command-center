"""Risk endpoints.

``POST /api/risk/evaluate`` is the single entry point for evaluating a proposal. The body
may contain only the proposed structure and rationale -- never account state, market
context, timestamps, verdicts or overrides (extra fields are rejected with 422).
There is no endpoint that places, stages, or transmits orders.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Query

from tcc.api.deps import Ctx
from tcc.app.risk_service import EvaluationResult, ProposalInput
from tcc.risk.models import ProposalOrigin

router = APIRouter(prefix="/api/risk", tags=["risk"])


@router.get("/policy")
async def policy(ctx: Ctx) -> dict[str, Any]:
    return {"policy": ctx.policy.model_dump(mode="json"), "fingerprint": ctx.policy.fingerprint}


@router.get("/account")
async def account(ctx: Ctx) -> dict[str, Any]:
    state = await ctx.account_provider.get_account_state(datetime.now(UTC))
    return {
        "account": state.model_dump(mode="json"),
        "is_live_account": False,
        "note": "Development profile from config/profiles/dev.yaml. Not a broker account.",
    }


@router.post("/evaluate")
async def evaluate_proposal(ctx: Ctx, body: ProposalInput) -> EvaluationResult:
    # Proposals entered in the UI are human-originated. Agent proposals (Phase 5) use the
    # same service with ProposalOrigin.AGENT; neither path can bypass the engine.
    return await ctx.risk.submit(body, ProposalOrigin.HUMAN, datetime.now(UTC))


@router.get("/decisions")
async def decisions(ctx: Ctx, limit: int = Query(default=25, ge=1, le=200)) -> list[dict[str, Any]]:
    return await ctx.repo.recent_decisions(limit)
