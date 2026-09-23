"""FRED (Federal Reserve Bank of St. Louis) economic series via the public CSV endpoint.

No API key is required for ``fredgraph.csv``. Values are end-of-day / as-published.
Note: FRED does not carry the ICE U.S. Dollar Index (DXY). ``DTWEXBGS`` is the Fed's
nominal broad dollar index, a different (trade-weighted) measure, labelled as such.
"""

from __future__ import annotations

import csv
import io
from datetime import UTC, date, datetime

import httpx

from tcc.domain.provenance import DataQuality, Provenance
from tcc.providers.base import ProviderError, Series, SeriesPoint

PROVIDER_ID = "fred"
URL = "https://fred.stlouisfed.org/graph/fredgraph.csv"

KNOWN_SERIES: dict[str, tuple[str, str]] = {
    "DGS3MO": ("3-Month Treasury Constant Maturity", "percent"),
    "DGS2": ("2-Year Treasury Constant Maturity", "percent"),
    "DGS10": ("10-Year Treasury Constant Maturity", "percent"),
    "DGS30": ("30-Year Treasury Constant Maturity", "percent"),
    "T10Y2Y": ("10-Year minus 2-Year Treasury spread", "percent"),
    "DFF": ("Effective Federal Funds Rate", "percent"),
    "DTWEXBGS": ("Nominal Broad U.S. Dollar Index (not DXY)", "index Jan 2006=100"),
    "VIXCLS": ("CBOE Volatility Index close", "index"),
}


def parse_fred_csv(series_id: str, text: str, fetched_at: datetime, start: date | None = None) -> Series:
    reader = csv.reader(io.StringIO(text))
    header = next(reader, None)
    if not header or len(header) < 2 or header[1].strip() != series_id:
        raise ProviderError(f"fred: unexpected CSV header for {series_id}: {header}")
    points = []
    for row in reader:
        if len(row) < 2 or row[1].strip() in ("", "."):
            continue  # FRED marks missing observations (holidays) with "."
        d = date.fromisoformat(row[0])
        if start and d < start:
            continue
        points.append(SeriesPoint(date=d, value=float(row[1])))
    title, units = KNOWN_SERIES.get(series_id, (series_id, ""))
    return Series(
        series_id=series_id,
        title=title,
        units=units,
        points=points,
        provenance=Provenance(
            source=PROVIDER_ID,
            fetched_at=fetched_at,
            as_of=datetime.combine(points[-1].date, datetime.min.time(), tzinfo=UTC) if points else None,
            quality=DataQuality.END_OF_DAY,
        ),
    )


class FredCsvProvider:
    provider_id = PROVIDER_ID

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def get_series(self, series_id: str, *, start: date | None = None) -> Series:
        params = {"id": series_id}
        if start:
            params["cosd"] = start.isoformat()
        try:
            r = await self._client.get(URL, params=params, timeout=30.0)
            r.raise_for_status()
        except httpx.HTTPError as e:
            raise ProviderError(f"fred: {series_id} failed: {e}") from e
        return parse_fred_csv(series_id, r.text, datetime.now(UTC), start)
