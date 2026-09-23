from datetime import date
from decimal import Decimal as D

import pytest

from tcc.domain.options import OptionRight, Settlement
from tcc.domain.strategies import (
    Bias,
    LegSide,
    OptionLeg,
    StrategyStructure,
    StrategyType,
    StructureError,
    analyze_structure,
)

EXP = date(2026, 9, 23)
P, C = OptionRight.PUT, OptionRight.CALL
B, S = LegSide.BUY, LegSide.SELL


def leg(side: LegSide, right: OptionRight, strike: str) -> OptionLeg:
    return OptionLeg(side=side, right=right, strike=D(strike), expiration=EXP)


def struct(st: StrategyType, legs: list[OptionLeg], price: str, qty: int = 1, und: str = "SPX"):
    return StrategyStructure(underlying=und, strategy_type=st, legs=legs, quantity=qty, limit_price=D(price))


def test_put_credit_spread_metrics():
    s = struct(StrategyType.PUT_CREDIT_SPREAD, [leg(S, P, "6600"), leg(B, P, "6595")], "1.20", qty=2)
    m = analyze_structure(s)
    assert m.bias == Bias.BULLISH
    assert m.width == D("5")
    assert m.max_loss_per_unit == D("380.00")
    assert m.max_profit_per_unit == D("120.00")
    assert m.total_max_loss == D("760.00")
    assert m.breakevens == [D("6598.80")]


def test_call_credit_spread_metrics():
    s = struct(StrategyType.CALL_CREDIT_SPREAD, [leg(S, C, "775"), leg(B, C, "776")], "0.25", und="spy")
    m = analyze_structure(s)
    assert s.underlying == "SPY"
    assert m.bias == Bias.BEARISH
    assert m.max_loss_per_unit == D("75.00")
    assert m.breakevens == [D("775.25")]


def test_iron_condor_uses_wider_wing():
    s = struct(
        StrategyType.IRON_CONDOR,
        [leg(B, P, "6540"), leg(S, P, "6550"), leg(S, C, "6700"), leg(B, C, "6705")],
        "2.00",
    )
    m = analyze_structure(s)
    assert m.bias == Bias.NEUTRAL
    assert m.width == D("10")
    assert m.max_loss_per_unit == D("800.00")
    assert m.max_profit_per_unit == D("200.00")
    assert m.breakevens == [D("6548.00"), D("6702.00")]


def test_debit_spreads():
    cds = analyze_structure(
        struct(StrategyType.CALL_DEBIT_SPREAD, [leg(B, C, "770"), leg(S, C, "775")], "2.10", und="SPY")
    )
    assert cds.bias == Bias.BULLISH and cds.max_loss_per_unit == D("210.00")
    assert cds.max_profit_per_unit == D("290.00") and cds.breakevens == [D("772.10")]
    pds = analyze_structure(
        struct(StrategyType.PUT_DEBIT_SPREAD, [leg(B, P, "775"), leg(S, P, "770")], "2.00", und="SPY")
    )
    assert pds.bias == Bias.BEARISH and pds.breakevens == [D("773.00")]


@pytest.mark.parametrize(
    ("st", "legs", "price", "fragment"),
    [
        # inverted put credit spread (actually a debit spread)
        (StrategyType.PUT_CREDIT_SPREAD, [leg(B, P, "6600"), leg(S, P, "6595")], "1", "sell the higher"),
        # credit >= width
        (StrategyType.PUT_CREDIT_SPREAD, [leg(S, P, "6600"), leg(B, P, "6595")], "5", "less than width"),
        # naked short put (missing protection)
        (StrategyType.PUT_CREDIT_SPREAD, [leg(S, P, "6600")], "1", "requires 2 legs"),
        # wrong rights
        (StrategyType.CALL_CREDIT_SPREAD, [leg(S, P, "6600"), leg(B, P, "6595")], "1", "2 call legs"),
        # iron condor with crossed shorts
        (
            StrategyType.IRON_CONDOR,
            [leg(B, P, "6690"), leg(S, P, "6700"), leg(S, C, "6650"), leg(B, C, "6660")],
            "1",
            "below short call",
        ),
        # two shorts, no long
        (StrategyType.CALL_CREDIT_SPREAD, [leg(S, C, "775"), leg(S, C, "776")], "0.5", "one bought"),
    ],
)
def test_invalid_structures_are_rejected(st, legs, price, fragment):
    with pytest.raises(StructureError) as e:
        analyze_structure(struct(st, legs, price))
    assert fragment in str(e.value)


def test_mixed_expirations_rejected():
    legs = [
        OptionLeg(side=S, right=P, strike=D("6600"), expiration=EXP),
        OptionLeg(side=B, right=P, strike=D("6595"), expiration=date(2026, 9, 24)),
    ]
    with pytest.raises(StructureError, match="share one expiration"):
        analyze_structure(struct(StrategyType.PUT_CREDIT_SPREAD, legs, "1"))


def test_extra_fields_forbidden():
    with pytest.raises(ValueError, match="Extra inputs"):
        StrategyStructure.model_validate(
            {
                "underlying": "SPX",
                "strategy_type": "put_credit_spread",
                "quantity": 1,
                "limit_price": "1",
                "legs": [],
                "approved": True,
            }
        )


def test_expiration_datetime_am_vs_pm():
    pm = struct(StrategyType.PUT_CREDIT_SPREAD, [leg(S, P, "6600"), leg(B, P, "6595")], "1")
    am = pm.model_copy(update={"settlement": Settlement.AM})
    assert pm.expiration_datetime().hour == 16
    assert am.expiration_datetime().hour == 9 and am.expiration_datetime().minute == 30
