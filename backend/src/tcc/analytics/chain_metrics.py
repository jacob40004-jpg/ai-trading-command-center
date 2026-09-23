"""Deterministic option-chain analytics: ATM IV, expected move, term structure, skew.

Every output names its method, because "expected move" means different things:

* ``straddle``: ATM straddle mid price. Market-implied, model-free. Commonly cited
  as the expected move; it approximates ~0.8 standard deviations under lognormal dynamics.
* ``iv_1sd``: S * ATM_IV * sqrt(T). The 1-standard-deviation move implied by ATM IV.
"""

from __future__ import annotations

import math
from datetime import date, datetime, time
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict

from tcc.domain.options import OptionChainSnapshot, OptionQuote, OptionRight

NY = ZoneInfo("America/New_York")
MINUTES_PER_YEAR = 365.0 * 24 * 60


def years_to_expiry(expiration: date, now: datetime, close: time = time(16, 0)) -> float:
    """Calendar-time years from ``now`` to expiration close (US/Eastern). Floors at 0."""
    exp_dt = datetime.combine(expiration, close, tzinfo=NY)
    return max(0.0, (exp_dt - now).total_seconds() / 60.0 / MINUTES_PER_YEAR)


class ExpiryMetrics(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    expiration: date
    days_to_expiry: float
    atm_strike: float
    atm_call_mid: float | None
    atm_put_mid: float | None
    atm_iv: float | None
    """Average of ATM call and put vendor IV (decimal)."""
    expected_move_straddle: float | None
    expected_move_iv_1sd: float | None
    skew_25d: float | None
    """IV(25-delta put) - IV(25-delta call), in vol points (decimal). Positive = put skew."""
    put_call_oi_ratio: float | None
    put_call_volume_ratio: float | None
    total_call_oi: float
    total_put_oi: float


def _nearest(quotes: list[OptionQuote], target: float) -> OptionQuote | None:
    return min(quotes, key=lambda q: abs(float(q.contract.strike) - target), default=None)


def _nearest_delta(quotes: list[OptionQuote], target: float) -> OptionQuote | None:
    with_delta = [q for q in quotes if q.delta is not None and q.iv]
    return min(with_delta, key=lambda q: abs(abs(q.delta or 0) - target), default=None)


def _ratio(a: float, b: float) -> float | None:
    return a / b if b > 0 else None


def expiry_metrics(chain: OptionChainSnapshot, expiration: date, now: datetime) -> ExpiryMetrics | None:
    quotes = chain.for_expiration(expiration)
    calls = [q for q in quotes if q.contract.right == OptionRight.CALL]
    puts = [q for q in quotes if q.contract.right == OptionRight.PUT]
    if not calls or not puts:
        return None
    s = chain.underlying_price
    strikes_both = {float(q.contract.strike) for q in calls} & {float(q.contract.strike) for q in puts}
    if not strikes_both:
        return None
    atm = min(strikes_both, key=lambda k: abs(k - s))
    c = next(q for q in calls if float(q.contract.strike) == atm)
    p = next(q for q in puts if float(q.contract.strike) == atm)
    ivs = [v for v in (c.iv, p.iv) if v]
    atm_iv = sum(ivs) / len(ivs) if ivs else None
    t = years_to_expiry(expiration, now)
    straddle = c.mid + p.mid if c.mid is not None and p.mid is not None else None
    em_iv = s * atm_iv * math.sqrt(t) if atm_iv and t > 0 else None

    p25 = _nearest_delta(puts, 0.25)
    c25 = _nearest_delta(calls, 0.25)
    skew = (p25.iv - c25.iv) if p25 and c25 and p25.iv and c25.iv else None

    call_oi = sum(q.open_interest or 0 for q in calls)
    put_oi = sum(q.open_interest or 0 for q in puts)
    call_vol = sum(q.volume or 0 for q in calls)
    put_vol = sum(q.volume or 0 for q in puts)
    return ExpiryMetrics(
        expiration=expiration,
        days_to_expiry=round(t * 365.0, 4),
        atm_strike=atm,
        atm_call_mid=c.mid,
        atm_put_mid=p.mid,
        atm_iv=atm_iv,
        expected_move_straddle=straddle,
        expected_move_iv_1sd=em_iv,
        skew_25d=skew,
        put_call_oi_ratio=_ratio(put_oi, call_oi),
        put_call_volume_ratio=_ratio(put_vol, call_vol),
        total_call_oi=call_oi,
        total_put_oi=put_oi,
    )


def term_structure(chain: OptionChainSnapshot, now: datetime, max_expiries: int = 12) -> list[ExpiryMetrics]:
    out: list[ExpiryMetrics] = []
    for exp in chain.expirations():
        if years_to_expiry(exp, now) <= 0:
            continue
        m = expiry_metrics(chain, exp, now)
        if m is not None:
            out.append(m)
        if len(out) >= max_expiries:
            break
    return out
