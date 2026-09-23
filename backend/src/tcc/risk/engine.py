"""The deterministic risk engine.

``evaluate`` is a pure function: same inputs -> byte-identical decision (including the
decision id, derived from a hash of the inputs). It performs no I/O and reads no clock.
There is no override parameter. An AI agent can only *submit* a proposal; the verdict
comes exclusively from here.
"""

from __future__ import annotations

import hashlib
import json
import uuid

from tcc.domain.strategies import StructureError, analyze_structure
from tcc.risk.models import (
    AccountState,
    MarketContext,
    RiskDecision,
    RuleOutcome,
    SizingGuidance,
    TradeProposal,
    Verdict,
)
from tcc.risk.policy import RiskPolicy
from tcc.risk.rules import RULES, RuleContext, sizing_guidance

ENGINE_VERSION = "1.1.0"
_DECISION_NS = uuid.UUID("0b6f3c1e-6a0e-4d1f-9a55-7c1b9b1f0e01")


def _input_fingerprint(
    proposal: TradeProposal, account: AccountState, market: MarketContext, policy: RiskPolicy
) -> str:
    payload = {
        "proposal": proposal.model_dump(mode="json"),
        "account": account.model_dump(mode="json"),
        "market": market.model_dump(mode="json"),
        "policy": policy.fingerprint,
        "engine": ENGINE_VERSION,
    }
    blob = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode()).hexdigest()


def evaluate(
    proposal: TradeProposal,
    account: AccountState,
    market: MarketContext,
    policy: RiskPolicy,
) -> RiskDecision:
    try:
        metrics = analyze_structure(proposal.structure)
        problems: tuple[str, ...] = ()
    except StructureError as e:
        metrics, problems = None, tuple(e.problems)

    ctx = RuleContext(proposal, account, market, policy, metrics, problems)
    results = [rule(ctx) for rule in RULES]

    # Fail closed: any FAIL rejects; SKIPPED is only acceptable for rules disabled by policy,
    # and any SKIPPED caused by missing metrics coincides with structure_valid == FAIL.
    rejected = any(r.outcome == RuleOutcome.FAIL for r in results) or metrics is None
    verdict = Verdict.REJECTED if rejected else Verdict.APPROVED

    sizing = None
    s = sizing_guidance(ctx)
    if s is not None and metrics is not None:
        sizing = SizingGuidance(
            max_loss_per_unit=metrics.max_loss_per_unit,
            per_trade_risk_budget=s[0],
            remaining_daily_budget=s[1],
            max_units_allowed=s[2],
        )

    fp = _input_fingerprint(proposal, account, market, policy)
    return RiskDecision(
        decision_id=uuid.uuid5(_DECISION_NS, fp),
        proposal_id=proposal.proposal_id,
        verdict=verdict,
        results=results,
        metrics=metrics,
        sizing=sizing,
        account_source=account.source,
        account_profile_id=account.profile_id,
        account_environment=account.environment,
        policy_id=policy.policy_id,
        policy_version=policy.version,
        policy_fingerprint=policy.fingerprint,
        input_fingerprint=fp,
        engine_version=ENGINE_VERSION,
        evaluated_at=market.now,
    )
