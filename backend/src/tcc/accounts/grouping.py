"""Group broker position legs into strategy positions (pure, deterministic).

Matching order within each (underlying, expiration, quantity) bucket:
1. verticals: each short option paired with the nearest protective long of the same right
   (put: lower strike, call: higher strike) -> credit vertical;
2. put credit + call credit verticals of the same quantity -> iron condor;
3. remaining long/short pairs of the same right -> debit vertical;
4. leftovers: long option (risk = premium paid) or short option (UNDEFINED risk);
   equities: long (risk = cost) / short (undefined).

Unrealized P/L is computed only when every leg has a mark; otherwise it is ``None``
(unknown), which downstream risk rules treat as fail-closed.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal

from tcc.domain.strategies import STRATEGY_BIAS, Bias, StrategyType

_ROOT_UNDERLYING = {"SPXW": "SPX", "SPX": "SPX", "XSP": "XSP"}


@dataclass(frozen=True)
class Leg:
    underlying: str
    instrument_type: str  # option | equity
    side: str  # long | short
    quantity: Decimal
    avg_price: Decimal  # per share
    mark: Decimal | None
    multiplier: int
    expiration: date | None = None
    strike: Decimal | None = None
    right: str | None = None  # call | put


@dataclass
class GroupedPosition:
    position_id: str
    underlying: str
    strategy_type: StrategyType | None
    label: str
    bias: Bias
    quantity: Decimal
    legs: list[Leg] = field(default_factory=list)
    max_loss: Decimal | None = None
    unrealized_pnl: Decimal | None = None
    defined_risk: bool = True


def normalize_underlying(underlying: str, root: str | None) -> str:
    return _ROOT_UNDERLYING.get(root or "", underlying)


def _unrealized(legs: list[Leg]) -> Decimal | None:
    total = Decimal(0)
    for leg in legs:
        if leg.mark is None:
            return None
        sign = 1 if leg.side == "long" else -1
        total += sign * (leg.mark - leg.avg_price) * leg.quantity * leg.multiplier
    return total.quantize(Decimal("0.01"))


def _pid(legs: list[Leg]) -> str:
    parts = sorted(
        f"{leg.side[0]}{leg.right[0] if leg.right else 'e'}{leg.strike}{leg.expiration or ''}" for leg in legs
    )
    return f"{legs[0].underlying}:" + "|".join(parts)


def _vertical(short: Leg, long_: Leg) -> GroupedPosition:
    assert short.strike is not None
    assert long_.strike is not None
    width = abs(short.strike - long_.strike)
    right = short.right
    is_credit = (right == "put" and short.strike > long_.strike) or (
        right == "call" and short.strike < long_.strike
    )
    q, mult = short.quantity, short.multiplier
    if is_credit:
        credit = short.avg_price - long_.avg_price
        st = StrategyType.PUT_CREDIT_SPREAD if right == "put" else StrategyType.CALL_CREDIT_SPREAD
        max_loss = max(Decimal(0), width - credit) * mult * q
    else:
        debit = long_.avg_price - short.avg_price
        st = StrategyType.PUT_DEBIT_SPREAD if right == "put" else StrategyType.CALL_DEBIT_SPREAD
        max_loss = max(Decimal(0), debit) * mult * q
    legs = [short, long_]
    return GroupedPosition(
        position_id=_pid(legs),
        underlying=short.underlying,
        strategy_type=st,
        label=st.value,
        bias=STRATEGY_BIAS[st],
        quantity=q,
        legs=legs,
        max_loss=max_loss.quantize(Decimal("0.01")),
        unrealized_pnl=_unrealized(legs),
    )


def group_positions(legs: list[Leg]) -> list[GroupedPosition]:
    out: list[GroupedPosition] = []
    options = [leg for leg in legs if leg.instrument_type == "option"]
    for leg in legs:
        if leg.instrument_type == "equity":
            is_long = leg.side == "long"
            out.append(
                GroupedPosition(
                    position_id=_pid([leg]),
                    underlying=leg.underlying,
                    strategy_type=None,
                    label="long_stock" if is_long else "short_stock",
                    bias=Bias.BULLISH if is_long else Bias.BEARISH,
                    quantity=leg.quantity,
                    legs=[leg],
                    max_loss=(leg.avg_price * leg.quantity).quantize(Decimal("0.01")) if is_long else None,
                    unrealized_pnl=_unrealized([leg]),
                    defined_risk=is_long,
                )
            )

    buckets: dict[tuple[str, date | None, Decimal], list[Leg]] = {}
    for leg in options:
        buckets.setdefault((leg.underlying, leg.expiration, leg.quantity), []).append(leg)

    for bucket in buckets.values():
        remaining = sorted(bucket, key=lambda leg: (leg.right or "", leg.strike or 0))
        verticals: list[GroupedPosition] = []
        # 1) credit verticals: short + nearest protective long
        for short in [leg for leg in remaining if leg.side == "short"]:
            if short not in remaining:
                continue
            assert short.strike is not None
            if short.right == "put":
                cands = [
                    x
                    for x in remaining
                    if x.side == "long" and x.right == "put" and (x.strike or 0) < short.strike
                ]
                cands.sort(key=lambda x: short.strike - (x.strike or 0))  # type: ignore[operator]
            else:
                cands = [
                    x
                    for x in remaining
                    if x.side == "long" and x.right == "call" and (x.strike or 0) > short.strike
                ]
                cands.sort(key=lambda x: (x.strike or 0) - short.strike)  # type: ignore[operator]
            if cands:
                remaining.remove(short)
                remaining.remove(cands[0])
                verticals.append(_vertical(short, cands[0]))
        # 2) iron condors from put credit + call credit
        pcs = [v for v in verticals if v.strategy_type == StrategyType.PUT_CREDIT_SPREAD]
        ccs = [v for v in verticals if v.strategy_type == StrategyType.CALL_CREDIT_SPREAD]
        while pcs and ccs:
            p, c = pcs.pop(0), ccs.pop(0)
            verticals.remove(p)
            verticals.remove(c)
            ic_legs = p.legs + c.legs
            # Only one side can finish in the money: risk = wider wing - total credit.
            credits = sum(
                (
                    (x.legs[0].avg_price - x.legs[1].avg_price) * x.legs[0].multiplier * x.quantity
                    for x in (p, c)
                ),
                Decimal(0),
            )
            widest = max(
                abs((x.legs[0].strike or Decimal(0)) - (x.legs[1].strike or Decimal(0)))
                * x.legs[0].multiplier
                * x.quantity
                for x in (p, c)
            )
            max_loss = max(Decimal(0), widest - credits)
            out.append(
                GroupedPosition(
                    position_id=_pid(ic_legs),
                    underlying=p.underlying,
                    strategy_type=StrategyType.IRON_CONDOR,
                    label="iron_condor",
                    bias=Bias.NEUTRAL,
                    quantity=p.quantity,
                    legs=ic_legs,
                    max_loss=max_loss.quantize(Decimal("0.01")),
                    unrealized_pnl=_unrealized(ic_legs),
                )
            )
        out.extend(verticals)
        # 3) debit verticals among leftovers: long + further short of same right
        for long_ in [leg for leg in remaining if leg.side == "long"]:
            if long_ not in remaining:
                continue
            same = [x for x in remaining if x.side == "short" and x.right == long_.right]
            if same:
                same.sort(key=lambda x: abs((x.strike or Decimal(0)) - (long_.strike or Decimal(0))))
                remaining.remove(long_)
                remaining.remove(same[0])
                out.append(_vertical(same[0], long_))
        # 4) singles
        for leg in remaining:
            if leg.side == "long":
                bias = Bias.BULLISH if leg.right == "call" else Bias.BEARISH
                out.append(
                    GroupedPosition(
                        position_id=_pid([leg]),
                        underlying=leg.underlying,
                        strategy_type=None,
                        label=f"long_{leg.right}",
                        bias=bias,
                        quantity=leg.quantity,
                        legs=[leg],
                        max_loss=(leg.avg_price * leg.multiplier * leg.quantity).quantize(Decimal("0.01")),
                        unrealized_pnl=_unrealized([leg]),
                    )
                )
            else:
                bias = Bias.BEARISH if leg.right == "call" else Bias.BULLISH
                out.append(
                    GroupedPosition(
                        position_id=_pid([leg]),
                        underlying=leg.underlying,
                        strategy_type=None,
                        label=f"short_{leg.right}",
                        bias=bias,
                        quantity=leg.quantity,
                        legs=[leg],
                        max_loss=None,
                        unrealized_pnl=_unrealized([leg]),
                        defined_risk=False,
                    )
                )
    return sorted(out, key=lambda g: g.position_id)
