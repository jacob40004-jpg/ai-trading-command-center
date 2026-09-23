"""Account profiles: the only place that decides whether data is development or real.

* ``kind: static`` + ``environment: development`` -> fixed test profile (dev.yaml)
* ``kind: broker_snapshot`` + ``environment: live|paper`` -> filled by bridge imports

The environment of every stored row, decision and journal trade is taken from the
profile, never from caller-supplied data, so development and real data cannot mix.
"""

from __future__ import annotations

from enum import StrEnum
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, ConfigDict, Field, model_validator

from tcc.risk.models import AccountEnvironment


class ProfileKind(StrEnum):
    STATIC = "static"
    BROKER_SNAPSHOT = "broker_snapshot"


class AccountProfile(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    profile_id: str = Field(pattern=r"^[a-z0-9_]{2,40}$")
    display_name: str = Field(min_length=1, max_length=80)
    environment: AccountEnvironment
    kind: ProfileKind
    broker: str | None = None
    accepts_bridge_sources: list[str] = []
    expected_account_last4: str | None = Field(default=None, pattern=r"^[A-Za-z0-9]{4}$")

    @model_validator(mode="after")
    def _consistent(self) -> AccountProfile:
        if self.kind == ProfileKind.STATIC:
            if self.environment != AccountEnvironment.DEVELOPMENT:
                raise ValueError("static profiles must be environment=development")
            if self.accepts_bridge_sources:
                raise ValueError("static (development) profiles cannot accept bridge imports")
        if self.kind == ProfileKind.BROKER_SNAPSHOT and self.environment == AccountEnvironment.DEVELOPMENT:
            raise ValueError("broker_snapshot profiles must be live or paper")
        return self


class ProfileFile(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    profile: AccountProfile
    account: dict[str, Any] | None = None


class ProfileError(ValueError):
    pass


def load_profile_file(path: Path) -> ProfileFile:
    raw: Any = yaml.safe_load(path.read_text())
    try:
        pf = ProfileFile.model_validate(raw)
    except ValueError as e:
        raise ProfileError(f"{path.name}: {e}") from e
    if pf.profile.kind == ProfileKind.STATIC and pf.account is None:
        raise ProfileError(f"{path.name}: static profile needs an 'account' section")
    if pf.profile.kind == ProfileKind.BROKER_SNAPSHOT and pf.account is not None:
        raise ProfileError(f"{path.name}: broker profiles get account data only from imports")
    return pf


def load_profiles(directory: Path) -> dict[str, ProfileFile]:
    out: dict[str, ProfileFile] = {}
    for path in sorted(directory.glob("*.yaml")):
        pf = load_profile_file(path)
        if pf.profile.profile_id in out:
            raise ProfileError(f"duplicate profile_id {pf.profile.profile_id}")
        out[pf.profile.profile_id] = pf
    return out
