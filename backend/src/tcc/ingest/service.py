"""Background ingestion: pulls from providers on schedules, persists, and broadcasts.

Failures are recorded per job and surfaced in the UI; the service never fills gaps with
synthetic values. Unchanged snapshots (same provider as-of time) are not re-stored.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any

from tcc.config import Settings
from tcc.db.bridge_repo import BridgeRepository
from tcc.db.repository import Repository
from tcc.domain.market import Quote, Timeframe
from tcc.domain.options import OptionChainSnapshot
from tcc.providers.base import (
    BarsProvider,
    EconomicCalendarProvider,
    EconomicSeriesProvider,
    OptionChainProvider,
    QuoteProvider,
)

log = logging.getLogger(__name__)

FRED_SERIES = ("DGS2", "DGS10", "DGS30", "DGS3MO", "T10Y2Y")
DAILY_BAR_SYMBOLS = ("SPX", "SPY", "VIX", "QQQ", "IWM", "VIX1D", "VIX9D", "VIX3M", "VIX6M")
"""VIX-family closes are Cboe's SPX implied-vol indices (1d/9d/30d/3m/6m): vendor IV history."""
INTRADAY_SYMBOLS = ("SPX", "SPY")


@dataclass
class JobStatus:
    name: str
    source: str
    interval_seconds: int
    runs: int = 0
    failures: int = 0
    last_run_at: datetime | None = None
    last_success_at: datetime | None = None
    last_error: str | None = None
    last_detail: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "source": self.source,
            "interval_seconds": self.interval_seconds,
            "runs": self.runs,
            "failures": self.failures,
            "last_run_at": self.last_run_at,
            "last_success_at": self.last_success_at,
            "last_error": self.last_error,
            "last_detail": self.last_detail,
            "healthy": self.last_success_at is not None and self.last_error is None,
        }


class Hub:
    """In-process fan-out of update messages to WebSocket subscribers."""

    def __init__(self) -> None:
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()

    def subscribe(self) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=100)
        self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue[dict[str, Any]]) -> None:
        self._subs.discard(q)

    def publish(self, msg: dict[str, Any]) -> None:
        for q in list(self._subs):
            if q.full():
                with contextlib.suppress(asyncio.QueueEmpty):
                    q.get_nowait()
            q.put_nowait(msg)


