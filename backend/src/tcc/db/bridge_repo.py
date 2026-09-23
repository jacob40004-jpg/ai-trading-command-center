"""Persistence for bridge imports, broker snapshots/orders and calendar coverage."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import date, datetime
from typing import Any

from sqlalchemy import and_, func, insert, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from tcc.db import schema as s
from tcc.domain.calendar import EconomicEvent, EventType
from tcc.risk.models import CalendarCoverage


class BridgeRepository:
    def __init__(self, engine: AsyncEngine) -> None:
        self.engine = engine

    # ------------------------------------------------------------------ imports
    async def find_import(self, payload_sha256: str) -> dict[str, Any] | None:
        t = s.bridge_imports
        async with self.engine.connect() as conn:
            row = (await conn.execute(select(t).where(t.c.payload_sha256 == payload_sha256))).first()
        return dict(row._mapping) if row else None

    @staticmethod
    async def _insert_import(conn: AsyncConnection, meta: dict[str, Any]) -> None:
        await conn.execute(insert(s.bridge_imports).values(**meta))

    async def recent_imports(self, limit: int = 20) -> list[dict[str, Any]]:
        t = s.bridge_imports
        async with self.engine.connect() as conn:
            rows = (await conn.execute(select(t).order_by(t.c.received_at.desc()).limit(limit))).all()
        return [dict(r._mapping) for r in rows]

    async def import_counts(self) -> dict[str, int]:
        t = s.bridge_imports
        async with self.engine.connect() as conn:
            rows = (await conn.execute(select(t.c.kind, func.count()).group_by(t.c.kind))).all()
        return {r[0]: int(r[1]) for r in rows}

    # ------------------------------------------------------------------ account / positions
    async def store_account_snapshot(self, meta: dict[str, Any], snap: dict[str, Any]) -> None:
        async with self.engine.begin() as conn:
            await self._insert_import(conn, meta)
            await conn.execute(insert(s.account_snapshots).values(**snap))

    async def store_positions(self, meta: dict[str, Any], rows: list[dict[str, Any]]) -> None:
        async with self.engine.begin() as conn:
            await self._insert_import(conn, meta)
            if rows:
                await conn.execute(insert(s.position_snapshots), rows)

    async def latest_account_snapshot(self, profile_id: str) -> dict[str, Any] | None:
        t = s.account_snapshots
        async with self.engine.connect() as conn:
            row = (
                await conn.execute(
                    select(t).where(t.c.profile_id == profile_id).order_by(t.c.as_of.desc()).limit(1)
                )
            ).first()
        return dict(row._mapping) if row else None

    async def account_snapshots_between(
        self, profile_id: str, start: datetime, end: datetime
    ) -> list[dict[str, Any]]:
        t = s.account_snapshots
        async with self.engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(t)
                    .where(and_(t.c.profile_id == profile_id, t.c.as_of >= start, t.c.as_of < end))
                    .order_by(t.c.as_of)
                )
            ).all()
        return [dict(r._mapping) for r in rows]

    async def latest_positions(self, profile_id: str) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        bi, ps = s.bridge_imports, s.position_snapshots
        async with self.engine.connect() as conn:
            head = (
                await conn.execute(
                    select(bi)
                    .where(and_(bi.c.profile_id == profile_id, bi.c.kind == "positions"))
                    .order_by(bi.c.captured_at.desc(), bi.c.received_at.desc())
                    .limit(1)
                )
            ).first()
            if head is None:
                return None, []
            rows = (
                await conn.execute(
                    select(ps).where(ps.c.import_id == head.import_id).order_by(ps.c.leg_index)
                )
            ).all()
        return dict(head._mapping), [dict(r._mapping) for r in rows]

    # ------------------------------------------------------------------ orders
    async def store_orders(self, meta: dict[str, Any], rows: list[dict[str, Any]]) -> int:
        """Upsert current order state. Returns how many orders are new or changed state."""
        t = s.broker_orders
        changed = 0
        async with self.engine.begin() as conn:
            await self._insert_import(conn, meta)
            for r in rows:
                existing = (
                    await conn.execute(
                        select(t.c.state, t.c.reconcile_status).where(
                            and_(
                                t.c.profile_id == r["profile_id"],
                                t.c.broker_order_ref == r["broker_order_ref"],
                            )
                        )
                    )
                ).first()
                if existing is None:
                    await conn.execute(
                        insert(t).values(**r, first_seen_at=r["last_seen_at"], reconcile_status="pending")
                    )
                    changed += 1
                    continue
                values = {k: v for k, v in r.items() if k not in ("profile_id", "broker_order_ref")}
                if existing.state != r["state"]:
                    changed += 1
                    if existing.reconcile_status in ("ignored",) and r["state"] == "filled":
                        values["reconcile_status"] = "pending"
                await conn.execute(
                    update(t)
                    .where(
                        and_(t.c.profile_id == r["profile_id"], t.c.broker_order_ref == r["broker_order_ref"])
                    )
                    .values(**values)
                )
        return changed

    async def orders(
        self, profile_id: str, limit: int = 200, status: str | None = None
    ) -> list[dict[str, Any]]:
        t = s.broker_orders
        stmt = select(t).where(t.c.profile_id == profile_id)
        if status:
            stmt = stmt.where(t.c.reconcile_status == status)
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt.order_by(t.c.updated_at.desc()).limit(limit))).all()
        return [dict(r._mapping) for r in rows]

    async def mark_order(
        self, profile_id: str, ref: str, status: str, note: str | None, trade_id: uuid.UUID | None
    ) -> None:
        t = s.broker_orders
        async with self.engine.begin() as conn:
            await conn.execute(
                update(t)
                .where(and_(t.c.profile_id == profile_id, t.c.broker_order_ref == ref))
                .values(reconcile_status=status, reconcile_note=note, journal_trade_id=trade_id)
            )

    # ------------------------------------------------------------------ calendar
    async def store_events(
        self,
        meta: dict[str, Any] | None,
        events: Sequence[dict[str, Any]],
        coverage: Sequence[dict[str, Any]],
    ) -> None:
        async with self.engine.begin() as conn:
            if meta is not None:
                await self._insert_import(conn, meta)
            if events:
                stmt = pg_insert(s.economic_events)
                stmt = stmt.on_conflict_do_update(
                    constraint="uq_economic_events_source_type_time_name",
                    set_={
                        c: stmt.excluded[c]
                        for c in (
                            "importance",
                            "country",
                            "category",
                            "consensus",
                            "prior",
                            "actual",
                            "revised",
                            "unit",
                            "import_id",
                            "received_at",
                        )
                    },
                )
                await conn.execute(stmt, list(events))
            for cov in coverage:
                stmt2 = pg_insert(s.calendar_coverage).values(**cov)
                stmt2 = stmt2.on_conflict_do_update(
                    index_elements=["source", "event_type"],
                    set_={
                        c: stmt2.excluded[c]
                        for c in ("covered_from", "covered_through", "refreshed_at", "import_id")
                    },
                )
                await conn.execute(stmt2)

    async def upsert_coverage(
        self,
        source: str,
        types: Sequence[EventType],
        covered_from: date,
        covered_through: date,
        refreshed_at: datetime,
    ) -> None:
        await self.store_events(
            None,
            [],
            [
                {
                    "source": source,
                    "event_type": t.value,
                    "covered_from": covered_from,
                    "covered_through": covered_through,
                    "refreshed_at": refreshed_at,
                    "import_id": None,
                }
                for t in types
            ],
        )

    async def coverage(self) -> list[CalendarCoverage]:
        t = s.calendar_coverage
        async with self.engine.connect() as conn:
            rows = (await conn.execute(select(t))).all()
        return [
            CalendarCoverage(
                event_type=EventType(r.event_type),
                source=r.source,
                covered_through=r.covered_through,
                refreshed_at=r.refreshed_at,
            )
            for r in rows
        ]

    async def events_between(self, start: datetime, end: datetime) -> list[dict[str, Any]]:
        t = s.economic_events
        async with self.engine.connect() as conn:
            rows = (
                await conn.execute(
                    select(t)
                    .where(and_(t.c.scheduled_at >= start, t.c.scheduled_at <= end))
                    .order_by(t.c.scheduled_at)
                )
            ).all()
        return [dict(r._mapping) for r in rows]

    @staticmethod
    def to_event(r: dict[str, Any]) -> EconomicEvent:
        from tcc.domain.calendar import Importance

        return EconomicEvent(
            event_type=EventType(r["event_type"]),
            name=r["name"],
            scheduled_at=r["scheduled_at"],
            importance=Importance(r["importance"]),
            source=r["source"],
        )
