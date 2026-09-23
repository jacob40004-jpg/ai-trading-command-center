from __future__ import annotations

import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal as D
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from tcc.domain.calendar import EconomicEvent, EventType
from tcc.domain.options import OptionRight
from tcc.domain.provenance import DataQuality
from tcc.domain.strategies import Bias, LegSide, OptionLeg, StrategyStructure, StrategyType
from tcc.risk.engine import evaluate
from tcc.risk.models import (
    AccountEnvironment,
    AccountState,
    CalendarCoverage,
    ClosedTrade,
    MarketContext,
    OpenPosition,
    ProposalOrigin,
    RuleOutcome,
    TradeProposal,
    Verdict,
)
from tcc.risk.policy import RiskPolicy, load_policy

NY = ZoneInfo("America/New_York")
ROOT = Path(__file__).resolve().parents[3]
NOW = datetime(2026, 9, 23, 10, 30, tzinfo=NY)
EXP = date(2026, 9, 23)
ALL_TYPES = list(EventType)


def coverage(types=ALL_TYPES, through=date(2026, 12, 31), refreshed=None):
    return [
        CalendarCoverage(event_type=t, source="test", covered_through=through, refreshed_at=refreshed or NOW)
        for t in types
    ]


@pytest.fixture(scope="module")
def policy() -> RiskPolicy:
    return load_policy(ROOT / "config/risk_policies/default.v2.yaml")


def pcs(short: str = "6600", long_: str = "6595", credit: str = "4.20", qty: int = 1, und: str = "SPX"):
    return StrategyStructure(
        underlying=und,
        strategy_type=StrategyType.PUT_CREDIT_SPREAD,
        legs=[
            OptionLeg(side=LegSide.SELL, right=OptionRight.PUT, strike=D(short), expiration=EXP),
            OptionLeg(side=LegSide.BUY, right=OptionRight.PUT, strike=D(long_), expiration=EXP),
        ],
        quantity=qty,
        limit_price=D(credit),
    )


def proposal(structure: StrategyStructure | None = None) -> TradeProposal:
    return TradeProposal(
        proposal_id=uuid.UUID(int=1),
        created_at=NOW,
        origin=ProposalOrigin.AGENT,
        origin_detail="test",
        structure=structure or pcs(),
    )


def account(**kw) -> AccountState:
    base = {
        "as_of": NOW,
        "source": "dev_profile",
        "profile_id": "dev",
        "environment": AccountEnvironment.DEVELOPMENT,
        "snapshot_as_of": None,
        "equity": D("10000"),
    }
    base.update(kw)
    return AccountState(**base)


def market(**kw) -> MarketContext:
    base = {
        "now": NOW,
        "snapshot_as_of": NOW - timedelta(seconds=30),
        "snapshot_quality": DataQuality.REALTIME,
        "events": [],
        "calendar_coverage": coverage(),
    }
    base.update(kw)
    return MarketContext(**base)


def outcome(decision, rule_id: str) -> RuleOutcome:
    return next(r.outcome for r in decision.results if r.rule_id == rule_id)


def test_policy_loads_user_defaults(policy):
    assert policy.max_risk_per_trade_pct == D("1.0")
    assert policy.max_daily_loss_pct == D("2.0")
    assert policy.max_open_positions == 3
    assert policy.no_averaging_down
    assert policy.revenge_trading.enabled
    assert policy.event_blackouts


def test_clean_proposal_is_approved(policy):
    # 5-wide, 4.20 credit -> max loss 80 <= 100 (1% of 10k)
    d = evaluate(proposal(), account(), market(), policy)
    assert d.verdict == Verdict.APPROVED, d.failed_rules
    assert d.metrics is not None and d.metrics.total_max_loss == D("80.00")
    assert d.sizing is not None and d.sizing.max_units_allowed == 1


