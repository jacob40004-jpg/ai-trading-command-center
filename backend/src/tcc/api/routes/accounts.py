from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from tcc.api.deps import Ctx
from tcc.autonomy.stages import CURRENT_STAGE, STAGE_DESCRIPTIONS, AutonomyStage, capabilities

router = APIRouter(prefix="/api", tags=["accounts"])


@router.get("/accounts/profiles")
async def profiles(ctx: Ctx) -> dict[str, Any]:
    return {
        "active_risk_profile": ctx.settings.account_profile,
        "profiles": [pf.profile.model_dump(mode="json") for pf in ctx.profiles.values()],
    }


@router.get("/system/autonomy")
async def autonomy() -> dict[str, Any]:
    return {
        "current_stage": CURRENT_STAGE.value,
        "capabilities": sorted(c.value for c in capabilities(CURRENT_STAGE)),
        "stages": [
            {"stage": s.value, "description": STAGE_DESCRIPTIONS[s], "current": s == CURRENT_STAGE}
            for s in AutonomyStage
        ],
        "execution": (
            "disabled: no execution service exists; advancing a stage requires a reviewed code change"
        ),
    }
