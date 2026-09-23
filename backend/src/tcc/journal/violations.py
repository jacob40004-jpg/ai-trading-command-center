"""Rule-violation detection by replaying the deterministic risk engine at entry time.

"Would the engine have rejected this trade when it was opened, knowing what the journal
knows?" Rules that need information the journal cannot reconstruct (live data freshness,
calendar coverage at the time) are excluded; FAILs caused by missing information are
recorded as *unverifiable*, never as violations.
"""

from __future__ import annotations

import uuid
from datetime import timedelta
from decimal import Decimal
from enum import StrEnum
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict

from tcc.domain.calendar import EconomicEvent
from tcc.domain.provenance import DataQuality
from tcc.journal.models import JournalTrade, TradeStatus
from tcc.risk.engine import ENGINE_VERSION, evaluate
from tcc.risk.models import (
    AccountState,
    ClosedTrade,
    MarketContext,
    OpenPosition,
    ProposalOrigin,
    RuleOutcome,
    TradeProposal,
    Verdict,
)
from tcc.risk.policy import RiskPolicy
from tcc.risk.rules import UNKNOWN

NY = ZoneInfo("America/New_York")
DETECTOR = f"engine_replay:{ENGINE_VERSION}"
REPLAY_RULES = frozenset(
    {
        "underlying_allowed",
        "strategy_allowed",
        "structure_valid",
        "max_risk_per_trade",
        "max_daily_loss",
        "max_open_positions",
        "no_averaging_down",
        "revenge_trading",
        "event_blackout",
    }
)
EQUITY_RULES = frozenset({"max_risk_per_trade", "max_daily_loss"})


class ViolationKind(StrEnum):
    VIOLATION = "violation"
    PROCESS = "process"
    UNVERIFIABLE = "unverifiable"


class Finding(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    rule_id: str
    kind: ViolationKind
    message: str
    observed: str | None = None
    limit: str | None = None
    detector: str


def detect(
    trade: JournalTrade,
    history: list[JournalTrade],
    events: list[EconomicEvent],
    policy: RiskPolicy,
    equity_at_entry: Decimal | None,
    decision_verdict: Verdict | None,
) -> list[Finding]:
    """``history`` = other trades of the same profile (any status)."""
    out: list[Finding] = []
    if trade.risk_decision_id is None:
        out.append(
            Finding(
                rule_id="no_risk_evaluation",
                kind=ViolationKind.PROCESS,
                detector="process",
                message="Trade was not linked to a risk-engine evaluation.",
            )
        )
    elif decision_verdict == Verdict.REJECTED:
        out.append(
            Finding(
                rule_id="traded_despite_rejection",
                kind=ViolationKind.VIOLATION,
                detector="process",
                message="The linked risk-engine decision REJECTED this trade.",
            )
        )

    structure = trade.structure()
    if structure is None:
        out.append(
            Finding(
                rule_id="structure_valid",
                kind=ViolationKind.VIOLATION,
                detector=DETECTOR,
                message="Unsupported or undefined-risk structure (not an approved strategy).",
            )
        )
        return out

    t0 = trade.opened_at
    day = t0.astimezone(NY).date()
    others = [h for h in history if h.trade_id != trade.trade_id and h.profile_id == trade.profile_id]
    open_then = [
        OpenPosition(
            position_id=str(h.trade_id),
            underlying=h.underlying,
            strategy_type=h.strategy_type,
            bias=h.bias,
            max_loss=h.max_loss,
            unrealized_pnl=None,
            opened_at=h.opened_at,
        )
        for h in others
        if h.opened_at < t0 and (h.closed_at is None or h.closed_at > t0) and h.bias is not None
    ]
    closed_today = [
        ClosedTrade(
            trade_id=str(h.trade_id),
            underlying=h.underlying,
            closed_at=h.closed_at,
            realized_pnl=h.realized_pnl,
        )
        for h in others
        if h.status == TradeStatus.CLOSED
        and h.closed_at is not None
        and h.realized_pnl is not None
        and h.closed_at <= t0
        and h.closed_at.astimezone(NY).date() == day
    ]
    account = AccountState(
        as_of=t0,
        source="journal_replay",
        profile_id=trade.profile_id,
        environment=trade.environment,
        snapshot_as_of=t0,
        equity=equity_at_entry if equity_at_entry is not None else Decimal(1),
        realized_pnl_today=sum((c.realized_pnl for c in closed_today), Decimal(0)),
        open_positions=open_then,
        closed_trades_today=closed_today,
    )
    market = MarketContext(
        now=t0,
        snapshot_as_of=t0,
        snapshot_quality=DataQuality.REALTIME,
        events=[e for e in events if t0 - timedelta(days=1) <= e.scheduled_at <= t0 + timedelta(days=60)],
    )
    proposal = TradeProposal(
        proposal_id=uuid.uuid5(uuid.NAMESPACE_URL, f"replay:{trade.trade_id}"),
        created_at=t0,
        origin=ProposalOrigin.HUMAN,
        structure=structure,
    )
    decision = evaluate(proposal, account, market, policy)
    for r in decision.results:
        if r.rule_id not in REPLAY_RULES or r.outcome != RuleOutcome.FAIL:
            continue
        if r.observed == UNKNOWN or (equity_at_entry is None and r.rule_id in EQUITY_RULES):
            kind = ViolationKind.UNVERIFIABLE
            msg = r.message if r.observed == UNKNOWN else "Account equity at entry unknown; cannot verify."
        else:
            kind, msg = ViolationKind.VIOLATION, r.message
        out.append(
            Finding(
                rule_id=r.rule_id,
                kind=kind,
                message=msg,
                observed=r.observed,
                limit=r.limit,
                detector=DETECTOR,
            )
        )
    return out
