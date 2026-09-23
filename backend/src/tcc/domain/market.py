"""Market data value objects (quotes, bars)."""

from __future__ import annotations

from enum import StrEnum

from pydantic import AwareDatetime, BaseModel, ConfigDict

from tcc.domain.provenance import Provenance


class InstrumentType(StrEnum):
    INDEX = "index"
    ETF = "etf"
    EQUITY = "equity"
    OPTION = "option"


class Quote(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    symbol: str
    """Canonical symbol, e.g. ``SPX``, ``SPY``, ``VIX``."""
    instrument_type: InstrumentType
    last: float | None
    bid: float | None = None
    ask: float | None = None
    open: float | None = None
    high: float | None = None
    low: float | None = None
    prev_close: float | None = None
    change: float | None = None
    change_pct: float | None = None
    volume: float | None = None
    iv30: float | None = None
    """30-day implied volatility index for the underlying, percent (vendor supplied)."""
    last_trade_at: AwareDatetime | None = None
    provenance: Provenance


class Timeframe(StrEnum):
    M1 = "1m"
    D1 = "1d"


class Bar(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    ts: AwareDatetime
    open: float | None
    high: float
    low: float
    close: float
    volume: float | None = None


class BarSeries(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    symbol: str
    timeframe: Timeframe
    bars: list[Bar]
    provenance: Provenance
