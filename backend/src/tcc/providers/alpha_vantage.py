"""Alpha Vantage REST adapter (optional; requires TCC_ALPHA_VANTAGE_API_KEY).

Implements QuoteProvider for equities/ETFs via GLOBAL_QUOTE. Alpha Vantage does not serve
index levels (SPX/VIX) through GLOBAL_QUOTE; those come from Cboe or Robinhood.
Data quality depends on the key's entitlement: free keys return end-of-day/delayed data,
so quotes are labelled DELAYED unless ``entitlement="realtime"`` is configured.
The API key is sent as a query parameter (Alpha Vantage's scheme) and is never logged.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

import httpx
from pydantic import SecretStr

from tcc.domain.market import InstrumentType, Quote
from tcc.domain.provenance import DataQuality, Provenance
from tcc.providers.base import ProviderError

PROVIDER_ID = "alpha_vantage"
URL = "https://www.alphavantage.co/query"


def parse_global_quote(symbol: str, payload: dict[str, Any], fetched_at: datetime, realtime: bool) -> Quote:
    if "Note" in payload or "Information" in payload:
        # Rate limit / entitlement messages; surface them rather than returning empty data.
        raise ProviderError(f"alpha_vantage: {payload.get('Note') or payload.get('Information')}")
    q = payload.get("Global Quote")
    if not isinstance(q, dict) or not q.get("05. price"):
        raise ProviderError(f"alpha_vantage: no quote for {symbol}")

    def f(key: str) -> float | None:
        v = q.get(key)
        try:
            return float(str(v).rstrip("%")) if v not in (None, "") else None
        except ValueError:
            return None

    return Quote(
        symbol=symbol.upper(),
        instrument_type=InstrumentType.ETF,
        last=f("05. price"),
        open=f("02. open"),
        high=f("03. high"),
        low=f("04. low"),
        prev_close=f("08. previous close"),
        change=f("09. change"),
        change_pct=f("10. change percent"),
        volume=f("06. volume"),
        provenance=Provenance(
            source=PROVIDER_ID,
            fetched_at=fetched_at,
            quality=DataQuality.REALTIME if realtime else DataQuality.DELAYED,
            notes=f"latest trading day {q.get('07. latest trading day')}",
        ),
    )


class AlphaVantageProvider:
    provider_id = PROVIDER_ID

    def __init__(self, client: httpx.AsyncClient, api_key: SecretStr, entitlement: str | None = None) -> None:
        self._client = client
        self._key = api_key
        self._entitlement = entitlement

    async def _query(self, params: dict[str, str]) -> dict[str, Any]:
        full = {**params, "apikey": self._key.get_secret_value()}
        if self._entitlement:
            full["entitlement"] = self._entitlement
        try:
            r = await self._client.get(URL, params=full, timeout=30.0)
            r.raise_for_status()
            data = r.json()
        except (httpx.HTTPError, ValueError) as e:
            # Don't include the URL (it contains the key).
            raise ProviderError(
                f"alpha_vantage: {params.get('function')} failed: {type(e).__name__}"
            ) from None
        if not isinstance(data, dict):
            raise ProviderError("alpha_vantage: non-object JSON")
        return data

    async def get_quotes(self, symbols: list[str]) -> list[Quote]:
        out = []
        for s in symbols:
            payload = await self._query({"function": "GLOBAL_QUOTE", "symbol": s})
            out.append(parse_global_quote(s, payload, datetime.now(UTC), self._entitlement == "realtime"))
        return out
