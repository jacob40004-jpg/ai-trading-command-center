"""Journal application service.

* Manual trades and broker-synced trades share one model; environment comes from the
  profile, never from the caller.
* Entry/exit market context is captured from stored snapshots only when a snapshot exists
  within ``CONTEXT_TOLERANCE`` of the trade time; otherwise it is recorded as unavailable.
* Rule violations are detected by replaying the deterministic risk engine at entry time.
"""

from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from tcc.accounts.profiles import ProfileFile, ProfileKind
from tcc.analytics.chain_metrics import expiry_metrics
from tcc.bridge.schemas import OrderIn
from tcc.db.bridge_repo import BridgeRepository
from tcc.db.journal_repo import JournalRepository
from tcc.db.repository import Repository
from tcc.domain.options import OptionRight
from tcc.domain.strategies import (
    STRATEGY_BIAS,
    STRATEGY_PRICE_EFFECT,
    LegSide,
    OptionLeg,
    StrategyStructure,
    StrategyType,
    StructureError,
    analyze_structure,
)
from tcc.journal import lifecycle
from tcc.journal.analytics import JournalAnalytics, analyze
from tcc.journal.models import (
    JournalLeg,
    JournalTrade,
    TradeOrigin,
    TradeStatus,
)
from tcc.journal.sync import (
    IgnoreAction,
    OpenAction,
    ReduceAction,
    ReviewAction,
    ScaleInAction,
    bias_for,
    reconcile_order,
)
from tcc.journal.violations import Finding, ViolationKind, detect
from tcc.risk.policy import RiskPolicy

CONTEXT_TOLERANCE = timedelta(minutes=15)
NY = ZoneInfo("America/New_York")
TextField = Field(default="", max_length=5000)


class JournalError(ValueError):
    pass


