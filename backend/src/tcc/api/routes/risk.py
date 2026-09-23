"""Risk endpoints.

``POST /api/risk/evaluate`` is the single entry point for evaluating a proposal. The body
may contain only the proposed structure and rationale -- never account state, market
context, timestamps, verdicts or overrides (extra fields are rejected with 422).
There is no endpoint that places, stages, or transmits orders.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, HTTPException, Query

from tcc.accounts.providers import AccountUnavailable
from tcc.api.deps import Ctx
from tcc.app.risk_service import EvaluationResult, ProposalInput
from tcc.risk.models import AccountEnvironment, ProposalOrigin

router = APIRouter(prefix="/api/risk", tags=["risk"])


@router.get("/policy")
async def policy(ctx: Ctx) -> dict[str, Any]:
    return {"policy": ctx.policy.model_dump(mode="json"), "fingerprint": ctx.policy.fingerprint}


@router.get("/account")
async def account(ctx: Ctx) -> dict[str, Any]:
    prof = ctx.account_provider.profile
    try:
        state = await ctx.account_provider.get_account_state(datetime.now(UTC))
    except AccountUnavailable as e:
        raise HTTPException(409, str(e)) from None
    dev = prof.environment == AccountEnvironment.DEVELOPMENT
    return {
        "account": state.model_dump(mode="json"),
        "profile": prof.model_dump(mode="json"),
        "is_live_account": prof.environment == AccountEnvironment.LIVE,
        "note": "Development profile from config/profiles. Not a broker account."
        if dev
        else f"{prof.display_name}: built only from read-only bridge snapshots.",
    }


@router.post("/evaluate")
async def evaluate_proposal(ctx: Ctx, body: ProposalInput) -> EvaluationResult:
    # Proposals entered in the UI are human-originated. Agent proposals (Phase 5) use the
    # same service with ProposalOrigin.AGENT; neither path can bypass the engine.
    try:
        return await ctx.risk.submit(body, ProposalOrigin.HUMAN, datetime.now(UTC))
    except AccountUnavailable as e:
        # No usable account data: nothing is evaluated, nothing can be approved.
        raise HTTPException(409, str(e)) from None


@router.get("/decisions")
async def decisions(ctx: Ctx, limit: int = Query(default=25, ge=1, le=200)) -> list[dict[str, Any]]:
    return await ctx.repo.recent_decisions(limit)
