"""File-backed providers: the manual economic calendar."""

from __future__ import annotations

from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import yaml
from pydantic import BaseModel, ConfigDict

from tcc.domain.calendar import EconomicEvent, EventType, Importance
from tcc.domain.provenance import DataQuality, Provenance
from tcc.providers.base import CalendarResult, ProviderError

NY = ZoneInfo("America/New_York")


class _Coverage(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event_type: EventType
    through: date


class _ManualEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event_type: EventType
    name: str
    scheduled_at: datetime
    importance: Importance = Importance.HIGH


class _ManualCalendarFile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    covers: list[_Coverage] = []
    events: list[_ManualEvent] = []


class ManualCalendarProvider:
    provider_id = "manual_calendar"

    def __init__(self, path: Path) -> None:
        self._path = path

    def _load(self) -> _ManualCalendarFile:
        if not self._path.exists():
            return _ManualCalendarFile()
        raw: Any = yaml.safe_load(self._path.read_text()) or {}
        try:
            return _ManualCalendarFile.model_validate(raw)
        except ValueError as e:
            raise ProviderError(f"manual calendar {self._path} is invalid: {e}") from e

    async def get_events(self, start: date, end: date) -> CalendarResult:
        f = self._load()
        events = []
        for e in f.events:
            at = e.scheduled_at if e.scheduled_at.tzinfo else e.scheduled_at.replace(tzinfo=NY)
            if start <= at.astimezone(NY).date() <= end:
                events.append(
                    EconomicEvent(
                        event_type=e.event_type,
                        name=e.name,
                        scheduled_at=at,
                        importance=e.importance,
                        source=self.provider_id,
                    )
                )
        # A type counts as covered only if the file declares coverage through the window end.
        covered = sorted({c.event_type for c in f.covers if c.through >= end})
        through = min((c.through for c in f.covers), default=None)
        return CalendarResult(
            events=events,
            covered_types=covered,
            covered_through=through,
            provenance=Provenance(
                source=self.provider_id,
                fetched_at=datetime.now(UTC),
                quality=DataQuality.END_OF_DAY,
                notes=f"user-maintained file {self._path.name}",
            ),
        )
