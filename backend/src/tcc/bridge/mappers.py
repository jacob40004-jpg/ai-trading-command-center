"""Client-side helpers that turn raw connector output into bridge payloads.

These run in (or on behalf of) the Claude bridge session, *before* data reaches TCC; the
server still validates everything independently. Only mappers verified against captured
real connector output live here.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Any

_UNIT_OK = frozenset({"%", "K", "M", "B"})


def bigdata_calendar_to_import(
    raw_events: list[dict[str, Any]],
    *,
    countries: list[str],
    impacts: list[str] | None,
    categories: list[str] | None,
    start_date: date,
    end_date: date,
    captured_at: datetime,
) -> dict[str, Any]:
    """Map ``bigdata_events_calendar`` (economic_calendar) output to an import_economic_events payload.

    ``countries/impacts/categories/start_date/end_date`` must be exactly the filters used in the
    connector call: they determine which event types TCC may treat as covered.
    """
    events = []
    for e in raw_events:
        unit = e.get("metric_unit")
        events.append(
            {
                "name": e["name"],
                "country": e["country"],
                "category": e.get("category"),
                "impact": e["impact"],
                "scheduled_at": e["date"],
                "consensus": e.get("consensus"),
                "prior": e.get("previous"),
                "actual": e.get("actual"),
                "revised": e.get("revised"),
                "unit": unit if unit in _UNIT_OK else None,
            }
        )
    return {
        "schema_version": 1,
        "source": "bigdata_via_claude",
        "captured_at": captured_at.isoformat(),
        "retrieved_with": ["bigdata_events_calendar"],
        "query": {
            "countries": countries,
            "impacts": impacts,
            "categories": categories,
            "start_date": start_date.isoformat(),
            "end_date": end_date.isoformat(),
        },
        "events": events,
    }
