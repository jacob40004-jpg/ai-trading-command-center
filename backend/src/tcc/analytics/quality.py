"""Value envelopes for analytics: every number says what it is and whether it is usable.

* ``kind``: who produced the number:
  - ``vendor``: reported by a data vendor as-is (e.g. Cboe IV, VIX);
  - ``internal``: computed deterministically by TCC from vendor inputs;
  - ``estimate``: computed under stated, unverifiable assumptions (e.g. GEX dealer positioning);
  - ``proxy``: a related instrument's value standing in (e.g. VIX for SPY 30-day IV), always
    labeled with what it stands in for.
* ``status``:
  - ``ok``;
  - ``stale``: a value exists but its inputs are older than the freshness limit;
  - ``insufficient_history``: not enough stored observations; the value is None;
  - ``unavailable``: the inputs are missing or unusable; the value is None.

A value is never filled in when the status is ``insufficient_history`` or ``unavailable``.
"""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum

from pydantic import AwareDatetime, BaseModel, ConfigDict, model_validator


class ValueKind(StrEnum):
    VENDOR = "vendor"
    INTERNAL = "internal"
    ESTIMATE = "estimate"
    PROXY = "proxy"


class Status(StrEnum):
    OK = "ok"
    STALE = "stale"
    INSUFFICIENT_HISTORY = "insufficient_history"
    UNAVAILABLE = "unavailable"


class Metric(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    value: float | None
    kind: ValueKind
    status: Status
    source: str
    """Vendor or TCC component that produced it, e.g. ``cboe_delayed``, ``tcc.analytics.vol_surface``."""
    method: str
    as_of: AwareDatetime | None = None
    """As-of time of the underlying data (never the fetch/compute time)."""
    unit: str = ""
    note: str | None = None
    inputs: list[str] = []
    """References to stored inputs (chain snapshot ids, series names) for reproducibility."""

    @model_validator(mode="after")
    def _no_value_without_data(self) -> Metric:
        if self.status in (Status.INSUFFICIENT_HISTORY, Status.UNAVAILABLE) and self.value is not None:
            raise ValueError(f"a {self.status.value} metric cannot carry a value")
        if self.status in (Status.OK, Status.STALE) and self.value is None:
            raise ValueError(f"a {self.status.value} metric needs a value")
        return self


def unavailable(kind: ValueKind, source: str, method: str, reason: str, **kw: object) -> Metric:
    return Metric(
        value=None, kind=kind, status=Status.UNAVAILABLE, source=source, method=method, note=reason, **kw
    )


def measured(
    value: float,
    kind: ValueKind,
    source: str,
    method: str,
    as_of: datetime | None,
    *,
    stale: bool,
    unit: str = "",
    note: str | None = None,
    inputs: list[str] | None = None,
) -> Metric:
    return Metric(
        value=value,
        kind=kind,
        status=Status.STALE if stale else Status.OK,
        source=source,
        method=method,
        as_of=as_of,
        unit=unit,
        note=note,
        inputs=inputs or [],
    )