def test_max_risk_per_trade_boundary(policy):
    at_limit = evaluate(proposal(pcs(credit="4.00")), account(), market(), policy)  # max loss exactly 100
    assert outcome(at_limit, "max_risk_per_trade") == RuleOutcome.PASS
    over = evaluate(proposal(pcs(credit="3.99")), account(), market(), policy)  # 101
    assert over.verdict == Verdict.REJECTED
    assert outcome(over, "max_risk_per_trade") == RuleOutcome.FAIL


def test_quantity_scales_risk(policy):
    d = evaluate(proposal(pcs(qty=2)), account(), market(), policy)  # 160 > 100
    assert outcome(d, "max_risk_per_trade") == RuleOutcome.FAIL


def test_daily_loss_limit_reached(policy):
    d = evaluate(proposal(), account(realized_pnl_today=D("-200")), market(), policy)
    assert outcome(d, "max_daily_loss") == RuleOutcome.FAIL
    assert "limit reached" in next(r.message for r in d.results if r.rule_id == "max_daily_loss")


def test_daily_budget_includes_new_trade(policy):
    # down 150, limit 200 -> remaining 50; trade max loss 80 would breach
    d = evaluate(
        proposal(), account(realized_pnl_today=D("-100"), unrealized_pnl_today=D("-50")), market(), policy
    )
    assert outcome(d, "max_daily_loss") == RuleOutcome.FAIL
    assert d.sizing is not None and d.sizing.max_units_allowed == 0


def test_max_open_positions(policy):
    positions = [
        OpenPosition(
            position_id=f"p{i}", underlying="SPY", bias=Bias.BEARISH, max_loss=D("50"), unrealized_pnl=D("5")
        )
        for i in range(3)
    ]
    d = evaluate(proposal(), account(open_positions=positions), market(), policy)
    assert outcome(d, "max_open_positions") == RuleOutcome.FAIL


def test_no_averaging_down_across_spy_spx(policy):
    losing_spy_bull = OpenPosition(
        position_id="p1", underlying="SPY", bias=Bias.BULLISH, max_loss=D("80"), unrealized_pnl=D("-20")
    )
    d = evaluate(proposal(), account(open_positions=[losing_spy_bull]), market(), policy)
    assert outcome(d, "no_averaging_down") == RuleOutcome.FAIL
    # opposite-direction losing position is not averaging down
    losing_bear = losing_spy_bull.model_copy(update={"bias": Bias.BEARISH})
    d2 = evaluate(proposal(), account(open_positions=[losing_bear]), market(), policy)
    assert outcome(d2, "no_averaging_down") == RuleOutcome.PASS
    # winning same-direction position is allowed
    winning = losing_spy_bull.model_copy(update={"unrealized_pnl": D("10")})
    d3 = evaluate(proposal(), account(open_positions=[winning]), market(), policy)
    assert outcome(d3, "no_averaging_down") == RuleOutcome.PASS


def test_revenge_cooldown_after_loss(policy):
    loss = ClosedTrade(
        trade_id="t1", underlying="SPX", closed_at=NOW - timedelta(minutes=10), realized_pnl=D("-40")
    )
    d = evaluate(proposal(), account(closed_trades_today=[loss]), market(), policy)
    assert outcome(d, "revenge_trading") == RuleOutcome.FAIL
    old_loss = loss.model_copy(update={"closed_at": NOW - timedelta(minutes=31)})
    d2 = evaluate(proposal(), account(closed_trades_today=[old_loss]), market(), policy)
    assert outcome(d2, "revenge_trading") == RuleOutcome.PASS


def test_consecutive_losses_stop_day(policy):
    trades = [
        ClosedTrade(
            trade_id=f"t{i}", underlying="SPX", closed_at=NOW - timedelta(hours=3 - i), realized_pnl=D("-10")
        )
        for i in range(2)
    ]
    d = evaluate(proposal(), account(closed_trades_today=trades), market(), policy)
    assert outcome(d, "revenge_trading") == RuleOutcome.FAIL
    assert "consecutive" in next(r.message for r in d.results if r.rule_id == "revenge_trading")


