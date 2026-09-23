"""Agent run/step persistence (append-only)."""

from __future__ import annotations

import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import and_, func, insert, select
from sqlalchemy.ext.asyncio import AsyncEngine

from tcc.db import schema as s


class AgentRepository:
    def __init__(self, engine: AsyncEngine) -> None:
        self.engine = engine

    async def add_step(self, row: dict[str, Any]) -> None:
        async with self.engine.begin() as conn:
            await conn.execute(insert(s.agent_steps).values(**row))

    async def add_run(self, row: dict[str, Any]) -> None:
        async with self.engine.begin() as conn:
            await conn.execute(insert(s.agent_runs).values(**row))

    async def cached_step(self, cache_key: str, since: datetime) -> dict[str, Any] | None:
        """Latest successful, non-cached step with this key since ``since``."""
        t = s.agent_steps
        async with self.engine.connect() as conn:
            row = (
                await conn.execute(
                    select(t)
                    .where(
                        and_(
                            t.c.cache_key == cache_key,
                            t.c.status == "ok",
                            t.c.cached_from.is_(None),
                            t.c.created_at >= since,
                        )
                    )
                    .order_by(t.c.created_at.desc())
                    .limit(1)
                )
            ).first()
        return dict(row._mapping) if row else None

    async def tokens_and_cost_since(self, since: datetime) -> tuple[int, float]:
        t = s.agent_steps
        async with self.engine.connect() as conn:
            rows = (await conn.execute(select(t.c.usage, t.c.cost_usd).where(t.c.created_at >= since))).all()
        tokens = sum(sum(int(v) for v in (r.usage or {}).values()) for r in rows)
        cost = sum(float(r.cost_usd) for r in rows if r.cost_usd is not None)
        return tokens, cost

    async def runs(self, limit: int = 50) -> list[dict[str, Any]]:
        t = s.agent_runs
        async with self.engine.connect() as conn:
            rows = (await conn.execute(select(t).order_by(t.c.started_at.desc()).limit(limit))).all()
        return [dict(r._mapping) for r in rows]

    async def run(self, run_id: uuid.UUID) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        r, st = s.agent_runs, s.agent_steps
        async with self.engine.connect() as conn:
            head = (await conn.execute(select(r).where(r.c.run_id == run_id))).first()
            steps = (
                await conn.execute(select(st).where(st.c.run_id == run_id).order_by(st.c.created_at))
            ).all()
        return (dict(head._mapping) if head else None), [dict(x._mapping) for x in steps]

    async def count_runs_since(self, since: datetime) -> int:
        t = s.agent_runs
        async with self.engine.connect() as conn:
            return int(
                (await conn.execute(select(func.count()).where(t.c.started_at >= since))).scalar() or 0
            )
