"""Executor contract for stages D/E. INTERFACE ONLY -- deliberately unimplemented.

Design requirements for any future implementation (see ADR 0007):

* Runs as a separate process/service with its own broker credentials. The AI reasoning
  layer, agents, and the bridge never hold those credentials or import this service.
* Accepts only an ``OrderIntent`` plus a ``SignedApproval`` (and, in stage D, a
  ``HumanConfirmation``). It re-verifies the approval (signature, expiry, exact structure,
  quantity, account) and re-runs ``EXECUTOR_HARD_CHECKS`` against *fresh* account state
  before every submission. It cannot be configured to skip any of them.
* Idempotent: ``client_order_id`` is derived from the decision and attempt; the executor's
  append-only ledger refuses a second submission with the same id or approval nonce.
* Honors the global kill switch before every call, logs every attempt immutably.
"""

from __future__ import annotations

import uuid
from typing import Literal, Protocol
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field

from tcc.autonomy.approval import SignedApproval
from tcc.domain.strategies import StrategyStructure

_ORDER_NS = uuid.UUID("5d1c1a64-2f0e-4c3b-9d2a-6f0b7e4a9c11")

EXECUTOR_HARD_CHECKS: tuple[str, ...] = (
    "kill_switch",
    "approval_signature_and_expiry",
    "structure_matches_approval",
    "strategy_allowed",
    "max_risk_per_trade",
    "max_daily_loss",
    "max_open_positions",
    "position_size_within_approval",
    "no_averaging_down",
    "revenge_trading",
    "event_blackout",
    "calendar_coverage",
    "account_data_fresh",
    "idempotency_ledger",
)
"""Checks the executor must re-verify independently at submission time."""


def client_order_id(decision_id: UUID, attempt: int) -> UUID:
    """Deterministic idempotency key: same decision + attempt -> same broker order id."""
    return uuid.uuid5(_ORDER_NS, f"{decision_id}:{attempt}")


class OrderIntent(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    client_order_id: UUID
    decision_id: UUID
    structure: StrategyStructure
    time_in_force: Literal["gfd"] = "gfd"
    order_type: Literal["limit"] = "limit"


class HumanConfirmation(BaseModel):
    """Stage D: explicit confirmation of one previewed intent by the account owner."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    client_order_id: UUID
    preview_id: str
    confirmed_at: AwareDatetime
    confirmed_by: str = Field(min_length=1)


class PreviewResult(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    preview_id: str
    client_order_id: UUID
    estimated_net_price: str
    alerts: list[str]


class SubmitReceipt(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    client_order_id: UUID
    broker_order_ref: str
    accepted: bool
    message: str


class ExecutionPort(Protocol):
    """Implemented only by a future, isolated execution service. Never by TCC core."""

    def preview(self, intent: OrderIntent, approval: SignedApproval) -> PreviewResult: ...

    def submit(
        self, intent: OrderIntent, approval: SignedApproval, confirmation: HumanConfirmation | None
    ) -> SubmitReceipt: ...
