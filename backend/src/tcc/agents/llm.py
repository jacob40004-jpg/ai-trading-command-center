"""LLM port (protocol), usage accounting and cost estimation.

The orchestrator talks to an ``LlmClient``. The production adapter is
``tcc.agents.llm_anthropic``; tests use a scripted client. A request carries exactly one tool,
the agent's output schema, and forces its use; there is no way to pass other tools or
MCP servers through this interface.
"""

from __future__ import annotations

import math
from decimal import ROUND_HALF_UP, Decimal
from typing import Any, Protocol

from pydantic import BaseModel, ConfigDict, Field


class LlmError(RuntimeError):
    pass


class LlmRequest(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    model: str
    system: str
    user_content: str
    tool_name: str = Field(pattern=r"^[a-z_]{3,64}$")
    tool_description: str
    input_schema: dict[str, Any]
    max_tokens: int = Field(ge=64, le=16_000)
    temperature: float = Field(default=0.0, ge=0.0, le=1.0)


class Usage(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    input_tokens: int = 0
    output_tokens: int = 0
    cache_creation_input_tokens: int = 0
    cache_read_input_tokens: int = 0

    @property
    def total(self) -> int:
        return (
            self.input_tokens
            + self.output_tokens
            + self.cache_creation_input_tokens
            + self.cache_read_input_tokens
        )


class LlmResponse(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    model: str
    """Model id reported by the API for this response (may differ from the requested alias)."""
    tool_input: dict[str, Any] | None
    stop_reason: str | None
    usage: Usage
    latency_ms: int
    request_id: str | None = None


class LlmClient(Protocol):
    async def complete(self, req: LlmRequest) -> LlmResponse: ...


class ModelPrice(BaseModel):
    """USD per million tokens. ``None`` = not configured: cost is then reported unavailable."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    input: Decimal | None = None
    output: Decimal | None = None
    cache_write: Decimal | None = None
    cache_read: Decimal | None = None
    source_note: str = ""


def estimate_tokens(text: str) -> int:
    """Conservative pre-call estimate (~3 characters per token) for budget checks."""
    return math.ceil(len(text) / 3)


def estimate_cost(usage: Usage, price: ModelPrice | None) -> Decimal | None:
    if price is None or price.input is None or price.output is None:
        return None
    cw = price.cache_write if price.cache_write is not None else price.input
    cr = price.cache_read if price.cache_read is not None else price.input
    usd = (
        Decimal(usage.input_tokens) * price.input
        + Decimal(usage.output_tokens) * price.output
        + Decimal(usage.cache_creation_input_tokens) * cw
        + Decimal(usage.cache_read_input_tokens) * cr
    ) / Decimal(1_000_000)
    return usd.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
