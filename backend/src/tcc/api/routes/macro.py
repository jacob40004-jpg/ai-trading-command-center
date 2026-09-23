from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Query

from tcc.api.deps import Ctx
from tcc.domain.calendar import EventType
from tcc.providers.fred import KNOWN_SERIES
from tcc.risk.policy import RiskPolicy

router = APIRouter(prefix="/api/macro", tags=["macro"])

YIELD_SERIES = ("DGS3MO", "DGS2", "DGS10", "DGS30", "T10Y2Y")


def _blackout_types(policy: RiskPolicy) -> set[EventType]:
    return {t for r in policy.event_blackouts for t in r.event_types}


@router.get("/events")
async def events(ctx: Ctx, days: int = Query(default=45, ge=1, le=365)) -> dict[str, Any]:
    now = datetime.now(UTC)
    evs = await ctx.repo.get_events(now - timedelta(days=7), now + timedelta(days=days))
    needed = _blackout_types(ctx.policy)
    coverage = ctx.ingestion.calendar_coverage
    return {
        "events": [e.model_dump(mode="json") for e in evs],
        "coverage": {t.value: coverage.get(t) for t in sorted(needed)},
        "missing_coverage": sorted(t.value for t in needed if t not in coverage),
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
