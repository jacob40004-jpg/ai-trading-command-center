"""Autonomy roadmap guarantees: stage is read-only, no executor exists, approvals are sound."""

from __future__ import annotations

import ast
import uuid
from datetime import date, datetime, timedelta
from decimal import Decimal as D
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from tcc.autonomy.approval import ApprovalError, issue_approval, verify_approval
from tcc.autonomy.execution_port import EXECUTOR_HARD_CHECKS, client_order_id
from tcc.autonomy.stages import CURRENT_STAGE, AutonomyStage, Capability, capabilities, is_enabled
from tcc.domain.calendar import EventType
from tcc.domain.options import OptionRight
from tcc.domain.provenance import DataQuality
from tcc.domain.strategies import LegSide, OptionLeg, StrategyStructure, StrategyType
from tcc.risk.engine import evaluate
from tcc.risk.models import (
    AccountEnvironment,
    AccountState,
    CalendarCoverage,
    MarketContext,
    ProposalOrigin,
    TradeProposal,
    Verdict,
)
from tcc.risk.policy import load_policy

NY = ZoneInfo("America/New_York")
NOW = datetime(2026, 9, 23, 10, 30, tzinfo=NY)
ROOT = Path(__file__).resolve().parents[3]
SRC = ROOT / "backend" / "src" / "tcc"
KEY = b"k" * 32


def test_current_stage_is_b_proposals_only():
    """Stage B (ADR 0010, approved 2026-09-30): proposals yes; shadow, preview, execution no."""
    assert CURRENT_STAGE == AutonomyStage.PROPOSALS
    assert capabilities(CURRENT_STAGE) == {
        Capability.ANALYZE,
        Capability.EVALUATE_PROPOSALS,
        Capability.AGENT_PROPOSALS,
    }
    for cap in (
        Capability.SHADOW_TRADES,
        Capability.BROKER_PREVIEW,
        Capability.SUBMIT_WITH_HUMAN_CONFIRMATION,
        Capability.SUBMIT_AUTONOMOUSLY,
    ):
        assert not is_enabled(cap)
    assert is_enabled(Capability.AGENT_PROPOSALS)


def test_stage_is_not_configurable():
    """No setting, env var or route can change the stage: only this module defines it."""
    offenders = []
    for path in SRC.rglob("*.py"):
        text = path.read_text()
        if "CURRENT_STAGE" in text and "=" in text and path.name != "stages.py":
            for line in text.splitlines():
                s = line.strip()
                if s.startswith("CURRENT_STAGE") and "=" in s and "==" not in s:
                    offenders.append(f"{path}: {s}")
    assert offenders == []
    import re

    config = (SRC / "config.py").read_text()
    assert not re.findall(r"^\s*\w*stage\w*\s*:", config, flags=re.MULTILINE | re.IGNORECASE)


def test_capabilities_are_cumulative():
    assert capabilities(AutonomyStage.GATED) >= capabilities(AutonomyStage.SHADOW)
    assert Capability.SUBMIT_AUTONOMOUSLY in capabilities(AutonomyStage.AUTONOMOUS)
    assert Capability.SUBMIT_AUTONOMOUSLY not in capabilities(AutonomyStage.GATED)


def test_no_execution_port_implementation_exists():
    """No class anywhere in src implements the executor contract (preview + submit)."""
    offenders = []
    for p in SRC.rglob("*.py"):
        for node in ast.walk(ast.parse(p.read_text())):
            if isinstance(node, ast.ClassDef):
                methods = {n.name for n in node.body if isinstance(n, ast.FunctionDef | ast.AsyncFunctionDef)}
                is_protocol = any(getattr(b, "id", "") == "Protocol" for b in node.bases)
                if {"submit", "preview"} <= methods and not is_protocol:
                    offenders.append(f"{p.name}:{node.name}")
    assert offenders == []


def test_executor_hard_checks_cover_user_limits():
    required = {
        "kill_switch",
        "max_risk_per_trade",
        "max_daily_loss",
        "max_open_positions",
        "strategy_allowed",
        "position_size_within_approval",
        "event_blackout",
        "revenge_trading",
        "no_averaging_down",
        "approval_signature_and_expiry",
        "idempotency_ledger",
    }
    assert required <= set(EXECUTOR_HARD_CHECKS)


