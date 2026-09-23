"""Agent configuration model (versioned YAML under config/agents/; loaded by the app layer)."""

from __future__ import annotations

from decimal import Decimal

from pydantic import BaseModel, ConfigDict, Field

from tcc.agents.llm import ModelPrice


class AgentSettings(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    model: str
    max_output_tokens: int = Field(ge=256, le=16_000)
    enabled: bool = True


class Budgets(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    max_input_tokens_per_call: int = Field(ge=1_000, le=400_000)
    max_tokens_per_run: int = Field(ge=1_000, le=2_000_000)
    max_tokens_per_day: int = Field(ge=1_000, le=50_000_000)
    max_usd_per_day: Decimal | None = Field(default=None, ge=0)
    """Enforced when prices are configured; the token caps always apply."""
    cache_ttl_seconds: int = Field(ge=0, le=86_400)


class AgentsConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    config_version: int = Field(ge=1)
    agents: dict[str, AgentSettings]
    budgets: Budgets
    prices: dict[str, ModelPrice] = {}
    max_proposals_per_run: int = Field(default=1, ge=0, le=1)
    """At most one proposal per run and no automatic retry after a rejection."""
