"""Pure journal logic: position grouping, order reconciliation, P/L, analytics, violation replay."""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal as D
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from tcc.accounts.grouping import Leg, group_positions
from tcc.bridge.schemas import OrderIn
from tcc.domain.calendar import EconomicEvent, EventType
from tcc.domain.options import OptionRight
from tcc.domain.strategies import Bias, LegSide, PriceEffect, StrategyType
from tcc.journal.analytics import analyze, stats
from tcc.journal.models import JournalLeg, JournalTrade, Outcome, TradeOrigin, TradeStatus, realized_pnl
from tcc.journal.sync import CloseAction, IgnoreAction, OpenAction, ReviewAction, reconcile_order
from tcc.journal.violations import ViolationKind, detect
from tcc.risk.models import AccountEnvironment, Verdict
from tcc.risk.policy import load_policy

NY = ZoneInfo("America/New_York")
ROOT = Path(__file__).resolve().parents[3]
EXP = date(2026, 9, 23)
T0 = datetime(2026, 9, 23, 10, 0, tzinfo=NY)
POLICY = load_policy(ROOT / "config/risk_policies/default.v2.yaml")


def oleg(side, right, strike, avg, mark="0.5", qty="1", und="SPY"):
    return Leg(
        underlying=und,
        instrument_type="option",
        side=side,
        quantity=D(qty),
        avg_price=D(avg),
        mark=D(mark) if mark is not None else None,
        multiplier=100,
        expiration=EXP,
        strike=D(strike),
        right=right,
    )


# ------------------------------------------------------------------ grouping
def test_group_credit_spread_and_iron_condor():
    pcs = [oleg("short", "put", "768", "0.60", "0.40"), oleg("long", "put", "767", "0.40", "0.30")]
    g = group_positions(pcs)
    assert len(g) == 1 and g[0].strategy_type == StrategyType.PUT_CREDIT_SPREAD
    assert g[0].max_loss == D("80.00")  # (1 - 0.20) * 100
    assert g[0].unrealized_pnl == D("10.00")  # short: (0.60-0.40)*100 ; long: (0.30-0.40)*100
    ic = [*pcs, oleg("short", "call", "780", "0.50"), oleg("long", "call", "782", "0.20")]
    g2 = group_positions(ic)
    assert len(g2) == 1 and g2[0].strategy_type == StrategyType.IRON_CONDOR
    # wider wing 2 * 100 - total credit (0.20 + 0.30) * 100 = 150
    assert g2[0].max_loss == D("150.00") and g2[0].bias == Bias.NEUTRAL


def test_group_naked_short_is_undefined_risk_and_unknown_marks():
    g = group_positions([oleg("short", "put", "768", "0.60", mark=None)])
    assert g[0].defined_risk is False and g[0].max_loss is None
    assert g[0].unrealized_pnl is None


def test_group_debit_spread():
    g = group_positions([oleg("long", "call", "770", "2.00"), oleg("short", "call", "775", "0.50")])
    assert g[0].strategy_type == StrategyType.CALL_DEBIT_SPREAD and g[0].max_loss == D("150.00")


# ------------------------------------------------------------------ reconciliation
def order(
    effect="open",
    state="filled",
    price="0.30",
    direction="credit",
    qty="1",
    ref="o1",
    sides=("sell", "buy"),
    strikes=("768", "767"),
):
    return OrderIn.model_validate(
        {
            "broker_order_ref": ref,
            "created_at": T0.isoformat(),
            "updated_at": T0.isoformat(),
            "state": state,
            "order_type": "limit",
            "direction": direction,
            "quantity": qty,
            "processed_quantity": qty if state == "filled" else "0",
            "average_net_fill_price": price if state == "filled" else None,
            "legs": [
                {
                    "side": s,
                    "position_effect": effect,
                    "option_root": "SPY",
                    "underlying": "SPY",
                    "expiration": EXP.isoformat(),
                    "strike": k,
                    "right": "put",
                    "ratio_quantity": 1,
                }
                for s, k in zip(sides, strikes, strict=True)
            ],
        }
    )