def test_event_blackout_window_and_hold_through(policy):
    fomc = EconomicEvent(
        event_type=EventType.FOMC_DECISION,
        name="FOMC",
        scheduled_at=datetime(2026, 9, 23, 14, 0, tzinfo=NY),
        source="test",
    )
    # 10:30 ET, FOMC at 14:00 same day, 0DTE expires 16:00 -> held through event
    d = evaluate(proposal(), account(), market(events=[fomc]), policy)
    assert outcome(d, "event_blackout") == RuleOutcome.FAIL
    # inside the window itself
    d2 = evaluate(
        proposal(),
        account(),
        market(
            events=[fomc],
            now=datetime(2026, 9, 23, 13, 30, tzinfo=NY),
            snapshot_as_of=datetime(2026, 9, 23, 13, 29, tzinfo=NY),
        ),
        policy,
    )
    assert "inside blackout" in next(r.message for r in d2.results if r.rule_id == "event_blackout")
    # after the window: allowed
    d3 = evaluate(
        proposal(),
        account(),
        market(
            events=[fomc],
            now=datetime(2026, 9, 23, 15, 45, tzinfo=NY),
            snapshot_as_of=datetime(2026, 9, 23, 15, 44, tzinfo=NY),
        ),
        policy,
    )
    assert outcome(d3, "event_blackout") == RuleOutcome.PASS


def test_calendar_missing_coverage_fails_safe(policy):
    # FOMC covered, CPI/PPI/NFP/PCE unknown -> reject (unknown calendar is not "no events")
    d = evaluate(proposal(), account(), market(calendar_coverage=coverage([EventType.FOMC_DECISION])), policy)
    assert outcome(d, "calendar_coverage") == RuleOutcome.FAIL
    assert d.verdict == Verdict.REJECTED
    assert evaluate(proposal(), account(), market(calendar_coverage=[]), policy).verdict == Verdict.REJECTED
    # the legacy WARN behaviour is still expressible, but only as an explicit policy choice
    lenient = policy.model_copy(
        update={"calendar": policy.calendar.model_copy(update={"require_coverage": False})}
    )
    w = evaluate(proposal(), account(), market(calendar_coverage=[]), lenient)
    assert outcome(w, "calendar_coverage") == RuleOutcome.WARN


def test_calendar_stale_coverage_fails_safe(policy):
    old = NOW - timedelta(hours=policy.calendar.max_coverage_age_hours + 1)
    d = evaluate(proposal(), account(), market(calendar_coverage=coverage(refreshed=old)), policy)
    assert outcome(d, "calendar_coverage") == RuleOutcome.FAIL
    assert "older than" in next(r.message for r in d.results if r.rule_id == "calendar_coverage")


def test_calendar_coverage_must_reach_expiration(policy):
    short = coverage(through=EXP - timedelta(days=1))
    d = evaluate(proposal(), account(), market(calendar_coverage=short), policy)
    assert outcome(d, "calendar_coverage") == RuleOutcome.FAIL


def test_development_profile_is_labelled_never_live(policy):
    d = evaluate(proposal(), account(), market(), policy)
    assert d.account_environment == AccountEnvironment.DEVELOPMENT
    assert outcome(d, "account_data_fresh") == RuleOutcome.WARN
    assert "DEVELOPMENT" in next(r.message for r in d.results if r.rule_id == "account_data_fresh")
    strict = policy.model_copy(
        update={"account": policy.account.model_copy(update={"allow_development_profile": False})}
    )
    assert evaluate(proposal(), account(), market(), strict).verdict == Verdict.REJECTED


