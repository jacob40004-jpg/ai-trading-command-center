"""Deterministic, server-side classification of imported economic releases.

The bridge never tells TCC what an event *means* for risk; TCC decides from the release
name/category/country with fixed rules. Unrecognised releases become ``OTHER``.
"""

from __future__ import annotations

import re

from tcc.bridge.schemas import CalendarQuery, EconomicEventIn, Impact
from tcc.domain.calendar import EventType, Importance

_RULES: tuple[tuple[re.Pattern[str], EventType], ...] = (
    (re.compile(r"fomc minutes", re.I), EventType.FOMC_MINUTES),
    (
        re.compile(
            r"fed(eral)? (interest )?rate decision|fed monetary policy statement|fomc (statement|press "
            r"conference|rate decision)|federal funds (target )?rate",
            re.I,
        ),
        EventType.FOMC_DECISION,
    ),
    (re.compile(r"^consumer price index|\bcpi\b", re.I), EventType.CPI),
    (re.compile(r"^producer price index|\bppi\b", re.I), EventType.PPI),
    (re.compile(r"non-?farm payrolls|unemployment rate|average hourly earnings", re.I), EventType.NFP),
    (
        re.compile(r"personal consumption expenditure|\bpce\b|personal income|personal spending", re.I),
        EventType.PCE,
    ),
    (re.compile(r"gross domestic product|\bgdp\b", re.I), EventType.GDP),
)

# Category a covered type lives in (a query filtered to other categories doesn't cover it).
TYPE_CATEGORIES: dict[EventType, set[str]] = {
    EventType.CPI: {"inflation"},
    EventType.PPI: {"inflation"},
    EventType.PCE: {"inflation", "consumption"},
    EventType.NFP: {"labor-market"},
    EventType.FOMC_DECISION: {"central-banks", "interest-rates"},
    EventType.FOMC_MINUTES: {"central-banks"},
    EventType.GDP: {"economic-activity"},
}
_IMPORTANCE = {
    Impact.HIGH: Importance.HIGH,
    Impact.MEDIUM: Importance.MEDIUM,
    Impact.LOW: Importance.LOW,
    Impact.NONE: Importance.LOW,
}


def classify(e: EconomicEventIn) -> EventType:
    if e.country != "US":
        return EventType.OTHER
    for pattern, et in _RULES:
        if pattern.search(e.name):
            return et
    return EventType.OTHER


def importance(e: EconomicEventIn) -> Importance:
    return _IMPORTANCE[e.impact]


def covered_types(q: CalendarQuery) -> set[EventType]:
    """Event types for which an empty result genuinely means "none scheduled"."""
    if "US" not in q.countries:
        return set()
    if q.impacts is not None and Impact.HIGH not in q.impacts:
        return set()
    out = set()
    for et, cats in TYPE_CATEGORIES.items():
        if q.categories is None or cats & set(q.categories):
            out.add(et)
    return out
