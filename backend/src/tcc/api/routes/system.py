from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter

from tcc import __version__
from tcc.api.deps import Ctx
from tcc.app.container import broker_status_dict
from tcc.autonomy.stages import CURRENT_STAGE

router = APIRouter(prefix="/api", tags=["system"])


@router.get("/health")
async def health(ctx: Ctx) -> dict[str, Any]:
    try:
        db_ok = await ctx.repo.ping()
    except Exception:
        db_ok = False
    return {
        "status": "ok" if db_ok else "degraded",
        "database": db_ok,
        "version": __version__,
        "time": datetime.now(UTC),
    }


@router.get("/system/status")
async def system_status(ctx: Ctx) -> dict[str, Any]:
    return {
        "version": __version__,
        "time": datetime.now(UTC),
        "bind": {"host": ctx.settings.host, "port": ctx.settings.port},
        "ingestion": [js.as_dict() for js in ctx.ingestion.status.values()],
        "calendar_coverage": [c.model_dump(mode="json") for c in await ctx.bridge_repo.coverage()],
        "broker": broker_status_dict(ctx.broker),
        "account_source": ctx.account_provider.provider_id,
        "account_profile": {
            "profile_id": ctx.account_provider.profile.profile_id,
            "environment": ctx.account_provider.profile.environment.value,
            "display_name": ctx.account_provider.profile.display_name,
        },
        "autonomy_stage": CURRENT_STAGE.value,
        "bridge_enabled": ctx.bridge.enabled,
        "risk_policy": {
            "policy_id": ctx.policy.policy_id,
            "version": ctx.policy.version,
            "fingerprint": ctx.policy.fingerprint,
        },
        "data_sources": [
            {
                "id": "cboe_delayed",
                "provides": "SPX/SPY/VIX/QQQ/IWM quotes, option chains, bars",
                "quality": "delayed ~15 min",
                "key_required": False,
            },
            {"id": "fred", "provides": "Treasury yields", "quality": "end of day", "key_required": False},
            {
                "id": "federal_reserve",
                "provides": "FOMC meeting calendar",
                "quality": "official schedule",
                "key_required": False,
            },
            {
                "id": "manual_calendar",
                "provides": "CPI/PPI/NFP/PCE (user-maintained)",
                "quality": "manual",
                "key_required": False,
            },
            {
                "id": "alpha_vantage",
                "provides": "optional ETF quotes",
                "configured": ctx.settings.alpha_vantage_api_key is not None,
                "key_required": True,
            },
        ],
    }
