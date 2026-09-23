"""FOMC meeting calendar parsed from federalreserve.gov.

Only scheduled two-day meetings are emitted (single-day notation votes / unscheduled
calls are skipped). The policy statement is released at 14:00 ET on the final day.
If the page layout changes the parser raises instead of returning partial data.
"""

from __future__ import annotations

import re
from datetime import UTC, date, datetime, time
from zoneinfo import ZoneInfo

import httpx

from tcc.domain.calendar import EconomicEvent, EventType, Importance
from tcc.domain.provenance import DataQuality, Provenance
from tcc.providers.base import CalendarResult, ProviderError

NY = ZoneInfo("America/New_York")
PROVIDER_ID = "federal_reserve"
URL = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm"

_MONTHS = {
    m: i
    for i, m in enumerate(
        ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], start=1
    )
}
_YEAR_RE = re.compile(r"(\d{4}) FOMC Meetings")
_MEETING_RE = re.compile(
    r"fomc-meeting__month[^>]*>(?P<month>.*?)</div>.*?fomc-meeting__date[^>]*>(?P<date>.*?)</div>", re.S
)
_TAG_RE = re.compile(r"<[^>]+>")


def _month_num(name: str) -> int:
    key = name.strip().lower()[:3]
    if key not in _MONTHS:
        raise ProviderError(f"fomc: unknown month {name!r}")
    return _MONTHS[key]


def parse_fomc_html(html: str) -> list[tuple[date, bool]]:
    """Return (decision_date, has_projections) for scheduled meetings."""
    headers = list(_YEAR_RE.finditer(html))
    if not headers:
        raise ProviderError("fomc: no '<year> FOMC Meetings' sections found; page layout changed?")
    out: list[tuple[date, bool]] = []
    for i, h in enumerate(headers):
        year = int(h.group(1))
        section = html[h.end() : headers[i + 1].start() if i + 1 < len(headers) else len(html)]
        for m in _MEETING_RE.finditer(section):
            month_txt = _TAG_RE.sub("", m["month"]).strip()
            date_txt = _TAG_RE.sub("", m["date"]).strip()
            dm = re.match(r"^(\d{1,2})-(\d{1,2})(\*?)", date_txt)
            if dm is None:
                continue  # notation vote, unscheduled, or single-day entries
            months = month_txt.split("/")
            end_month = _month_num(months[-1])
            end_day = int(dm.group(2))
            out.append((date(year, end_month, end_day), dm.group(3) == "*"))
    if not out:
        raise ProviderError("fomc: sections found but no meetings parsed; page layout changed?")
    return sorted(set(out))


def fomc_events(meetings: list[tuple[date, bool]]) -> list[EconomicEvent]:
    return [
        EconomicEvent(
            event_type=EventType.FOMC_DECISION,
            name="FOMC rate decision" + (" + SEP/dot plot" if sep else ""),
            scheduled_at=datetime.combine(d, time(14, 0), tzinfo=NY),
            importance=Importance.HIGH,
            source=PROVIDER_ID,
        )
        for d, sep in meetings
    ]


class FedFomcCalendarProvider:
    provider_id = PROVIDER_ID

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def get_events(self, start: date, end: date) -> CalendarResult:
        try:
            r = await self._client.get(URL, timeout=30.0)
            r.raise_for_status()
        except httpx.HTTPError as e:
            raise ProviderError(f"fomc: fetch failed: {e}") from e
        meetings = parse_fomc_html(r.text)
        events = [e for e in fomc_events(meetings) if start <= e.scheduled_at.date() <= end]
        return CalendarResult(
            events=events,
            covered_types=[EventType.FOMC_DECISION],
            covered_through=max(d for d, _ in meetings),
            provenance=Provenance(
                source=PROVIDER_ID, fetched_at=datetime.now(UTC), quality=DataQuality.END_OF_DAY
            ),
        )
