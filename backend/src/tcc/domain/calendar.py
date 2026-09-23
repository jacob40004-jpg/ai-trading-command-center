"""Economic / market events used by the event-blackout risk rule and the macro calendar."""

from __future__ import annotations

from enum import StrEnum

from pydantic import AwareDatetime, BaseModel, ConfigDict


class EventType(StrEnum):
    FOMC_DECISION = "fomc_decision"
    FOMC_MINUTES = "fomc_minutes"
    CPI = "cpi"
    PPI = "ppi"
    PCE = "pce"
    NFP = "nfp"
    GDP = "gdp"
    FED_SPEAKER = "fed_speaker"
    OTHER = "other"


class Importance(StrEnum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"


class EconomicEvent(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    event_type: EventType
    name: str
    scheduled_at: AwareDatetime
    importance: Importance = Importance.HIGH
    source: str
    """Provider id (``federal_reserve``, ``manual_calendar``, ...)."""
