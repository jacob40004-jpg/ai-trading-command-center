"""Persistence for the trade journal, trade context and rule violations."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import insert, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncEngine

from tcc.db import schema as s
from tcc.domain.options import OptionRight
from tcc.domain.strategies import Bias, LegSide, PriceEffect, StrategyType
from tcc.journal.models import Fill, JournalLeg, JournalTrade, Lot, Outcome, TradeOrigin, TradeStatus
from tcc.journal.violations import Finding
from tcc.risk.models import AccountEnvironment, Verdict

_TRADE_COLUMNS = (
    "profile_id",
    "environment",
    "origin",
    "status",
    "underlying",
    "strategy_type",
    "bias",
    "quantity",
    "open_quantity",
    "price_effect",
    "entry_price",
    "exit_price",
    "opened_at",
    "closed_at",
    "max_loss",
    "max_profit",
    "realized_pnl",
    "fees",
    "outcome",
    "entry_reason",
    "exit_reason",
    "notes",
    "tags",
    "risk_decision_id",
    "broker_order_refs",
    "review_reason",
)


def _row(t: JournalTrade) -> dict[str, Any]:
    d = t.model_dump(mode="python")
    out = {k: d[k] for k in _TRADE_COLUMNS}
    # JSON-safe lot/fill history (Decimals as strings, datetimes ISO)
    j = t.model_dump(mode="json", include={"lots", "fills"})
    out["lots"], out["fills"] = j["lots"], j["fills"]
    for k in ("environment", "origin", "status", "strategy_type", "bias", "price_effect", "outcome"):
        out[k] = out[k].value if out[k] is not None else None
    return out


def _trade(r: Any, legs: list[Any]) -> JournalTrade:
    def enum(cls: Any, v: Any) -> Any:
        return cls(v) if v is not None else None

    return JournalTrade(
        trade_id=r.trade_id,
        profile_id=r.profile_id,
        environment=AccountEnvironment(r.environment),
        origin=TradeOrigin(r.origin),
        status=TradeStatus(r.status),
        underlying=r.underlying,
        strategy_type=enum(StrategyType, r.strategy_type),
        bias=enum(Bias, r.bias),
        quantity=r.quantity,
        open_quantity=r.open_quantity,
        lots=[Lot.model_validate(x) for x in r.lots],
        fills=[Fill.model_validate(x) for x in r.fills],
        price_effect=enum(PriceEffect, r.price_effect),
        entry_price=r.entry_price,
        exit_price=r.exit_price,
        opened_at=r.opened_at,
        closed_at=r.closed_at,
        max_loss=r.max_loss,
        max_profit=r.max_profit,
        realized_pnl=r.realized_pnl,
        fees=r.fees,
        outcome=enum(Outcome, r.outcome),
        entry_reason=r.entry_reason,
        exit_reason=r.exit_reason,
        notes=r.notes,
        tags=list(r.tags),
        risk_decision_id=r.risk_decision_id,
        broker_order_refs=list(r.broker_order_refs),
        review_reason=r.review_reason,
        legs=[
            JournalLeg(
                side=LegSide(x.side),
                right=OptionRight(x.option_right),
                strike=x.strike,
                expiration=x.expiration,
                ratio=x.ratio,
            )
            for x in legs
        ],
    )


class JournalRepository:
    def __init__(self, engine: AsyncEngine) -> None:
        self.engine = engine

    async def insert_trade(self, t: JournalTrade) -> None:
        now = datetime.now(UTC)
        async with self.engine.begin() as conn:
            await conn.execute(
                insert(s.journal_trades).values(
                    trade_id=t.trade_id, **_row(t), created_at=now, updated_at=now
                )
            )
            await conn.execute(
                insert(s.journal_legs),
                [
                    {
                        "trade_id": t.trade_id,
                        "leg_index": i,
                        "side": leg.side.value,
                        "option_right": leg.right.value,
                        "strike": leg.strike,
                        "expiration": leg.expiration,
                        "ratio": leg.ratio,
                    }
                    for i, leg in enumerate(t.legs)
                ],
            )

    async def update_trade(self, t: JournalTrade) -> None:
        async with self.engine.begin() as conn:
            await conn.execute(
                update(s.journal_trades)
                .where(s.journal_trades.c.trade_id == t.trade_id)
                .values(**_row(t), updated_at=datetime.now(UTC))
            )

    async def get_trade(self, trade_id: uuid.UUID) -> JournalTrade | None:
        got = await self.list_trades(trade_ids=[trade_id])
        return got[0] if got else None

    async def list_trades(
        self,
        profile_id: str | None = None,
        status: TradeStatus | None = None,
        trade_ids: list[uuid.UUID] | None = None,
        limit: int = 1000,
    ) -> list[JournalTrade]:
        jt, jl = s.journal_trades, s.journal_legs
        stmt = select(jt)
        if profile_id is not None:
            stmt = stmt.where(jt.c.profile_id == profile_id)
        if status is not None:
            stmt = stmt.where(jt.c.status == status.value)
        if trade_ids is not None:
            stmt = stmt.where(jt.c.trade_id.in_(trade_ids))
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt.order_by(jt.c.opened_at.desc()).limit(limit))).all()
            ids = [r.trade_id for r in rows]
            legs = (
                (await conn.execute(select(jl).where(jl.c.trade_id.in_(ids)).order_by(jl.c.leg_index))).all()
                if ids
                else []
            )
        by: dict[uuid.UUID, list[Any]] = {}
        for leg in legs:
            by.setdefault(leg.trade_id, []).append(leg)
        return [_trade(r, by.get(r.trade_id, [])) for r in rows]

    async def set_context(
        self, trade_id: uuid.UUID, phase: str, available: bool, context: dict[str, Any], note: str | None
    ) -> None:
        stmt = pg_insert(s.journal_context).values(
            trade_id=trade_id,
            phase=phase,
            captured_at=datetime.now(UTC),
            available=int(available),
            context=context,
            note=note,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["trade_id", "phase"],
            set_={
                "captured_at": stmt.excluded.captured_at,
                "available": stmt.excluded.available,
                "context": stmt.excluded.context,
                "note": stmt.excluded.note,
            },
        )
        async with self.engine.begin() as conn:
            await conn.execute(stmt)

    async def get_context(self, trade_id: uuid.UUID) -> dict[str, dict[str, Any]]:
        t = s.journal_context
        async with self.engine.connect() as conn:
            rows = (await conn.execute(select(t).where(t.c.trade_id == trade_id))).all()
        return {
            r.phase: {
                "captured_at": r.captured_at,
                "available": bool(r.available),
                "context": r.context,
                "note": r.note,
            }
            for r in rows
        }

    async def add_findings(
        self, trade_id: uuid.UUID, findings: list[Finding], policy_id: str, policy_version: int
    ) -> None:
        if not findings:
            return
        stmt = (
            pg_insert(s.journal_violations)
            .values(
                [
                    {
                        "trade_id": trade_id,
                        "rule_id": f.rule_id,
                        "kind": f.kind.value,
                        "detector": f.detector,
                        "policy_id": policy_id,
                        "policy_version": policy_version,
                        "message": f.message,
                        "observed": f.observed,
                        "limit_value": f.limit,
                        "detected_at": datetime.now(UTC),
                    }
                    for f in findings
                ]
            )
            .on_conflict_do_nothing(constraint="uq_journal_violations_key")
        )
        async with self.engine.begin() as conn:
            await conn.execute(stmt)

    async def violations(
        self, profile_id: str | None = None, trade_id: uuid.UUID | None = None
    ) -> list[dict[str, Any]]:
        v, jt = s.journal_violations, s.journal_trades
        stmt = select(v, jt.c.profile_id, jt.c.underlying, jt.c.strategy_type, jt.c.opened_at).join(
            jt, jt.c.trade_id == v.c.trade_id
        )
        if profile_id:
            stmt = stmt.where(jt.c.profile_id == profile_id)
        if trade_id:
            stmt = stmt.where(v.c.trade_id == trade_id)
        async with self.engine.connect() as conn:
            rows = (await conn.execute(stmt.order_by(v.c.detected_at.desc()))).all()
        return [dict(r._mapping) for r in rows]

    async def decision_verdict(self, decision_id: uuid.UUID) -> Verdict | None:
        d = s.risk_decisions
        async with self.engine.connect() as conn:
            v = (await conn.execute(select(d.c.verdict).where(d.c.decision_id == decision_id))).scalar()
        return Verdict(v) if v else None