def trade(**kw) -> JournalTrade:
    base = {
        "trade_id": uuid.uuid4(),
        "profile_id": "robinhood_live",
        "environment": AccountEnvironment.LIVE,
        "origin": TradeOrigin.BROKER_SYNC,
        "status": TradeStatus.OPEN,
        "underlying": "SPY",
        "strategy_type": StrategyType.PUT_CREDIT_SPREAD,
        "bias": Bias.BULLISH,
        "quantity": 1,
        "price_effect": PriceEffect.CREDIT,
        "entry_price": D("0.30"),
        "opened_at": T0,
        "max_loss": D("70"),
        "max_profit": D("30"),
        "legs": [
            JournalLeg(side=LegSide.SELL, right=OptionRight.PUT, strike=D("768"), expiration=EXP),
            JournalLeg(side=LegSide.BUY, right=OptionRight.PUT, strike=D("767"), expiration=EXP),
        ],
    }
    base.update(kw)
    return JournalTrade(**base)


def test_open_order_classified():
    a = reconcile_order(order(), [])
    assert isinstance(a, OpenAction) and a.strategy_type == StrategyType.PUT_CREDIT_SPREAD
    assert a.metrics is not None and a.metrics.total_max_loss == D("70.00")


def test_close_order_matches_open_trade():
    t = trade()
    a = reconcile_order(order(effect="close", direction="debit", price="0.10", sides=("buy", "sell")), [t])
    assert isinstance(a, CloseAction) and a.trade.trade_id == t.trade_id and a.exit_price == D("0.10")
    assert realized_pnl(PriceEffect.CREDIT, t.entry_price, a.exit_price, 1) == D("20.00")


def test_unmatched_partial_roll_and_unfilled():
    assert isinstance(
        reconcile_order(order(effect="close", direction="debit", sides=("buy", "sell")), []), ReviewAction
    )
    two = trade(quantity=2)
    assert (
        "partial"
        in reconcile_order(order(effect="close", direction="debit", sides=("buy", "sell")), [two]).reason
    )  # type: ignore[union-attr]
    roll = OrderIn.model_validate(
        {
            **order().model_dump(mode="json"),
            "legs": [
                {**order().legs[0].model_dump(mode="json"), "position_effect": "close"},
                order().legs[1].model_dump(mode="json"),
            ],
        }
    )
    assert isinstance(reconcile_order(roll, []), ReviewAction)
    assert isinstance(reconcile_order(order(state="cancelled"), []), IgnoreAction)


def test_unsupported_structure_flagged_for_review():
    naked = OrderIn.model_validate(
        {
            **order().model_dump(mode="json"),
            "direction": "credit",
            "legs": [order().legs[0].model_dump(mode="json")],
        }
    )
    a = reconcile_order(naked, [])
    assert isinstance(a, OpenAction) and a.strategy_type is None and a.review_reason


@settings(max_examples=200, deadline=None)
@given(entry=st.integers(1, 500), exit_=st.integers(0, 600), qty=st.integers(1, 10))
def test_realized_pnl_symmetry(entry, exit_, qty):
    e, x = D(entry) / 100, D(exit_) / 100
    credit = realized_pnl(PriceEffect.CREDIT, e, x, qty)
    debit = realized_pnl(PriceEffect.DEBIT, e, x, qty)
    assert credit == -debit
    assert credit == ((e - x) * 100 * qty).quantize(D("0.01"))


# ------------------------------------------------------------------ analytics
def closed(pnl: str, when: datetime, **kw) -> JournalTrade:
    p = D(pnl)
    return trade(
        status=TradeStatus.CLOSED,
        realized_pnl=p,
        closed_at=when,
        exit_price=D("0.1"),
        outcome=Outcome.WIN if p > 0 else Outcome.LOSS if p < 0 else Outcome.SCRATCH,
        **kw,
    )