def test_live_account_snapshot_freshness(policy):
    live = {
        "source": "robinhood_bridge",
        "profile_id": "robinhood_live",
        "environment": AccountEnvironment.LIVE,
    }
    fresh = evaluate(
        proposal(), account(**live, snapshot_as_of=NOW - timedelta(seconds=60)), market(), policy
    )
    assert outcome(fresh, "account_data_fresh") == RuleOutcome.PASS
    assert fresh.verdict == Verdict.APPROVED
    stale_at = NOW - timedelta(seconds=policy.account.max_snapshot_age_seconds + 1)
    stale = evaluate(proposal(), account(**live, snapshot_as_of=stale_at), market(), policy)
    assert outcome(stale, "account_data_fresh") == RuleOutcome.FAIL
    unknown = evaluate(proposal(), account(**live, snapshot_as_of=None), market(), policy)
    assert outcome(unknown, "account_data_fresh") == RuleOutcome.FAIL


def test_unknown_pnl_fails_closed_for_averaging_down(policy):
    p = OpenPosition(
        position_id="p1", underlying="SPY", bias=Bias.BULLISH, max_loss=None, unrealized_pnl=None
    )
    d = evaluate(proposal(), account(open_positions=[p]), market(), policy)
    assert outcome(d, "no_averaging_down") == RuleOutcome.FAIL
    assert "Cannot verify" in next(r.message for r in d.results if r.rule_id == "no_averaging_down")


def test_old_policy_schema_refused():
    from tcc.risk.policy import PolicySchemaError

    with pytest.raises(PolicySchemaError, match="policy_schema"):
        load_policy(ROOT / "config/risk_policies/default.v1.yaml")


def test_policy_files_have_no_implicit_defaults():
    """Every RiskPolicy field (and nested section field) must be required, so a code change
    can never silently reinterpret a stored policy version."""
    from pydantic import BaseModel

    def check(model: type[BaseModel]) -> None:
        for name, f in model.model_fields.items():
            assert f.is_required(), f"{model.__name__}.{name} has a default"
            ann = f.annotation
            if isinstance(ann, type) and issubclass(ann, BaseModel):
                check(ann)

    check(RiskPolicy)


def test_user_risk_limits_unchanged(policy):
    assert policy.max_risk_per_trade_pct == D("1.0")
    assert policy.max_daily_loss_pct == D("2.0")
    assert policy.max_open_positions == 3


def test_spx_spread_rejected_when_max_loss_exceeds_profile(policy):
    """SPX stays supported but a standard 5-wide spread (max loss ~$485) cannot fit 1% of $10k."""
    d = evaluate(proposal(pcs(credit="0.15")), account(), market(), policy)
    assert outcome(d, "underlying_allowed") == RuleOutcome.PASS
    assert outcome(d, "max_risk_per_trade") == RuleOutcome.FAIL
    assert d.verdict == Verdict.REJECTED


def test_stale_and_delayed_data(policy):
    stale = evaluate(proposal(), account(), market(snapshot_as_of=NOW - timedelta(minutes=10)), policy)
    assert outcome(stale, "market_data_fresh") == RuleOutcome.FAIL
    delayed = evaluate(proposal(), account(), market(snapshot_quality=DataQuality.DELAYED), policy)
    assert outcome(delayed, "market_data_fresh") == RuleOutcome.WARN
    assert delayed.verdict == Verdict.APPROVED
    unknown = evaluate(proposal(), account(), market(snapshot_as_of=None, snapshot_quality=None), policy)
    assert outcome(unknown, "market_data_fresh") == RuleOutcome.FAIL


def test_kill_switch(policy):
    off = policy.model_copy(update={"proposals_enabled": False})
    assert evaluate(proposal(), account(), market(), off).verdict == Verdict.REJECTED


def test_disallowed_underlying_and_expired(policy):
    d = evaluate(proposal(pcs(und="QQQ")), account(), market(), policy)
    assert outcome(d, "underlying_allowed") == RuleOutcome.FAIL
    late = datetime(2026, 9, 23, 16, 1, tzinfo=NY)
    d2 = evaluate(proposal(), account(), market(now=late, snapshot_as_of=late), policy)
    assert outcome(d2, "expiration_valid") == RuleOutcome.FAIL


