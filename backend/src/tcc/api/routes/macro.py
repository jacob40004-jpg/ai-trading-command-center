from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Query

from tcc.api.deps import Ctx
from tcc.providers.fred import KNOWN_SERIES

router = APIRouter(prefix="/api/macro", tags=["macro"])

YIELD_SERIES = ("DGS3MO", "DGS2", "DGS10", "DGS30", "T10Y2Y")


@router.get("/events")
async def events(ctx: Ctx, days: int = Query(default=45, ge=1, le=365)) -> dict[str, Any]:
    now = datetime.now(UTC)
    rows = await ctx.bridge_repo.events_between(now - timedelta(days=7), now + timedelta(days=days))
    needed = ctx.policy.blackout_event_types()
    max_age = timedelta(hours=ctx.policy.calendar.max_coverage_age_hours)
    today = now.date()
    status: dict[str, Any] = {}
    for t in sorted(needed):
        entries = [c for c in await ctx.bridge_repo.coverage() if c.event_type == t]
        fresh = [c for c in entries if now - c.refreshed_at <= max_age and c.covered_through >= today]
        status[t.value] = {
            "covered": bool(fresh),
            "sources": [
                {
                    "source": c.source,
                    "covered_through": c.covered_through,
                    "refreshed_at": c.refreshed_at,
                    "stale": now - c.refreshed_at > max_age,
                }
                for c in entries
            ],
        }
    keep = (
        "event_type",
        "name",
        "scheduled_at",
        "importance",
        "source",
        "country",
        "category",
        "consensus",
        "prior",
        "actual",
        "revised",
        "unit",
        "received_at",
    )
    return {
        "events": [{k: r[k] for k in keep} for r in rows],
        "coverage": status,
        "missing_coverage": sorted(k for k, v in status.items() if not v["covered"]),
        "max_coverage_age_hours": ctx.policy.calendar.max_coverage_age_hours,
    }


@router.get("/yields")
async def yields(ctx: Ctx, days: int = Query(default=365, ge=7, le=3650)) -> dict[str, Any]:
    start = (datetime.now(UTC) - timedelta(days=days)).date()
    out = []
    for sid in YIELD_SERIES:
        pts = await ctx.repo.get_series(sid, start)
        title, units = KNOWN_SERIES.get(sid, (sid, ""))
        out.append(
            {
                "series_id": sid,
                "title": title,
                "units": units,
                "source": pts[-1][2] if pts else None,
                "quality": "end_of_day",
                "points": [{"date": d, "value": v} for d, v, _ in pts],
            }
        )
    return {"series": out}