class LegInput(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    side: LegSide
    right: OptionRight
    strike: Decimal = Field(gt=0)
    expiration: date


class ManualTradeInput(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    profile_id: str
    underlying: str = Field(pattern=r"^[A-Z]{1,6}$")
    strategy_type: StrategyType
    legs: list[LegInput] = Field(min_length=1, max_length=4)
    quantity: int = Field(ge=1, le=1000)
    entry_price: Decimal = Field(gt=0)
    opened_at: AwareDatetime
    entry_reason: str = TextField
    tags: list[str] = Field(default=[], max_length=20)
    risk_decision_id: uuid.UUID | None = None


class CloseTradeInput(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    exit_price: Decimal = Field(ge=0)
    """Per-unit net price in the trade's own convention (debit paid to close a credit trade)."""
    closed_at: AwareDatetime
    exit_reason: str = TextField
    fees: Decimal = Field(default=Decimal(0), ge=0)


class AnnotateInput(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    notes: str | None = Field(default=None, max_length=10_000)
    tags: list[str] | None = Field(default=None, max_length=20)


_ORDER_FIELDS = (
    "broker_order_ref",
    "created_at",
    "updated_at",
    "state",
    "order_type",
    "time_in_force",
    "direction",
    "quantity",
    "processed_quantity",
    "limit_price",
    "average_net_fill_price",
    "filled_at",
    "placed_by",
    "legs",
    "strategy_hint",
)


class JournalService:
    def __init__(
        self,
        journal: JournalRepository,
        bridge: BridgeRepository,
        repo: Repository,
        profiles: dict[str, ProfileFile],
        policy: RiskPolicy,
    ) -> None:
        self._j = journal
        self._b = bridge
        self._repo = repo
        self._profiles = profiles
        self._policy = policy

    def profile(self, profile_id: str) -> ProfileFile:
        pf = self._profiles.get(profile_id)
        if pf is None:
            raise JournalError(f"unknown profile {profile_id}")
        return pf

    # ------------------------------------------------------------------ context
    async def capture_context(self, trade: JournalTrade, phase: str, at: datetime) -> None:
        ctx: dict[str, Any] = {"quotes": {}, "chain": None}
        notes = []
        for q in await self._repo.latest_quotes(["SPX", "SPY", "VIX"]):
            ts = q.provenance.as_of or q.provenance.fetched_at
            if abs(ts - at) <= CONTEXT_TOLERANCE:
                ctx["quotes"][q.symbol] = {
                    "last": q.last,
                    "as_of": ts.isoformat(),
                    "source": q.provenance.source,
                    "quality": q.provenance.quality.value,
                    "iv30": q.iv30,
                }
        got = await self._repo.get_chain(underlying=trade.underlying)
        if got is not None:
            snap_id, chain = got
            ts = chain.provenance.as_of or chain.provenance.fetched_at
            if abs(ts - at) <= CONTEXT_TOLERANCE and trade.expiration in chain.expirations():
                m = expiry_metrics(chain, trade.expiration, at)
                ctx["chain"] = {
                    "snapshot_id": str(snap_id),
                    "as_of": ts.isoformat(),
                    "underlying_price": chain.underlying_price,
                    "metrics": m.model_dump(mode="json") if m else None,
                }
        available = bool(ctx["quotes"]) or ctx["chain"] is not None
        if not available:
            notes.append(
                f"no stored market snapshot within {int(CONTEXT_TOLERANCE.total_seconds() // 60)} min "
                f"of the {phase} time; context not recorded rather than guessed"
            )
        await self._j.set_context(trade.trade_id, phase, available, ctx, "; ".join(notes) or None)

    # ------------------------------------------------------------------ violations
    async def _equity_at_entry(self, trade: JournalTrade) -> Decimal | None:
        pf = self.profile(trade.profile_id)
        if pf.profile.kind == ProfileKind.STATIC:
            return Decimal(str((pf.account or {}).get("equity")))
        # Only a snapshot from the entry's own New York trading day is a usable equity basis.
        day = trade.opened_at.astimezone(NY).date()
        start = datetime.combine(day, datetime.min.time(), NY)
        snaps = await self._b.account_snapshots_between(trade.profile_id, start, start + timedelta(days=1))
        if not snaps:
            return None
        snap = min(snaps, key=lambda r: abs(r["as_of"] - trade.opened_at))
        basis = snap["equity_previous_close"] if snap["equity_previous_close"] is not None else snap["equity"]
        return Decimal(basis)

    @staticmethod
    def _risk_totals(t: JournalTrade) -> dict[str, Any]:
        """Max loss/profit of the whole position at its average entry (recomputed after adds)."""
        st = t.structure()
        if st is None:
            return {}
        try:
            m = analyze_structure(st)
        except StructureError:
            return {}
        return {"max_loss": m.total_max_loss, "max_profit": m.total_max_profit}

    async def evaluate_violations(self, trade: JournalTrade, extra: list[Finding] | None = None) -> None:
        history = await self._j.list_trades(trade.profile_id)
        events = [
            BridgeRepository.to_event(r)
            for r in await self._b.events_between(
                trade.opened_at - timedelta(days=1), trade.opened_at + timedelta(days=60)
            )
        ]
        verdict = await self._j.decision_verdict(trade.risk_decision_id) if trade.risk_decision_id else None
        findings = detect(trade, history, events, self._policy, await self._equity_at_entry(trade), verdict)
        findings = [*findings, *(extra or [])]
        await self._j.add_findings(trade.trade_id, findings, self._policy.policy_id, self._policy.version)

    # ------------------------------------------------------------------ manual trades
    async def create_manual(self, inp: ManualTradeInput) -> JournalTrade:
        pf = self.profile(inp.profile_id)
        legs = [
            JournalLeg(side=leg.side, right=leg.right, strike=leg.strike, expiration=leg.expiration)
            for leg in inp.legs
        ]
        try:
            metrics = analyze_structure(
                StrategyStructure(
                    underlying=inp.underlying,
                    strategy_type=inp.strategy_type,
                    quantity=inp.quantity,
                    limit_price=inp.entry_price,
                    legs=[
                        OptionLeg(
                            side=leg.side, right=leg.right, strike=leg.strike, expiration=leg.expiration
                        )
                        for leg in legs
                    ],
                )
            )
        except StructureError as e:
            raise JournalError(f"invalid structure: {e}") from None
        trade = JournalTrade(
            trade_id=uuid.uuid4(),
            profile_id=pf.profile.profile_id,
            environment=pf.profile.environment,
            origin=TradeOrigin.MANUAL,
            status=TradeStatus.OPEN,
            underlying=inp.underlying,
            strategy_type=inp.strategy_type,
            bias=STRATEGY_BIAS[inp.strategy_type],
            quantity=inp.quantity,
            price_effect=STRATEGY_PRICE_EFFECT[inp.strategy_type],
            entry_price=inp.entry_price,
            opened_at=inp.opened_at,
            max_loss=metrics.total_max_loss,
            max_profit=metrics.total_max_profit,
            entry_reason=inp.entry_reason,
            tags=inp.tags,
            risk_decision_id=inp.risk_decision_id,
            legs=legs,
        )
        trade = lifecycle.initial(trade, None)
        await self._j.insert_trade(trade)
        await self.capture_context(trade, "entry", trade.opened_at)
        await self.evaluate_violations(trade)
        await self._repo.audit(
            "journal",
            "trade_created",
            {"trade_id": str(trade.trade_id), "profile_id": trade.profile_id, "origin": "manual"},
        )
        return trade

    async def close(self, trade_id: uuid.UUID, inp: CloseTradeInput) -> JournalTrade:
        t = await self._j.get_trade(trade_id)
        if t is None:
            raise JournalError("trade not found")
        return await self._close(t, inp.exit_price, inp.closed_at, inp.exit_reason, inp.fees, via="manual")

    async def _close(
        self,
        t: JournalTrade,
        exit_price: Decimal,
        closed_at: datetime,
        reason: str,
        fees: Decimal,
        *,
        via: str,
        order_ref: str | None = None,
    ) -> JournalTrade:
        """``exit_price`` is signed in the trade's own convention (normally a debit to close a credit
        trade; negative if the position was closed for a net credit)."""
        try:
            closed, _ = lifecycle.reduce(t, t.remaining, exit_price, closed_at, order_ref, fees, reason)
        except lifecycle.LifecycleError as e:
            raise JournalError(str(e)) from None
        pnl = closed.realized_pnl
        await self._j.update_trade(closed)
        await self.capture_context(closed, "exit", closed_at)
        await self._repo.audit(
            "journal", "trade_closed", {"trade_id": str(t.trade_id), "via": via, "realized_pnl": str(pnl)}
        )
        return closed

    async def annotate(self, trade_id: uuid.UUID, inp: AnnotateInput) -> JournalTrade:
        t = await self._j.get_trade(trade_id)
        if t is None:
            raise JournalError("trade not found")
        upd: dict[str, Any] = {}
        if inp.notes is not None:
            upd["notes"] = inp.notes
        if inp.tags is not None:
            upd["tags"] = inp.tags
        new = t.model_copy(update=upd)
        await self._j.update_trade(new)
        await self._repo.audit(
            "journal", "trade_annotated", {"trade_id": str(trade_id), "fields": sorted(upd)}
        )
        return new

    # ------------------------------------------------------------------ broker order sync
    async def reconcile_orders(self, profile_id: str) -> dict[str, int]:
        pf = self.profile(profile_id)
        counts = {"opened": 0, "added": 0, "reduced": 0, "closed": 0, "review": 0, "ignored": 0}
        pending = await self._b.orders(profile_id, limit=5000, status="pending")
        # apply in execution order (fill time, falling back to the last update)
        pending.sort(key=lambda r: (r["filled_at"] or r["updated_at"], r["created_at"]))
        for row in pending:
            order = OrderIn.model_validate({k: row[k] for k in _ORDER_FIELDS})
            open_trades = await self._j.list_trades(profile_id, TradeStatus.OPEN)
            action = reconcile_order(order, open_trades)
            ref = order.broker_order_ref
            if isinstance(action, IgnoreAction):
                if action.final:
                    await self._b.mark_order(profile_id, ref, "ignored", action.reason, None)
                    counts["ignored"] += 1
            elif isinstance(action, ReviewAction):
                await self._b.mark_order(profile_id, ref, "needs_review", action.reason, None)
                counts["review"] += 1
            elif isinstance(action, OpenAction):
                m = action.metrics
                at = order.filled_at or order.updated_at
                trade = JournalTrade(
                    trade_id=uuid.uuid4(),
                    profile_id=profile_id,
                    environment=pf.profile.environment,
                    origin=TradeOrigin.BROKER_SYNC,
                    status=TradeStatus.OPEN if action.review_reason is None else TradeStatus.NEEDS_REVIEW,
                    underlying=action.underlying,
                    strategy_type=action.strategy_type,
                    bias=bias_for(action.strategy_type),
                    quantity=action.quantity,
                    price_effect=STRATEGY_PRICE_EFFECT[action.strategy_type]
                    if action.strategy_type
                    else None,
                    entry_price=action.entry_price,
                    opened_at=at,
                    max_loss=m.total_max_loss if m else None,
                    max_profit=m.total_max_profit if m else None,
                    broker_order_refs=[ref],
                    review_reason=action.review_reason,
                    legs=action.legs,
                )
                trade = lifecycle.initial(trade, ref)
                await self._j.insert_trade(trade)
                await self.capture_context(trade, "entry", trade.opened_at)
                await self.evaluate_violations(trade)
                await self._b.mark_order(profile_id, ref, "linked", "opened journal trade", trade.trade_id)
                counts["opened"] += 1
            elif isinstance(action, ScaleInAction):
                t = action.trade
                losing = lifecycle.adds_to_loser(t, action.price)
                grown = lifecycle.add(t, action.quantity, action.price, action.at, ref)
                grown = grown.model_copy(update=self._risk_totals(grown))
                await self._j.update_trade(grown)
                extra: list[Finding] = []
                if losing:
                    extra.append(
                        Finding(
                            rule_id="no_averaging_down",
                            kind=ViolationKind.VIOLATION,
                            detector="fill_analysis",
                            message=(
                                f"Added {action.quantity} at {action.price} to a position opened at an "
                                f"average of {lifecycle.open_average(t)}: the position was losing "
                                "(averaging down)."
                            ),
                            observed=str(action.price),
                            limit=str(lifecycle.open_average(t)),
                        )
                    )
                await self.evaluate_violations(grown, extra)
                await self._b.mark_order(profile_id, ref, "linked", "added to journal trade", t.trade_id)
                counts["added"] += 1
            elif isinstance(action, ReduceAction):
                t = action.trade
                if action.quantity == t.remaining:
                    closed = await self._close(
                        t,
                        action.exit_price,
                        action.at,
                        "closed at broker (synced order)",
                        Decimal(0),
                        via="broker_sync",
                        order_ref=ref,
                    )
                    await self._b.mark_order(
                        profile_id, ref, "linked", "closed journal trade", closed.trade_id
                    )
                    counts["closed"] += 1
                else:
                    reduced, piece = lifecycle.reduce(t, action.quantity, action.exit_price, action.at, ref)
                    await self._j.update_trade(reduced)
                    await self._repo.audit(
                        "journal",
                        "trade_reduced",
                        {
                            "trade_id": str(t.trade_id),
                            "quantity": action.quantity,
                            "realized_pnl": str(piece),
                        },
                    )
                    await self._b.mark_order(
                        profile_id, ref, "linked", f"reduced journal trade by {action.quantity}", t.trade_id
                    )
                    counts["reduced"] += 1
        if any(counts.values()):
            await self._repo.audit("journal", "orders_reconciled", {"profile_id": profile_id, **counts})
        return counts

    # ------------------------------------------------------------------ position reconciliation
    async def position_reconciliation(
        self, profile_id: str, grouped: list[Any], as_of: datetime | None
    ) -> dict[str, Any]:
        open_trades = await self._j.list_trades(profile_id, TradeStatus.OPEN)

        def tkey(legs: list[tuple[str, str, Decimal, date]]) -> tuple[Any, ...]:
            return tuple(sorted(legs))

        trade_keys = {
            tkey([(leg.side.value, leg.right.value, leg.strike, leg.expiration) for leg in t.legs]): t
            for t in open_trades
        }
        matched: list[dict[str, str]] = []
        orphan_positions: list[str] = []
        for g in grouped:
            if any(leg.instrument_type != "option" for leg in g.legs):
                orphan_positions.append(g.position_id)
                continue
            k = tkey(
                [
                    ("sell" if leg.side == "short" else "buy", leg.right, leg.strike, leg.expiration)
                    for leg in g.legs
                ]
            )
            t = trade_keys.pop(k, None)
            if t is not None:
                matched.append({"position_id": g.position_id, "trade_id": str(t.trade_id)})
            else:
                orphan_positions.append(g.position_id)
        return {
            "profile_id": profile_id,
            "positions_as_of": as_of,
            "matched": matched,
            "positions_without_journal_trade": orphan_positions,
            "journal_trades_without_position": [str(t.trade_id) for t in trade_keys.values()],
        }

    # ------------------------------------------------------------------ analytics
    async def analytics(self, profile_id: str) -> JournalAnalytics:
        pf = self.profile(profile_id)
        trades = await self._j.list_trades(profile_id)
        violating = {
            r["trade_id"]
            for r in await self._j.violations(profile_id)
            if r["kind"] in (ViolationKind.VIOLATION.value, ViolationKind.PROCESS.value)
        }
        return analyze(profile_id, pf.profile.environment.value, trades, violating)
