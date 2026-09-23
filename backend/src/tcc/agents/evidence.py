"""Evidence packs: the only facts an agent sees, each with a stable id and provenance."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from typing import Annotated, Any

from pydantic import AwareDatetime, BaseModel, ConfigDict, StringConstraints

from tcc.analytics.quality import Metric, Status, ValueKind

FactId = Annotated[str, StringConstraints(pattern=r"^[a-z0-9_.:\-]{3,120}$")]


class Fact(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    id: FactId
    label: str
    value: float | str | bool | None
    unit: str = ""
    kind: ValueKind
    status: Status
    source: str
    method: str = ""
    as_of: AwareDatetime | None = None

    @property
    def citable(self) -> bool:
        """Only facts that carry a value can support a claim."""
        return self.status in (Status.OK, Status.STALE) and self.value is not None


def fact_from_metric(fid: str, label: str, m: Metric) -> Fact:
    return Fact(
        id=fid,
        label=label,
        value=m.value,
        unit=m.unit,
        kind=m.kind,
        status=m.status,
        source=m.source,
        method=m.method + (f" ({m.note})" if m.note else ""),
        as_of=m.as_of,
    )


def plain_fact(
    fid: str,
    label: str,
    value: float | str | bool | None,
    *,
    source: str,
    kind: ValueKind = ValueKind.INTERNAL,
    unit: str = "",
    method: str = "",
    as_of: datetime | None = None,
    stale: bool = False,
) -> Fact:
    status = Status.UNAVAILABLE if value is None else (Status.STALE if stale else Status.OK)
    return Fact(
        id=fid,
        label=label,
        value=value,
        unit=unit,
        kind=kind,
        status=status,
        source=source,
        method=method,
        as_of=as_of,
    )


class EvidencePack(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    facts: dict[str, Fact]
    refs: list[str]
    """Stored inputs the facts came from (chain snapshot ids, bar series, decision ids...)."""

    def digest(self) -> str:
        body = json.dumps(self.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(body.encode()).hexdigest()

    def subset(self, prefixes: tuple[str, ...]) -> EvidencePack:
        return EvidencePack(
            facts={k: v for k, v in self.facts.items() if k.startswith(prefixes)}, refs=self.refs
        )

    def merged(self, other: EvidencePack) -> EvidencePack:
        return EvidencePack(
            facts={**self.facts, **other.facts}, refs=sorted(set(self.refs) | set(other.refs))
        )

    def for_prompt(self) -> list[dict[str, Any]]:
        """Compact JSON rows for the model (id, label, value, unit, kind, status, as_of)."""
        rows = []
        for f in sorted(self.facts.values(), key=lambda x: x.id):
            v = round(f.value, 6) if isinstance(f.value, float) else f.value
            rows.append(
                {
                    "id": f.id,
                    "label": f.label,
                    "value": v,
                    "unit": f.unit,
                    "kind": f.kind.value,
                    "status": f.status.value,
                    "as_of": f.as_of.isoformat() if f.as_of else None,
                }
            )
        return rows
