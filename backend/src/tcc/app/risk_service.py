"""Application service that submits proposals to the deterministic risk engine.

The caller supplies only *what* is proposed (structure, rationale, optional chain
snapshot reference). Everything the engine judges against -- the clock, account state,
market snapshot, economic events, calendar coverage and the policy -- is assembled here,
server-side. This is the only path by which any proposal (human or AI agent) can obtain
an approval, and every decision is persisted to the append-only decision log.
"""

from __future__ import annotations

import uuid
from collections.abc import Callable
from datetime import date, datetime, timedelta

from pydantic import BaseModel, ConfigDict, Field

from tcc.db.repository import Repository
from tcc.domain.calendar import EventType
from tcc.domain.strategies import StrategyStructure
from tcc.providers.base import AccountProvider
from tcc.risk.engine import evaluate
from tcc.risk.models import MarketContext, ProposalOrigin, RiskDecision, TradeProposal
from tcc.risk.policy import RiskPolicy


class ProposalInput(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    structure: StrategyStructure
    rationale: str = Field(default="", max_length=10_000)
    origin_detail: str | None = Field(default=None, max_length=200)
    chain_snapshot_id: uuid.UUID | None = None
    """Snapshot the proposal was priced from. Defaults to the latest for the underlying."""


class EvaluationResult(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    proposal: TradeProposal
    decision: RiskDecision
    account_source: str
    chain_snapshot_id: uuid.UUID | None


class RiskService:
    def __init__(
        self,
        repo: Repository,
        account_provider: AccountProvider,
        policy: RiskPolicy,
        coverage: Callable[[], dict[EventType, date]],
    ) -> None:
        self._repo = repo
        self._accounts = account_provider
        self.policy = policy
        self._coverage = coverage  # reads the calendar ingestion job's latest coverage

    async def submit(self, inp: ProposalInput, origin: ProposalOrigin, now: datetime) -> EvaluationResult:
        s = inp.structure
        proposal = TradeProposal(
            proposal_id=uuid.uuid4(),
            created_at=now,
            origin=origin,
            origin_detail=inp.origin_detail,
            structure=s,
            rationale=inp.rationale,
        )
        chain = (
            await self._repo.get_chain(snapshot_id=inp.chain_snapshot_id)
            if inp.chain_snapshot_id
            else await self._repo.get_chain(underlying=s.underlying)
        )
        snap_id, snap_as_of, snap_quality = None, None, None
        if chain is not None and chain[1].underlying == s.underlying:
            snap_id, snapshot = chain
            snap_as_of = snapshot.provenance.as_of or snapshot.provenance.fetched_at
            snap_quality = snapshot.provenance.quality

        exp_dt = s.expiration_datetime()
        events = await self._repo.get_events(now - timedelta(days=1), exp_dt + timedelta(days=1))
        covered = [t for t, through in self._coverage().items() if through >= s.expiration]
        market = MarketContext(
            now=now,
            snapshot_as_of=snap_as_of,
            snapshot_quality=snap_quality,
            events=events,
            calendar_coverage=sorted(covered),
        )
        account = await self._accounts.get_account_state(now)
        decision = evaluate(proposal, account, market, self.policy)
        await self._repo.save_decision(
            proposal, decision, account_source=account.source, chain_snapshot_id=snap_id
        )
        await self._repo.audit(
            f"{origin.value}:{inp.origin_detail or '-'}",
            "risk_evaluation",
            {
                "proposal_id": str(proposal.proposal_id),
                "decision_id": str(decision.decision_id),
                "verdict": decision.verdict.value,
                "failed": [r.rule_id for r in decision.failed_rules],
            },
        )
        return EvaluationResult(
            proposal=proposal, decision=decision, account_source=account.source, chain_snapshot_id=snap_id
        )
