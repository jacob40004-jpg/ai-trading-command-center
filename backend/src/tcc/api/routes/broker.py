"""Read-only views of bridge-synced broker data (no broker access happens here)."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, HTTPException, Query

from tcc.accounts.pnl import DayPnlUnknown
from tcc.accounts.profiles import ProfileKind
from tcc.accounts.providers import BrokerSnapshotAccountProvider
from tcc.api.deps import Ctx

router = APIRouter(prefix="/api/broker", tags=["broker"])


def _broker_profile(ctx: Ctx, profile_id: str) -> BrokerSnapshotAccountProvider:
    pf = ctx.profiles.get(profile_id)
    if pf is None:
        raise HTTPException(404, f"unknown profile {profile_id}")
    if pf.profile.kind != ProfileKind.BROKER_SNAPSHOT:
        raise HTTPException(
            400, f"{profile_id} is a {pf.profile.environment.value} profile, not a broker account"
        )
    return BrokerSnapshotAccountProvider(pf.profile, ctx.bridge_repo, ctx.journal_repo)


def _age(ts: datetime | None) -> float | None:
    return None if ts is None else (datetime.now(UTC) - ts).total_seconds()


@router.get("/account")
async def account(ctx: Ctx, profile_id: str = "robinhood_live") -> dict[str, Any]:
    prov = _broker_profile(ctx, profile_id)
    snap = await ctx.bridge_repo.latest_account_snapshot(profile_id)
    limit = ctx.policy.account.max_snapshot_age_seconds
    if snap is None:
        return {
            "profile_id": profile_id,
            "snapshot": None,
            "fresh": False,
            "message": "No account snapshot imported yet. Run the Claude bridge sync.",
        }
    age = _age(snap["as_of"])
    pnl = await prov.today_pnl(datetime.now(UTC))
    if pnl is None or isinstance(pnl, DayPnlUnknown):
        today: dict[str, Any] = {"known": False, "reason": pnl.reason if pnl else "no snapshot"}
    else:
        today = {
            "known": True,
            "basis": pnl.basis,
            "day_pnl": pnl.day_pnl,
            "start_of_day_equity": pnl.start_of_day_equity,
            "realized_today": pnl.realized_today,
            "open_change_today": pnl.open_change_today,
        }
    return {
        "profile_id": profile_id,
        "environment": snap["environment"],
        "snapshot": {
            k: snap[k]
            for k in (
                "account_label",
                "as_of",
                "currency",
                "equity",
                "equity_previous_close",
                "realized_pnl_today",
                "realized_pnl_date",
                "cash",
                "buying_power",
                "options_buying_power",
                "source",
                "received_at",
            )
        },
        "today": today,
        "age_seconds": age,
        "max_age_seconds": limit,
        "fresh": age is not None and age <= limit,
    }


@router.get("/positions")
async def positions(ctx: Ctx, profile_id: str = "robinhood_live") -> dict[str, Any]:
    prov = _broker_profile(ctx, profile_id)
    as_of, grouped = await prov.grouped_positions()
    return {
        "profile_id": profile_id,
        "as_of": as_of,
        "age_seconds": _age(as_of),
        "positions": [
            {
                "position_id": g.position_id,
                "underlying": g.underlying,
                "label": g.label,
                "strategy_type": g.strategy_type,
                "bias": g.bias,
                "quantity": g.quantity,
                "max_loss": g.max_loss,
                "defined_risk": g.defined_risk,
                "unrealized_pnl": g.unrealized_pnl,
                "legs": [
                    {
                        "side": leg.side,
                        "right": leg.right,
                        "strike": leg.strike,
                        "expiration": leg.expiration,
                        "quantity": leg.quantity,
                        "avg_price": leg.avg_price,
                        "mark": leg.mark,
                    }
                    for leg in g.legs
                ],
            }
            for g in grouped
        ],
    }


@router.get("/orders")
async def orders(
    ctx: Ctx, profile_id: str = "robinhood_live", limit: int = Query(default=100, ge=1, le=1000)
) -> list[dict[str, Any]]:
    _broker_profile(ctx, profile_id)
    rows = await ctx.bridge_repo.orders(profile_id, limit)
    return [{k: v for k, v in r.items() if k not in ("account_key",)} for r in rows]


@router.get("/reconciliation")
async def reconciliation(ctx: Ctx, profile_id: str = "robinhood_live") -> dict[str, Any]:
    prov = _broker_profile(ctx, profile_id)
    as_of, grouped = await prov.grouped_positions()
    return await ctx.journal.position_reconciliation(profile_id, grouped, as_of)
