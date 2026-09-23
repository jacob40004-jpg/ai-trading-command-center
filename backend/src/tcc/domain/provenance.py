"""Data provenance.

Every number the system shows or reasons about carries a Provenance record: where it
came from, when it was fetched, what moment it describes, and whether it is real-time,
delayed, end-of-day, or computed by us. This is the mechanism that keeps the system
honest about data quality -- nothing is ever presented without its origin.
"""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum

from pydantic import AwareDatetime, BaseModel, ConfigDict


class DataQuality(StrEnum):
    REALTIME = "realtime"
    DELAYED = "delayed"
    END_OF_DAY = "end_of_day"
    COMPUTED = "computed"


class Provenance(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    source: str
    """Stable provider id, e.g. ``cboe_delayed``, ``robinhood_mcp``, ``fred``."""
    fetched_at: AwareDatetime
    """When our system received the data."""
    as_of: AwareDatetime | None = None
    """The market moment the data describes, if the provider states it."""
    quality: DataQuality
    delay_seconds: int | None = None
    """Nominal provider delay (e.g. 900 for 15-minute delayed data)."""
    notes: str | None = None

    def age_seconds(self, now: datetime) -> float:
        """Seconds between ``fetched_at`` and ``now``."""
        return (now - self.fetched_at).total_seconds()
