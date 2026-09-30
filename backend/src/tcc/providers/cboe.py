"""Cboe delayed market data (free, no API key).

Source: the public JSON feeds behind cboe.com's delayed-quote pages.
* Quotes and option chains are delayed ~15 minutes -> ``DataQuality.DELAYED``.
* The feed's ``timestamp`` is UTC (matches the HTTP Last-Modified header); trade times
  (``last_trade_time``, intraday ``datetime``) are US/Eastern local time.
* Chains include vendor IV and Greeks, plus volume and open interest.

This is intended for personal, non-commercial research use. Respect Cboe's terms of use;
polling intervals default to >= 30s and responses are cached briefly.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from tcc.domain.market import Bar, BarSeries, InstrumentType, Quote, Timeframe
from tcc.domain.options import OccParseError, OptionChainSnapshot, OptionQuote, parse_occ_symbol
from tcc.domain.provenance import DataQuality, Provenance
from tcc.providers.base import ProviderError

NY = ZoneInfo("America/New_York")
BASE = "https://cdn.cboe.com/api/global/delayed_quotes"
PROVIDER_ID = "cboe_delayed"
DELAY_SECONDS = 15 * 60

# Canonical symbol -> Cboe feed symbol (indexes are prefixed with "_").
_INDEXES = {"SPX", "VIX", "NDX", "RUT", "DJX", "XSP", "VIX1D", "VIX9D", "VIX3M", "VIX6M", "VVIX", "SKEW"}
_ETFS = {"SPY", "QQQ", "IWM", "DIA", "TLT", "GLD"}


def feed_symbol(symbol: str) -> str:
    s = symbol.upper()
    return f"_{s}" if s in _INDEXES else s


def _instrument_type(symbol: str) -> InstrumentType:
    s = symbol.upper()
    if s in _INDEXES:
        return InstrumentType.INDEX
    if s in _ETFS:
        return InstrumentType.ETF
    return InstrumentType.EQUITY


def _utc_ts(raw: str | None) -> datetime | None:
    """Parse the feed's UTC ``timestamp``. Some feeds (ETF history) send only a time of
    day; a date is never guessed, so those return None."""
    if not raw:
        return None
    try:
        return datetime.strptime(raw, "%Y-%m-%d %H:%M:%S").replace(tzinfo=UTC)
    except ValueError:
        return None


def _et_ts(raw: str | None) -> datetime | None:
    if not raw:
        return None
    return datetime.fromisoformat(raw).replace(tzinfo=NY)


def _num(v: Any) -> float | None:
    if v is None or v == "":
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _nz(v: Any) -> float | None:
    """Cboe uses 0 for 'no value' on bid/ask/iv of indexes; map to None."""
    x = _num(v)
    return None if x is None or x == 0 else x


def _provenance(payload: dict[str, Any], fetched_at: datetime, notes: str | None = None) -> Provenance:
    return Provenance(
        source=PROVIDER_ID,
        fetched_at=fetched_at,
        as_of=_utc_ts(payload.get("timestamp")),
        quality=DataQuality.DELAYED,
        delay_seconds=DELAY_SECONDS,
        notes=notes,
    )


def parse_quote(symbol: str, payload: dict[str, Any], fetched_at: datetime) -> Quote:
    d = payload.get("data")
    if not isinstance(d, dict) or "current_price" not in d:
        raise ProviderError(f"cboe: unexpected quote payload for {symbol}")
    return Quote(
        symbol=symbol.upper(),
        instrument_type=_instrument_type(symbol),
        last=_num(d.get("current_price")),
        bid=_nz(d.get("bid")),
        ask=_nz(d.get("ask")),
        open=_nz(d.get("open")),
        high=_nz(d.get("high")),
        low=_nz(d.get("low")),
        prev_close=_nz(d.get("prev_day_close")),
        change=_num(d.get("price_change")),
        change_pct=_num(d.get("price_change_percent")),
        volume=_num(d.get("volume")),
        iv30=_nz(d.get("iv30")),
        last_trade_at=_et_ts(d.get("last_trade_time")),
        provenance=_provenance(payload, fetched_at),
    )


def parse_chain(
    underlying: str,
    payload: dict[str, Any],
    fetched_at: datetime,
    *,
    max_expiries: int,
    strike_window_pct: float | None,
    today: date,
    anchor_days: tuple[int, ...] = (),
) -> OptionChainSnapshot:
    """Keeps the first ``max_expiries`` expiries plus, for each ``anchor_days`` tenor, the
    expiries immediately before and after it (so constant-maturity IV can be interpolated,
    never extrapolated)."""
    d = payload.get("data")
    if not isinstance(d, dict) or not isinstance(d.get("options"), list):
        raise ProviderError(f"cboe: unexpected chain payload for {underlying}")
    spot = _num(d.get("current_price"))
    if spot is None or spot <= 0:
        raise ProviderError(f"cboe: chain for {underlying} has no underlying price")
    # Expiries are judged against the data's own as-of date, not the wall clock: a snapshot
    # describes the market at its as-of time (its staleness is judged separately, by as_of).
    # Contracts whose expiry close is already behind the as-of time are dropped too.
    data_ts = _utc_ts(payload.get("timestamp"))
    if data_ts is None:
        ref_day = today
    else:
        local = data_ts.astimezone(NY)
        ref_day = local.date() + timedelta(days=1 if local.time() >= time(16, 15) else 0)

    parsed: list[OptionQuote] = []
    for row in d["options"]:
        try:
            contract = parse_occ_symbol(str(row.get("option", "")))
        except OccParseError:
            continue
        if contract.expiration < ref_day:
            continue
        if strike_window_pct is not None:
            k = float(contract.strike)
            if abs(k - spot) > spot * strike_window_pct:
                continue
        parsed.append(
            OptionQuote(
                contract=contract,
                bid=_num(row.get("bid")),
                ask=_num(row.get("ask")),
                last=_nz(row.get("last_trade_price")),
                volume=_num(row.get("volume")),
                open_interest=_num(row.get("open_interest")),
                iv=_nz(row.get("iv")),
                delta=_num(row.get("delta")) if _nz(row.get("iv")) else None,
                gamma=_num(row.get("gamma")) if _nz(row.get("iv")) else None,
                theta=_num(row.get("theta")) if _nz(row.get("iv")) else None,
                vega=_num(row.get("vega")) if _nz(row.get("iv")) else None,
            )
        )
    all_exp = sorted({q.contract.expiration for q in parsed})
    keep = set(all_exp[:max_expiries])
    for days in anchor_days:
        target = ref_day + timedelta(days=days)
        before = [e for e in all_exp if e <= target]
        after = [e for e in all_exp if e >= target]
        keep.update(x for x in (before[-1] if before else None, after[0] if after else None) if x)
    quotes = [q for q in parsed if q.contract.expiration in keep]
    return OptionChainSnapshot(
        underlying=underlying.upper(),
        underlying_price=spot,
        quotes=quotes,
        provenance=_provenance(payload, fetched_at, notes="vendor IV/greeks; 15-min delayed"),
    )


def parse_daily_history(
    symbol: str, payload: dict[str, Any], fetched_at: datetime, start: date | None
) -> BarSeries:
    rows = payload.get("data")
    if not isinstance(rows, list):
        raise ProviderError(f"cboe: unexpected history payload for {symbol}")
    bars: list[Bar] = []
    for r in rows:
        day = date.fromisoformat(r["date"])
        if start and day < start:
            continue
        close = _num(r.get("close"))
        high, low = _num(r.get("high")), _num(r.get("low"))
        if close is None or high is None or low is None:
            continue
        bars.append(
            Bar(
                ts=datetime.combine(day, time(16, 0), tzinfo=NY),
                open=_nz(r.get("open")),  # early index history has open=0 (unknown)
                high=high,
                low=low,
                close=close,
                volume=_nz(r.get("volume")),
            )
        )
    prov = Provenance(
        source=PROVIDER_ID,
        fetched_at=fetched_at,
        as_of=bars[-1].ts if bars else None,  # the last completed session in the feed
        quality=DataQuality.END_OF_DAY,
        notes="daily OHLC; ETF history can lag index history by one session",
    )
    return BarSeries(symbol=symbol.upper(), timeframe=Timeframe.D1, bars=bars, provenance=prov)


def parse_intraday(symbol: str, payload: dict[str, Any], fetched_at: datetime) -> BarSeries:
    rows = payload.get("data")
    if not isinstance(rows, list):
        raise ProviderError(f"cboe: unexpected intraday payload for {symbol}")
    bars: list[Bar] = []
    for r in rows:
        p = r.get("price") or {}
        vol = (r.get("volume") or {}).get("stock_volume")
        high, low, close = _num(p.get("high")), _num(p.get("low")), _num(p.get("close"))
        if high is None or low is None or close is None:
            continue
        bars.append(
            Bar(
                ts=datetime.fromisoformat(r["datetime"]).replace(tzinfo=NY),
                open=_num(p.get("open")),
                high=high,
                low=low,
                close=close,
                volume=_num(vol),
            )
        )
    prov = _provenance(payload, fetched_at, notes="1-minute bars; 15-min delayed")
    return BarSeries(symbol=symbol.upper(), timeframe=Timeframe.M1, bars=bars, provenance=prov)


class CboeDelayedProvider:
    """Implements QuoteProvider, OptionChainProvider and BarsProvider."""

    provider_id = PROVIDER_ID

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def _get(self, path: str) -> dict[str, Any]:
        try:
            r = await self._client.get(f"{BASE}/{path}", timeout=30.0)
            r.raise_for_status()
            data = r.json()
        except (httpx.HTTPError, ValueError) as e:
            raise ProviderError(f"cboe: GET {path} failed: {e}") from e
        if not isinstance(data, dict):
            raise ProviderError(f"cboe: GET {path} returned non-object JSON")
        return data

    async def get_quotes(self, symbols: list[str]) -> list[Quote]:
        out = []
        for s in symbols:
            payload = await self._get(f"quotes/{feed_symbol(s)}.json")
            out.append(parse_quote(s, payload, datetime.now(UTC)))
        return out

    async def get_chain(
        self,
        underlying: str,
        *,
        max_expiries: int,
        strike_window_pct: float | None,
        anchor_days: tuple[int, ...] = (),
    ) -> OptionChainSnapshot:
        payload = await self._get(f"options/{feed_symbol(underlying)}.json")
        now = datetime.now(UTC)
        return parse_chain(
            underlying,
            payload,
            now,
            max_expiries=max_expiries,
            strike_window_pct=strike_window_pct,
            today=now.astimezone(NY).date(),
            anchor_days=anchor_days,
        )

    async def get_bars(self, symbol: str, timeframe: Timeframe, *, start: date | None = None) -> BarSeries:
        if timeframe == Timeframe.D1:
            payload = await self._get(f"charts/historical/{feed_symbol(symbol)}.json")
            return parse_daily_history(symbol, payload, datetime.now(UTC), start)
        payload = await self._get(f"charts/intraday/{feed_symbol(symbol)}.json")
        return parse_intraday(symbol, payload, datetime.now(UTC))
