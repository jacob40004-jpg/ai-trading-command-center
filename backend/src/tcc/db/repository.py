"""Async persistence for market data, calendar, policies, proposals, decisions and audit."""

from __future__ import annotations

import uuid
from collections.abc import Sequence
from datetime import UTC, date, datetime
from typing import Any

from sqlalchemy import and_, func, insert, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from tcc.db import schema as s
from tcc.domain.calendar import EconomicEvent, EventType, Importance
from tcc.domain.market import Bar, BarSeries, InstrumentType, Quote, Timeframe
from tcc.domain.options import OptionChainSnapshot, OptionQuote, parse_occ_symbol
from tcc.domain.provenance import DataQuality, Provenance
from tcc.risk.models import RiskDecision, TradeProposal
from tcc.risk.policy import RiskPolicy


class PolicyVersionConflict(RuntimeError):
    """A known (policy_id, version) was loaded with different contents."""


def make_engine(url: str) -> AsyncEngine:
    return create_async_engine(url, pool_pre_ping=True, pool_size=5, max_overflow=5)


def _prov_cols(p: Provenance) -> dict[str, Any]:
    return {
        "source": p.source,
        "quality": p.quality.value,
        "fetched_at": p.fetched_at,
        "as_of": p.as_of,
        "delay_seconds": p.delay_seconds,
    }


def _prov_from_row(r: Any, notes: str | None = None) -> Provenance:
    return Provenance(
        source=r.source,
        quality=DataQuality(r.quality),
        fetched_at=r.fetched_at,
        as_of=r.as_of,
        delay_seconds=r.delay_seconds,
        notes=notes,
    )