def test_client_order_id_is_idempotent():
    d = uuid.uuid4()
    assert client_order_id(d, 1) == client_order_id(d, 1)
    assert client_order_id(d, 1) != client_order_id(d, 2)


# ------------------------------------------------------------------ approvals


def _structure(qty: int = 1, credit: str = "0.10") -> StrategyStructure:
    exp = date(2026, 9, 23)
    return StrategyStructure(
        underlying="SPY",
        strategy_type=StrategyType.PUT_CREDIT_SPREAD,
        quantity=qty,
        limit_price=D(credit),
        legs=[
            OptionLeg(side=LegSide.SELL, right=OptionRight.PUT, strike=D("768"), expiration=exp),
            OptionLeg(side=LegSide.BUY, right=OptionRight.PUT, strike=D("767"), expiration=exp),
        ],
    )


def _decide(env: AccountEnvironment, structure: StrategyStructure | None = None):
    policy = load_policy(ROOT / "config/risk_policies/default.v2.yaml")
    proposal = TradeProposal(
        proposal_id=uuid.uuid4(),
        created_at=NOW,
        origin=ProposalOrigin.AGENT,
        structure=structure or _structure(),
    )
    account = AccountState(
        as_of=NOW,
        source="test",
        profile_id="p",
        environment=env,
        snapshot_as_of=NOW if env != AccountEnvironment.DEVELOPMENT else None,
        equity=D("10000"),
    )
    cov = [
        CalendarCoverage(event_type=t, source="t", covered_through=date(2026, 12, 31), refreshed_at=NOW)
        for t in EventType
    ]
    market = MarketContext(
        now=NOW, snapshot_as_of=NOW, snapshot_quality=DataQuality.REALTIME, calendar_coverage=cov
    )
    return proposal, evaluate(proposal, account, market, policy)


def test_approval_roundtrip_and_tamper_detection():
    proposal, decision = _decide(AccountEnvironment.LIVE)
    assert decision.verdict == Verdict.APPROVED
    appr = issue_approval(proposal, decision, KEY, NOW, timedelta(minutes=2))
    kw = {
        "structure": proposal.structure,
        "account_profile_id": "p",
        "account_environment": AccountEnvironment.LIVE,
    }
    assert (
        verify_approval(appr, KEY, now=NOW + timedelta(seconds=30), **kw).decision_id == decision.decision_id
    )
    with pytest.raises(ApprovalError, match="signature"):
        verify_approval(appr, b"x" * 32, now=NOW, **kw)
    forged = appr.model_copy(update={"claims": appr.claims.model_copy(update={"max_quantity": 50})})
    with pytest.raises(ApprovalError, match="signature"):
        verify_approval(forged, KEY, now=NOW, **kw)
    with pytest.raises(ApprovalError, match="expired"):
        verify_approval(appr, KEY, now=NOW + timedelta(minutes=3), **kw)
    with pytest.raises(ApprovalError, match="structure"):
        verify_approval(appr, KEY, now=NOW, **{**kw, "structure": _structure(credit="0.05")})
    with pytest.raises(ApprovalError, match="different account"):
        verify_approval(appr, KEY, now=NOW, **{**kw, "account_profile_id": "other"})


def test_rejected_and_oversized_and_dev_approvals_refused():
    proposal, decision = _decide(AccountEnvironment.LIVE, _structure(qty=5))  # $475 > $100 -> rejected
    assert decision.verdict == Verdict.REJECTED
    with pytest.raises(ApprovalError, match="rejected"):
        issue_approval(proposal, decision, KEY, NOW, timedelta(minutes=1))
    proposal, decision = _decide(AccountEnvironment.LIVE)
    with pytest.raises(ApprovalError, match="ttl"):
        issue_approval(proposal, decision, KEY, NOW, timedelta(hours=1))
    with pytest.raises(ApprovalError, match="short"):
        issue_approval(proposal, decision, b"short", NOW, timedelta(minutes=1))
    dev_prop, dev_dec = _decide(AccountEnvironment.DEVELOPMENT)
    appr = issue_approval(dev_prop, dev_dec, KEY, NOW, timedelta(minutes=1))
    with pytest.raises(ApprovalError, match="development"):
        verify_approval(
            appr,
            KEY,
            now=NOW,
            structure=dev_prop.structure,
            account_profile_id="p",
            account_environment=AccountEnvironment.DEVELOPMENT,
        )