def test_stats_and_drawdown():
    ts = [
        closed("30", T0),
        closed("-70", T0 + timedelta(hours=1)),
        closed("20", T0 + timedelta(hours=2)),
        closed("-10", T0 + timedelta(hours=3)),
    ]
    s = stats(ts)
    assert s.trades == 4 and s.wins == 2 and s.losses == 2
    assert s.net_pnl == D("-30.00") and s.expectancy == D("-7.50")
    assert s.profit_factor == D("0.63")  # 50 / 80
    assert s.max_drawdown == D("70.00")  # peak +30 -> trough -40
    assert s.win_rate == D("0.50")


def test_analytics_never_mixes_profiles():
    a = trade(profile_id="robinhood_live")
    b = trade(profile_id="dev", environment=AccountEnvironment.DEVELOPMENT)
    with pytest.raises(ValueError, match="mixes profiles"):
        analyze("robinhood_live", "live", [a, b], set())
    r = analyze("robinhood_live", "live", [a, closed("25", T0)], set())
    assert r.open_trades == 1 and r.open_max_loss == D("70.00") and r.overall.trades == 1


# ------------------------------------------------------------------ violations
def test_violation_replay():
    t = trade(opened_at=T0)
    # clean trade, no linked decision -> process finding only
    f = detect(t, [t], [], POLICY, D("10000"), None)
    assert [x.rule_id for x in f] == ["no_risk_evaluation"]
    # oversized: 5 lots (350 > 100), linked to an (approved) decision
    big = trade(quantity=5, max_loss=D("350"), risk_decision_id=uuid.uuid4())
    rules = {x.rule_id: x.kind for x in detect(big, [], [], POLICY, D("10000"), Verdict.APPROVED)}
    assert rules == {"max_risk_per_trade": ViolationKind.VIOLATION, "max_daily_loss": ViolationKind.VIOLATION}
    # traded despite rejection
    f2 = detect(trade(risk_decision_id=uuid.uuid4()), [], [], POLICY, D("10000"), Verdict.REJECTED)
    assert "traded_despite_rejection" in {x.rule_id for x in f2}


def test_violation_replay_revenge_blackout_and_unknowns():
    loss = closed("-50", T0 - timedelta(minutes=10), opened_at=T0 - timedelta(hours=1))
    t = trade(opened_at=T0)
    kinds = {x.rule_id: x.kind for x in detect(t, [loss], [], POLICY, D("10000"), Verdict.APPROVED)}
    assert kinds.get("revenge_trading") == ViolationKind.VIOLATION
    cpi = EconomicEvent(
        event_type=EventType.CPI, name="CPI", scheduled_at=T0 + timedelta(minutes=10), source="bigdata"
    )
    kinds = {x.rule_id: x.kind for x in detect(t, [], [cpi], POLICY, D("10000"), Verdict.APPROVED)}
    assert kinds.get("event_blackout") == ViolationKind.VIOLATION
    # same-direction open position with unknown P/L: unverifiable, not a violation
    other = trade(opened_at=T0 - timedelta(hours=1))
    kinds = {x.rule_id: x.kind for x in detect(t, [other], [], POLICY, D("10000"), Verdict.APPROVED)}
    assert kinds.get("no_averaging_down") == ViolationKind.UNVERIFIABLE
    # unknown equity: % limits unverifiable
    big = trade(quantity=5, max_loss=D("350"))
    kinds = {x.rule_id: x.kind for x in detect(big, [], [], POLICY, None, Verdict.APPROVED)}
    assert kinds.get("max_risk_per_trade") == ViolationKind.UNVERIFIABLE


def test_unsupported_trade_is_structure_violation():
    t = trade(strategy_type=None, price_effect=None, bias=None)
    assert "structure_valid" in {x.rule_id for x in detect(t, [], [], POLICY, D("10000"), None)}


def test_timestamps_are_aware():
    assert T0.utcoffset() is not None and datetime.now(UTC).tzinfo is not None