class Repository:
    def __init__(self, engine: AsyncEngine) -> None:
        self.engine = engine

    async def ping(self) -> bool:
        async with self.engine.connect() as conn:
            return (await conn.execute(select(1))).scalar() == 1

    # ---------------------------------------------------------------- quotes
    async def save_quotes(self, quotes: Sequence[Quote]) -> None:
        if not quotes:
            return
        rows = [
            {
                "symbol": q.symbol,
                "instrument_type": q.instrument_type.value,
                "last": q.last,
                "bid": q.bid,
                "ask": q.ask,
                "open": q.open,
                "high": q.high,
                "low": q.low,
                "prev_close": q.prev_close,
                "change": q.change,
                "change_pct": q.change_pct,
                "volume": q.volume,
                "iv30": q.iv30,
                "last_trade_at": q.last_trade_at,
                **_prov_cols(q.provenance),
            }
            for q in quotes
        ]
        async with self.engine.begin() as conn:
            await conn.execute(insert(s.quote_snapshots), rows)

    async def latest_quotes(self, symbols: Sequence[str] | None = None) -> list[Quote]:
        t = s.quote_snapshots
        stmt = select(t).distinct(t.c.symbol).order_by(t.c.symbol, t.c.fetched_at.desc())
        if symbols:
            stmt = stmt.where(t.c.symbol.in_([x.upper() for x in symbols]))
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt)).all()
        return [
            Quote(
                symbol=r.symbol,
                instrument_type=InstrumentType(r.instrument_type),
                last=r.last,
                bid=r.bid,
                ask=r.ask,
                open=r.open,
                high=r.high,
                low=r.low,
                prev_close=r.prev_close,
                change=r.change,
                change_pct=r.change_pct,
                volume=r.volume,
                iv30=r.iv30,
                last_trade_at=r.last_trade_at,
                provenance=_prov_from_row(r),
            )
            for r in rows
        ]

    # ---------------------------------------------------------------- option chains
    async def save_chain(self, chain: OptionChainSnapshot) -> uuid.UUID:
        snap_id = uuid.uuid4()
        p = chain.provenance
        async with self.engine.begin() as conn:
            await conn.execute(
                insert(s.option_chain_snapshots).values(
                    id=snap_id,
                    underlying=chain.underlying,
                    underlying_price=chain.underlying_price,
                    n_quotes=len(chain.quotes),
                    notes=p.notes,
                    **_prov_cols(p),
                )
            )
            if chain.quotes:
                await conn.execute(
                    insert(s.option_quotes),
                    [
                        {
                            "snapshot_id": snap_id,
                            "occ_symbol": q.contract.occ_symbol,
                            "fetched_at": p.fetched_at,
                            "underlying": q.contract.underlying,
                            "root": q.contract.root,
                            "expiration": q.contract.expiration,
                            "strike": q.contract.strike,
                            "option_right": q.contract.right.value,
                            "bid": q.bid,
                            "ask": q.ask,
                            "last": q.last,
                            "volume": q.volume,
                            "open_interest": q.open_interest,
                            "iv": q.iv,
                            "delta": q.delta,
                            "gamma": q.gamma,
                            "theta": q.theta,
                            "vega": q.vega,
                        }
                        for q in chain.quotes
                    ],
                )
        return snap_id

    async def get_chain(
        self, *, underlying: str | None = None, snapshot_id: uuid.UUID | None = None
    ) -> tuple[uuid.UUID, OptionChainSnapshot] | None:
        cs, oq = s.option_chain_snapshots, s.option_quotes
        stmt = select(cs)
        if snapshot_id is not None:
            stmt = stmt.where(cs.c.id == snapshot_id)
        elif underlying is not None:
            stmt = stmt.where(cs.c.underlying == underlying.upper()).order_by(cs.c.fetched_at.desc()).limit(1)
        else:
            raise ValueError("underlying or snapshot_id required")
        async with self.engine.connect() as conn:
            head = (await conn.execute(stmt)).first()
            if head is None:
                return None
            rows = (
                await conn.execute(
                    select(oq)
                    .where(and_(oq.c.snapshot_id == head.id, oq.c.fetched_at == head.fetched_at))
                    .order_by(oq.c.expiration, oq.c.strike, oq.c.option_right)
                )
            ).all()
        quotes = [
            OptionQuote(
                contract=parse_occ_symbol(r.occ_symbol),
                bid=r.bid,
                ask=r.ask,
                last=r.last,
                volume=r.volume,
                open_interest=r.open_interest,
                iv=r.iv,
                delta=r.delta,
                gamma=r.gamma,
                theta=r.theta,
                vega=r.vega,
            )
            for r in rows
        ]
        return head.id, OptionChainSnapshot(
            underlying=head.underlying,
            underlying_price=head.underlying_price,
            quotes=quotes,
            provenance=_prov_from_row(head, head.notes),
        )

    # ---------------------------------------------------------------- bars
    async def upsert_bars(self, series: BarSeries) -> int:
        if not series.bars:
            return 0
        rows = [
            {
                "symbol": series.symbol,
                "timeframe": series.timeframe.value,
                "ts": b.ts,
                "source": series.provenance.source,
                "open": b.open,
                "high": b.high,
                "low": b.low,
                "close": b.close,
                "volume": b.volume,
            }
            for b in series.bars
        ]
        stmt = pg_insert(s.bars)
        stmt = stmt.on_conflict_do_update(
            index_elements=["symbol", "timeframe", "ts", "source"],
            set_={c: stmt.excluded[c] for c in ("open", "high", "low", "close", "volume")},
        )
        async with self.engine.begin() as conn:
            for i in range(0, len(rows), 5000):
                await conn.execute(stmt, rows[i : i + 5000])
        return len(rows)

    async def get_bars(
        self, symbol: str, timeframe: Timeframe, start: datetime | None = None
    ) -> tuple[list[Bar], str | None]:
        b = s.bars
        stmt = select(b).where(and_(b.c.symbol == symbol.upper(), b.c.timeframe == timeframe.value))
        if start is not None:
            stmt = stmt.where(b.c.ts >= start)
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt.order_by(b.c.ts))).all()
        source = rows[-1].source if rows else None
        return [
            Bar(ts=r.ts, open=r.open, high=r.high, low=r.low, close=r.close, volume=r.volume) for r in rows
        ], source

    # ---------------------------------------------------------------- calendar & series
    async def upsert_events(self, events: Sequence[EconomicEvent]) -> None:
        if not events:
            return
        stmt = pg_insert(s.economic_events)
        stmt = stmt.on_conflict_do_update(
            constraint="uq_economic_events_source_type_time_name",
            set_={"name": stmt.excluded.name, "importance": stmt.excluded.importance},
        )
        async with self.engine.begin() as conn:
            await conn.execute(
                stmt,
                [
                    {
                        "event_type": e.event_type.value,
                        "name": e.name,
                        "scheduled_at": e.scheduled_at,
                        "importance": e.importance.value,
                        "source": e.source,
                    }
                    for e in events
                ],
            )

    async def get_events(self, start: datetime, end: datetime) -> list[EconomicEvent]:
        t = s.economic_events
        stmt = (
            select(t)
            .where(and_(t.c.scheduled_at >= start, t.c.scheduled_at <= end))
            .order_by(t.c.scheduled_at)
        )
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt)).all()
        return [
            EconomicEvent(
                event_type=EventType(r.event_type),
                name=r.name,
                scheduled_at=r.scheduled_at,
                importance=Importance(r.importance),
                source=r.source,
            )
            for r in rows
        ]

    async def upsert_series(self, series_id: str, source: str, points: Sequence[tuple[date, float]]) -> None:
        if not points:
            return
        stmt = pg_insert(s.economic_series)
        stmt = stmt.on_conflict_do_update(
            index_elements=["series_id", "date", "source"], set_={"value": stmt.excluded.value}
        )
        async with self.engine.begin() as conn:
            await conn.execute(
                stmt, [{"series_id": series_id, "date": d, "source": source, "value": v} for d, v in points]
            )

    async def get_series(self, series_id: str, start: date | None = None) -> list[tuple[date, float, str]]:
        t = s.economic_series
        stmt = select(t).where(t.c.series_id == series_id)
        if start:
            stmt = stmt.where(t.c.date >= start)
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt.order_by(t.c.date))).all()
        return [(r.date, r.value, r.source) for r in rows]

    # ---------------------------------------------------------------- policy, proposals, decisions
    async def register_policy(self, policy: RiskPolicy) -> None:
        """Record a policy version; refuse if the same version exists with other contents."""
        t = s.risk_policies
        async with self.engine.begin() as conn:
            existing = (
                await conn.execute(
                    select(t.c.fingerprint).where(
                        and_(t.c.policy_id == policy.policy_id, t.c.version == policy.version)
                    )
                )
            ).scalar()
            if existing is None:
                await conn.execute(
                    insert(t).values(
                        policy_id=policy.policy_id,
                        version=policy.version,
                        fingerprint=policy.fingerprint,
                        body=policy.model_dump(mode="json"),
                        first_loaded_at=datetime.now(UTC),
                    )
                )
            elif existing != policy.fingerprint:
                raise PolicyVersionConflict(
                    f"risk policy {policy.policy_id} v{policy.version} was modified after it was first "
                    "loaded. Create a new version file with a bumped `version` instead of editing it."
                )

    async def save_decision(
        self,
        proposal: TradeProposal,
        decision: RiskDecision,
        *,
        account_source: str,
        chain_snapshot_id: uuid.UUID | None,
    ) -> None:
        async with self.engine.begin() as conn:
            await conn.execute(
                pg_insert(s.trade_proposals)
                .values(
                    proposal_id=proposal.proposal_id,
                    created_at=proposal.created_at,
                    origin=proposal.origin.value,
                    origin_detail=proposal.origin_detail,
                    underlying=proposal.structure.underlying,
                    strategy_type=proposal.structure.strategy_type.value,
                    structure=proposal.structure.model_dump(mode="json"),
                    rationale=proposal.rationale,
                    chain_snapshot_id=chain_snapshot_id,
                )
                .on_conflict_do_nothing()
            )
            await conn.execute(
                pg_insert(s.risk_decisions)
                .values(
                    decision_id=decision.decision_id,
                    proposal_id=decision.proposal_id,
                    verdict=decision.verdict.value,
                    results=[r.model_dump(mode="json") for r in decision.results],
                    metrics=decision.metrics.model_dump(mode="json") if decision.metrics else None,
                    sizing=decision.sizing.model_dump(mode="json") if decision.sizing else None,
                    account_source=account_source,
                    policy_id=decision.policy_id,
                    policy_version=decision.policy_version,
                    policy_fingerprint=decision.policy_fingerprint,
                    input_fingerprint=decision.input_fingerprint,
                    engine_version=decision.engine_version,
                    account_profile_id=decision.account_profile_id,
                    account_environment=decision.account_environment.value,
                    evaluated_at=decision.evaluated_at,
                    recorded_at=datetime.now(UTC),
                )
                .on_conflict_do_nothing()  # identical inputs -> identical decision id
            )

    @staticmethod
    def _decision_select() -> Any:
        d, p = s.risk_decisions, s.trade_proposals
        return select(
            d.c.decision_id,
            d.c.verdict,
            d.c.results,
            d.c.metrics,
            d.c.sizing,
            d.c.account_source,
            d.c.account_profile_id,
            d.c.account_environment,
            d.c.policy_id,
            d.c.policy_version,
            d.c.evaluated_at,
            p.c.proposal_id,
            p.c.origin,
            p.c.origin_detail,
            p.c.underlying,
            p.c.strategy_type,
            p.c.structure,
            p.c.rationale,
        ).join(p, p.c.proposal_id == d.c.proposal_id)

    async def recent_decisions(self, limit: int = 50) -> list[dict[str, Any]]:
        stmt = self._decision_select().order_by(s.risk_decisions.c.recorded_at.desc()).limit(limit)
        async with self.engine.connect() as conn:
            return [dict(r._mapping) for r in (await conn.execute(stmt)).all()]

    async def decision_row(self, decision_id: uuid.UUID) -> dict[str, Any] | None:
        stmt = self._decision_select().where(s.risk_decisions.c.decision_id == decision_id)
        async with self.engine.connect() as conn:
            row = (await conn.execute(stmt)).first()
        return dict(row._mapping) if row else None

    # ---------------------------------------------------------------- audit
    async def audit(self, actor: str, action: str, detail: dict[str, Any]) -> None:
        async with self.engine.begin() as conn:
            await conn.execute(
                insert(s.audit_log).values(at=datetime.now(UTC), actor=actor, action=action, detail=detail)
            )

    async def count(self, table: str) -> int:
        t = s.metadata.tables[table]
        async with self.engine.connect() as conn:
            return int((await conn.execute(select(func.count()).select_from(t))).scalar() or 0)
