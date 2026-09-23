"""Options Analytics v2 service: records IV observations and assembles reports from stored data.

Reports are built only from stored snapshots/bars/observations (never live fetches), so a
report can be reproduced from the database.
"""

from __future__ import annotations

import asyncio
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import Any

from tcc.analytics.options_v2 import (
    CM_TENOR_DAYS,
    NY,
    VIX_FAMILY,
    Inputs,
    OptionsAnalyticsV2,
    build_report,
    session_date,
)
from tcc.analytics.vol_surface import atm_iv, build_slice, constant_maturity_iv, pricing_time
from tcc.db.analytics_repo import AnalyticsRepository
from tcc.db.repository import Repository
from tcc.domain.market import Quote, Timeframe
from tcc.domain.options import OptionChainSnapshot

SERIES_INTERNAL = "atm30_internal"
SERIES_VENDOR_INTERP = "atm30_vendor_interp"
SERIES_CBOE_IV30 = "cboe_iv30"


def chain_observations(snapshot_id: uuid.UUID, chain: OptionChainSnapshot) -> list[dict[str, Any]]:
    """30d constant-maturity ATM IV (internal and vendor-interpolated) for one snapshot."""
    as_of = chain.provenance.as_of
    if as_of is None:
        return []
    qt = pricing_time(as_of)
    slices = [build_slice(chain, e, qt) for e in chain.expirations()]
    out = []
    for series, src, kind in (
        (SERIES_INTERNAL, "internal", "internal"),
        (SERIES_VENDOR_INTERP, "vendor", "internal"),
    ):
        pts = [(sl.t, v) for sl in slices if sl.t > 0 and (v := atm_iv(sl, src))]
        iv = constant_maturity_iv(pts, CM_TENOR_DAYS / 365.0)
        if iv is None:
            continue
        out.append(
            {
                "underlying": chain.underlying,
                "series": series,
                "observed_at": qt,
                "session_date": session_date(qt),
                "value": iv,
                "kind": kind,
                "method": f"{CM_TENOR_DAYS}d constant-maturity ATM IV ({src} contract IVs, "
                "total-variance interpolation)",
                "source": "tcc.analytics" if src == "internal" else "cboe_delayed+tcc.analytics",
                "chain_snapshot_id": snapshot_id,
            }
        )
    return out


def quote_observations(quotes: list[Quote]) -> list[dict[str, Any]]:
    out = []
    for q in quotes:
        as_of = q.provenance.as_of
        if q.iv30 is None or as_of is None:
            continue
        qt = pricing_time(as_of)
        out.append(
            {
                "underlying": q.symbol,
                "series": SERIES_CBOE_IV30,
                "observed_at": qt,
                "session_date": session_date(qt),
                "value": q.iv30 / 100.0,
                "kind": "vendor",
                "method": "Cboe iv30 from the quote feed",
                "source": q.provenance.source,
                "chain_snapshot_id": None,
            }
        )
    return out


class OptionsAnalyticsService:
    def __init__(self, repo: Repository, analytics: AnalyticsRepository, max_age_seconds: float) -> None:
        self._repo = repo
        self._a = analytics
        self._max_age = max_age_seconds

    async def on_chain(self, snapshot_id: uuid.UUID, chain: OptionChainSnapshot) -> int:
        # CPU-bound (hundreds of IV solves): keep it off the event loop
        rows = await asyncio.to_thread(chain_observations, snapshot_id, chain)
        return await self._a.record_iv(rows)

    async def on_quotes(self, quotes: list[Quote]) -> int:
        return await self._a.record_iv(quote_observations(quotes))

    async def backfill(self, underlyings: list[str]) -> int:
        """Idempotently derive observations from every stored chain snapshot and quote."""
        n = 0
        for u in underlyings:
            for sid in await self._a.chain_snapshot_ids(u):
                got = await self._repo.get_chain(snapshot_id=sid)
                if got is not None:
                    n += await self.on_chain(*got)
        n += await self.on_quotes(await self._repo.latest_quotes(underlyings))
        return n

    async def _daily(
        self, symbol: str, since: datetime
    ) -> list[tuple[date, float | None, float | None, float]]:
        bars, _ = await self._repo.get_bars(symbol, Timeframe.D1, start=since)
        return [(b.ts.astimezone(NY).date(), b.high, b.low, b.close) for b in bars]

    async def report(self, underlying: str, now: datetime) -> OptionsAnalyticsV2 | None:
        got = await self._repo.get_chain(underlying=underlying)
        if got is None:
            return None
        sid, chain = got
        since = now - timedelta(days=550)
        iv_series = {
            name: await self._a.daily_series(underlying, name)
            for name in await self._a.series_names(underlying)
        }
        vendor_iv30 = None
        for q in await self._repo.latest_quotes([underlying]):
            if q.iv30 is not None and q.provenance.as_of is not None:
                vendor_iv30 = (q.iv30 / 100.0, q.provenance.as_of)
        vix: dict[str, list[tuple[date, float]]] = {}
        for sym in VIX_FAMILY:
            vix[sym] = [(d, c) for d, _, _, c in await self._daily(sym, since)]
        return await asyncio.to_thread(
            build_report,
            Inputs(
                chain=chain,
                chain_snapshot_id=str(sid),
                now=now,
                max_age_seconds=self._max_age,
                daily_bars=await self._daily(underlying, since),
                iv_series=iv_series,
                vendor_iv30=vendor_iv30,
                vix_family=vix,
            ),
        )


__all__ = ["UTC", "OptionsAnalyticsService", "chain_observations", "quote_observations"]