def test_invalid_structure_fails_closed(policy):
    bad = pcs(short="6595", long_="6600")  # inverted
    d = evaluate(proposal(bad), account(), market(), policy)
    assert d.verdict == Verdict.REJECTED
    assert d.metrics is None
    assert outcome(d, "structure_valid") == RuleOutcome.FAIL


def test_proposal_cannot_carry_approval_or_override():
    base = proposal().model_dump(mode="json")
    for field in ("approved", "verdict", "override", "risk_override", "max_loss"):
        with pytest.raises(ValueError, match="Extra inputs"):
            TradeProposal.model_validate({**base, field: True})


def test_engine_is_deterministic(policy):
    a = evaluate(proposal(), account(), market(), policy)
    b = evaluate(proposal(), account(), market(), policy)
    assert a.model_dump_json() == b.model_dump_json()
    c = evaluate(proposal(pcs(credit="4.10")), account(), market(), policy)
    assert c.decision_id != a.decision_id


def test_policy_fingerprint_changes_with_limits(policy):
    looser = policy.model_copy(update={"max_risk_per_trade_pct": D("5")})
    assert looser.fingerprint != policy.fingerprint


def test_now_must_be_timezone_aware():
    with pytest.raises(ValueError, match="timezone"):
        market(now=datetime(2026, 9, 23, 10, 30))


# ---------------------------------------------------------------- property-based tests


@settings(max_examples=300, deadline=None)
@given(
    width=st.integers(min_value=1, max_value=50),
    credit_cents=st.integers(min_value=1, max_value=4999),
    qty=st.integers(min_value=1, max_value=20),
    equity=st.integers(min_value=1000, max_value=1_000_000),
    realized=st.integers(min_value=-5000, max_value=5000),
)
def test_approved_implies_all_hard_limits_hold(policy, width, credit_cents, qty, equity, realized):
    credit = D(credit_cents) / 100
    if credit >= width:
        return
    s = pcs(short="6600", long_=str(6600 - width), credit=str(credit), qty=qty)
    acct = account(equity=D(equity), realized_pnl_today=D(realized))
    d = evaluate(proposal(s), acct, market(), policy)
    max_loss = (D(width) - credit) * 100 * qty
    per_trade = (D(equity) * policy.max_risk_per_trade_pct / 100).quantize(D("0.01"))
    daily_limit = (D(equity) * policy.max_daily_loss_pct / 100).quantize(D("0.01"))
    current_loss = max(D(0), -D(realized))
    if d.verdict == Verdict.APPROVED:
        assert max_loss <= per_trade
        assert current_loss + max_loss <= daily_limit
    else:
        assert d.failed_rules
    # sizing guidance is itself consistent with the limits
    assert d.sizing is not None
    n = d.sizing.max_units_allowed
    per_unit = (D(width) - credit) * 100
    assert per_unit * n <= per_trade
    assert current_loss + per_unit * n <= max(daily_limit, current_loss) or n == 0


@settings(max_examples=100, deadline=None)
@given(n_open=st.integers(min_value=0, max_value=6))
def test_open_position_cap_property(policy, n_open):
    positions = [
        OpenPosition(
            position_id=f"p{i}", underlying="SPY", bias=Bias.BEARISH, max_loss=D("1"), unrealized_pnl=D("1")
        )
        for i in range(n_open)
    ]
    d = evaluate(proposal(), account(open_positions=positions), market(), policy)
    assert (outcome(d, "max_open_positions") == RuleOutcome.PASS) == (n_open + 1 <= policy.max_open_positions)


def test_utc_and_eastern_now_equivalent(policy):
    a = evaluate(proposal(), account(), market(), policy)
    now_utc = NOW.astimezone(UTC)
    b = evaluate(
        proposal(), account(), market(now=now_utc, snapshot_as_of=now_utc - timedelta(seconds=30)), policy
    )
    assert a.verdict == b.verdict
