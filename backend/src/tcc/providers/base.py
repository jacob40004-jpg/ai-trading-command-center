"""Provider interfaces.

The rest of the system depends only on these protocols. Adding ThetaData, Cboe DataShop,
Polygon, Databento, ORATS, Schwab, etc. means writing one adapter class that satisfies a
protocol and registering it -- no changes to analytics, risk, storage, or the API.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Protocol, runtime_checkable

from pydantic import BaseModel, ConfigDict

from tcc.domain.calendar import EconomicEvent, EventType
from tcc.domain.market import BarSeries, Quote, Timeframe
from tcc.domain.options import OptionChainSnapshot
from tcc.domain.provenance import Provenance
from tcc.risk.models import AccountState


class ProviderError(RuntimeError):
    """A provider failed. Callers surface this; they never substitute fabricated data."""


class ProviderNotConfigured(ProviderError):
    pass


@runtime_checkable
class QuoteProvider(Protocol):
    provider_id: str

    async def get_quotes(self, symbols: list[str]) -> list[Quote]: ...


@runtime_checkable
class OptionChainProvider(Protocol):
    provider_id: str

    async def get_chain(
        self,
        underlying: str,
        *,
        max_expiries: int,
        strike_window_pct: float | None,
        anchor_days: tuple[int, ...] = (),
    ) -> OptionChainSnapshot: ...


@runtime_checkable
class BarsProvider(Protocol):
    provider_id: str

    async def get_bars(
        self, symbol: str, timeframe: Timeframe, *, start: date | None = None
    ) -> BarSeries: ...


class CalendarResult(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    events: list[EconomicEvent]
    covered_types: list[EventType]
    covered_through: date | None
    provenance: Provenance


@runtime_checkable
class EconomicCalendarProvider(Protocol):
    provider_id: str

    async def get_events(self, start: date, end: date) -> CalendarResult: ...


class SeriesPoint(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    date: date
    value: float


class Series(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    series_id: str
    title: str
    units: str
    points: list[SeriesPoint]
    provenance: Provenance


@runtime_checkable
class EconomicSeriesProvider(Protocol):
    provider_id: str

    async def get_series(self, series_id: str, *, start: date | None = None) -> Series: ...


@runtime_checkable
class AccountProvider(Protocol):
    provider_id: str

    async def get_account_state(self, now: datetime) -> AccountState: ...
