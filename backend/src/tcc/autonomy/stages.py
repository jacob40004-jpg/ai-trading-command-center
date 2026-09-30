"""Autonomy stages A-E and what each one permits."""

from __future__ import annotations

from enum import StrEnum
from typing import Final


class AutonomyStage(StrEnum):
    READ_ONLY = "A_read_only"
    """Market/account data -> analytics -> AI analysis -> risk engine -> journal."""
    PROPOSALS = "B_ai_proposals"
    """AI agents -> trade proposal -> deterministic risk engine -> human executes manually."""
    SHADOW = "C_shadow_trading"
    """AI proposals that pass the engine are recorded as hypothetical trades and tracked."""
    GATED = "D_gated_execution"
    """AI -> risk engine -> broker preview -> explicit human confirmation -> execution."""
    AUTONOMOUS = "E_autonomous_execution"
    """AI -> risk engine -> constrained, isolated executor -> broker -> monitoring."""


STAGE_DESCRIPTIONS: dict[AutonomyStage, str] = {
    AutonomyStage.READ_ONLY: "Market/account data -> analytics -> AI analysis -> risk engine -> journal",
    AutonomyStage.PROPOSALS: (
        "AI agents -> trade proposal -> deterministic risk engine -> human executes manually"
    ),
    AutonomyStage.SHADOW: "AI records hypothetical trades that passed the engine and tracks their outcomes",
    AutonomyStage.GATED: (
        "AI -> risk engine -> broker preview -> explicit human confirmation -> isolated executor"
    ),
    AutonomyStage.AUTONOMOUS: "AI -> risk engine -> constrained isolated executor -> broker -> monitoring",
}

CURRENT_STAGE: Final = AutonomyStage.PROPOSALS
"""Hard-coded on purpose: advancing a stage is a reviewed code change plus a new ADR,
never a configuration flag or an API call. Stage B (AI proposals, PROPOSAL_ONLY; a human
executes manually) was approved by the owner on 2026-09-30 (ADR 0010). Stages C-E are not."""


class Capability(StrEnum):
    ANALYZE = "analyze"
    EVALUATE_PROPOSALS = "evaluate_proposals"
    AGENT_PROPOSALS = "agent_proposals"
    SHADOW_TRADES = "shadow_trades"
    BROKER_PREVIEW = "broker_preview"
    SUBMIT_WITH_HUMAN_CONFIRMATION = "submit_with_human_confirmation"
    SUBMIT_AUTONOMOUSLY = "submit_autonomously"


_ORDER = list(AutonomyStage)
_UNLOCKS: dict[AutonomyStage, set[Capability]] = {
    AutonomyStage.READ_ONLY: {Capability.ANALYZE, Capability.EVALUATE_PROPOSALS},
    AutonomyStage.PROPOSALS: {Capability.AGENT_PROPOSALS},
    AutonomyStage.SHADOW: {Capability.SHADOW_TRADES},
    AutonomyStage.GATED: {Capability.BROKER_PREVIEW, Capability.SUBMIT_WITH_HUMAN_CONFIRMATION},
    AutonomyStage.AUTONOMOUS: {Capability.SUBMIT_AUTONOMOUSLY},
}


def capabilities(stage: AutonomyStage) -> frozenset[Capability]:
    """Capabilities are cumulative: each stage includes everything before it."""
    out: set[Capability] = set()
    for s in _ORDER[: _ORDER.index(stage) + 1]:
        out |= _UNLOCKS[s]
    return frozenset(out)


def is_enabled(capability: Capability) -> bool:
    return capability in capabilities(CURRENT_STAGE)
