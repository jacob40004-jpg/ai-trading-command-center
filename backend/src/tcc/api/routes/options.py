from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from typing import Any

from fastapi import APIRouter, HTTPException

from tcc.analytics.chain_metrics import expiry_metrics, term_structure
from tcc.api.deps import Ctx
from tcc.domain.options import OptionChainSnapshot, OptionQuote, OptionRight

router = APIRouter(prefix="/api/options", tags=["options"])


async def _load(
    ctx: Ctx, underlying: str, snapshot_id: uuid.UUID | None
) -> tuple[uuid.UUID, OptionChainSnapshot]:
    got = (
        await ctx.repo.get_chain(snapshot_id=snapshot_id)
        if snapshot_id
        else await ctx.repo.get_chain(underlying=underlying)
    )
    if got is None:
        raise HTTPException(404, f"no option chain snapshot stored for {underlying.upper()} yet")
    return got


def _side(q: OptionQuote | None) -> dict[str, Any] | None:
    if q is None:
        return None
    return {
        "occ_symbol": q.contract.occ_symbol,
        "bid": q.bid,
        "ask": q.ask,
        "mid": q.mid,
        "last": q.last,
        "iv": q.iv,
        "delta": q.delta,
        "gamma": q.gamma,
        "theta": q.theta,
        "vega": q.vega,
        "open_interest": q.open_interest,
        "volume": q.volume,
    }


@router.get("/{underlying}/expirations")
async def expirations(ctx: Ctx, underlying: str) -> dict[str, Any]:
    snap_id, chain = await _load(ctx, underlying, None)
    return {"underlying": chain.underlying, "snapshot_id": snap_id, "expirations": chain.expirations()}


@router.get("/{underlying}/chain")
async def chain(
    ctx: Ctx, underlying: str, expiration: date | None = None, snapshot_id: uuid.UUID | None = None
) -> dict[str, Any]:
    snap_id, snap = await _load(ctx, underlying, snapshot_id)
    exps = snap.expirations()
    if not exps:
        raise HTTPException(404, "snapshot has no contracts")
    exp = expiration or exps[0]
    if exp not in exps:
        raise HTTPException(404, f"expiration {exp} not in snapshot")
    by_strike: dict[str, dict[OptionRight, OptionQuote]] = {}
    for q in snap.for_expiration(exp):
        by_strike.setdefault(str(q.contract.strike), {})[q.contract.right] = q
    rows = [
        {"strike": k, "call": _side(v.get(OptionRight.CALL)), "put": _side(v.get(OptionRight.PUT))}
        for k, v in sorted(by_strike.items(), key=lambda kv: float(kv[0]))
    ]
    now = datetime.now(UTC)
    metrics = expiry_metrics(snap, exp, now)
    return {
        "underlying": snap.underlying,
        "underlying_price": snap.underlying_price,
        "snapshot_id": snap_id,
        "expiration": exp,
        "expirations": exps,
        "provenance": snap.provenance.model_dump(mode="json"),
        "metrics": metrics.model_dump(mode="json") if metrics else None,
        "metrics_note": "computed by tcc.analytics from the snapshot's vendor quotes/IV",
        "rows": rows,
    }


@router.get("/{underlying}/term-structure")
async def term(ctx: Ctx, underlying: str) -> dict[str, Any]:
    snap_id, snap = await _load(ctx, underlying, None)
    return {
        "underlying": snap.underlying,
        "underlying_price": snap.underlying_price,
        "snapshot_id": snap_id,
        "provenance": snap.provenance.model_dump(mode="json"),
        "expiries": [m.model_dump(mode="json") for m in term_structure(snap, datetime.now(UTC))],
    }


@router.get("/{underlying}/analytics")
async def analytics_v2(ctx: Ctx, underlying: str) -> dict[str, Any]:
    """Options Analytics v2 from the latest STORED snapshot and stored history.

    Every value is labeled vendor / internal / estimate / proxy with a status
    (ok / stale / insufficient_history / unavailable); nothing is filled in.
    """
    u = underlying.upper()
    if u not in ctx.settings.chain_underlyings:
        raise HTTPException(404, f"no option chains are ingested for {u}")
    report = await ctx.options_analytics.report(u, datetime.now(UTC))
    if report is None:
        raise HTTPException(404, f"no stored chain snapshot for {u} yet")
    return report.model_dump(mode="json")