@dataclass
class IngestionService:
    settings: Settings
    repo: Repository
    hub: Hub
    quotes: QuoteProvider
    chains: OptionChainProvider
    bars: BarsProvider
    calendars: list[EconomicCalendarProvider]
    series: EconomicSeriesProvider
    status: dict[str, JobStatus] = field(default_factory=dict)
    bridge_repo: BridgeRepository | None = None
    """Where calendar coverage (with refresh time) is persisted for the risk engine."""
    on_chain: Callable[[uuid.UUID, OptionChainSnapshot], Awaitable[int]] | None = None
    """Called with each newly stored chain snapshot (records IV observations)."""
    on_quotes: Callable[[list[Quote]], Awaitable[int]] | None = None
    _last_as_of: dict[str, datetime | None] = field(default_factory=dict)
    _tasks: list[asyncio.Task[None]] = field(default_factory=list)

    # ------------------------------------------------------------------ jobs
    async def refresh_quotes(self) -> str:
        quotes = await self.quotes.get_quotes(self.settings.quote_symbols)
        fresh = [
            q for q in quotes if self._changed(f"q:{q.symbol}", q.provenance.as_of or q.provenance.fetched_at)
        ]
        await self.repo.save_quotes(fresh)
        if fresh and self.on_quotes is not None:
            try:
                await self.on_quotes(fresh)
            except Exception as e:
                log.warning("iv30 observation recording failed: %s", e)
        self.hub.publish({"type": "quotes", "data": [q.model_dump(mode="json") for q in quotes]})
        return f"{len(quotes)} quotes ({len(fresh)} new)"

    async def refresh_chains(self) -> str:
        parts = []
        for u in self.settings.chain_underlyings:
            chain = await self.chains.get_chain(
                u,
                max_expiries=self.settings.chain_max_expiries,
                strike_window_pct=self.settings.chain_strike_window_pct,
                anchor_days=tuple(self.settings.chain_anchor_days),
            )
            key = f"c:{u}"
            if self._changed(key, chain.provenance.as_of or chain.provenance.fetched_at):
                snap_id = await self.repo.save_chain(chain)
                if self.on_chain is not None:
                    try:
                        await self.on_chain(snap_id, chain)
                    except Exception as e:  # analytics must not fail market-data ingestion
                        log.warning("iv observation recording failed for %s: %s", u, e)
                self.hub.publish({"type": "chain", "underlying": u, "snapshot_id": str(snap_id)})
                parts.append(f"{u}: {len(chain.quotes)} contracts")
            else:
                parts.append(f"{u}: unchanged")
        return "; ".join(parts)

    async def refresh_daily_bars(self) -> str:
        start = datetime.now(UTC).date() - timedelta(days=365 * 5)
        n = 0
        for sym in DAILY_BAR_SYMBOLS:
            n += await self.repo.upsert_bars(await self.bars.get_bars(sym, Timeframe.D1, start=start))
        return f"{n} daily bars"

    async def refresh_intraday(self) -> str:
        n = 0
        for sym in INTRADAY_SYMBOLS:
            series = await self.bars.get_bars(sym, Timeframe.M1)
            n += await self.repo.upsert_bars(series)
            self.hub.publish({"type": "bars", "symbol": sym, "timeframe": "1m"})
        return f"{n} intraday bars"

    async def refresh_calendar(self) -> str:
        now = datetime.now(UTC)
        today = now.date()
        start, end = today - timedelta(days=30), today + timedelta(days=120)
        parts, errors = [], []
        for cal in self.calendars:
            try:
                res = await cal.get_events(start, end)
            except Exception as e:  # one calendar failing must not hide the others
                errors.append(f"{cal.provider_id}: {e}")
                continue
            await self.repo.upsert_events(res.events)
            if self.bridge_repo is not None and res.covered_types and res.covered_through:
                await self.bridge_repo.upsert_coverage(
                    cal.provider_id, res.covered_types, start, res.covered_through, now
                )
            parts.append(f"{cal.provider_id}: {len(res.events)} events")
        if errors:
            raise RuntimeError("; ".join(errors))
        return "; ".join(parts)

    async def refresh_series(self) -> str:
        start = datetime.now(UTC).date() - timedelta(days=365 * 2)
        for sid in FRED_SERIES:
            s = await self.series.get_series(sid, start=start)
            await self.repo.upsert_series(sid, s.provenance.source, [(p.date, p.value) for p in s.points])
        return f"{len(FRED_SERIES)} series"

    # ------------------------------------------------------------------ scheduling
    def _changed(self, key: str, as_of: datetime | None) -> bool:
        if as_of is not None and self._last_as_of.get(key) == as_of:
            return False
        self._last_as_of[key] = as_of
        return True

    def job_specs(self) -> list[tuple[str, str, int, Callable[[], Awaitable[str]]]]:
        st = self.settings
        return [
            ("quotes", self.quotes.provider_id, st.quote_interval_seconds, self.refresh_quotes),
            ("option_chains", self.chains.provider_id, st.chain_interval_seconds, self.refresh_chains),
            ("intraday_bars", self.bars.provider_id, 60, self.refresh_intraday),
            ("daily_bars", self.bars.provider_id, 6 * 3600, self.refresh_daily_bars),
            (
                "economic_calendar",
                ",".join(c.provider_id for c in self.calendars),
                st.calendar_interval_seconds,
                self.refresh_calendar,
            ),
            ("treasury_yields", self.series.provider_id, 6 * 3600, self.refresh_series),
        ]

    async def run_job(self, name: str, fn: Callable[[], Awaitable[str]]) -> None:
        js = self.status[name]
        js.runs += 1
        js.last_run_at = datetime.now(UTC)
        try:
            js.last_detail = await fn()
            js.last_success_at = datetime.now(UTC)
            js.last_error = None
        except Exception as e:
            js.failures += 1
            js.last_error = f"{type(e).__name__}: {e}"[:500]
            log.warning("ingest job %s failed: %s", name, js.last_error)
        self.hub.publish({"type": "ingest_status", "job": js.as_dict()})

    async def _loop(self, name: str, interval: int, fn: Callable[[], Awaitable[str]]) -> None:
        while True:
            await self.run_job(name, fn)
            await asyncio.sleep(interval)

    def start(self) -> None:
        for name, source, interval, fn in self.job_specs():
            self.status[name] = JobStatus(name, source, interval)
            self._tasks.append(asyncio.create_task(self._loop(name, interval, fn), name=f"ingest:{name}"))

    def register_status_only(self) -> None:
        for name, source, interval, _ in self.job_specs():
            self.status.setdefault(name, JobStatus(name, source, interval))

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        for t in self._tasks:
            with contextlib.suppress(asyncio.CancelledError):
                await t
        self._tasks.clear()
