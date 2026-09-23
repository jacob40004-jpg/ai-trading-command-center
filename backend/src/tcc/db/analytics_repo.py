"""Stored IV observations (append-only) for reproducible IV rank / percentile."""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import and_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncEngine

from tcc.db import schema as s


class AnalyticsRepository:
    def __init__(self, engine: AsyncEngine) -> None:
        self.engine = engine

    async def record_iv(self, rows: list[dict[str, Any]]) -> int:
        """Insert observations; an identical (underlying, series, observed_at) is a no-op."""
        if not rows:
            return 0
        now = datetime.now(UTC)
        stmt = (
            pg_insert(s.iv_observations)
            .values([{**r, "recorded_at": now} for r in rows])
            .on_conflict_do_nothing(constraint="uq_iv_observations_series_time")
        )
        async with self.engine.begin() as conn:
            res = await conn.execute(stmt)
        return int(res.rowcount or 0)

    async def daily_series(
        self, underlying: str, series: str, since: date | None = None
    ) -> list[tuple[date, float]]:
        """Last observation per session date, oldest first."""
        t = s.iv_observations
        stmt = (
            select(t.c.session_date, t.c.value)
            .where(and_(t.c.underlying == underlying, t.c.series == series))
            .distinct(t.c.session_date)
            .order_by(t.c.session_date, t.c.observed_at.desc())
        )
        if since is not None:
            stmt = stmt.where(t.c.session_date >= since)
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt)).all()
        return [(r.session_date, float(r.value)) for r in rows]

    async def series_names(self, underlying: str) -> list[str]:
        t = s.iv_observations
        async with self.engine.connect() as conn:
            rows = (
                await conn.execute(select(t.c.series).where(t.c.underlying == underlying).distinct())
            ).all()
        return sorted(r.series for r in rows)

    async def chain_snapshot_ids(self, underlying: str) -> list[uuid.UUID]:
        cs = s.option_chain_snapshots
        async with self.engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(cs.c.id).where(cs.c.underlying == underlying).order_by(cs.c.fetched_at)
                )
            ).all()
        return [r.id for r in rows]
