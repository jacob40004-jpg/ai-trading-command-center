"""Black-Scholes-Merton pricing, Greeks and implied volatility.

Conventions
* ``t``      time to expiry in years (calendar time, ACT/365)
* ``r``      continuously-compounded risk-free rate
* ``q``      continuous dividend yield (SPY/SPX ~1.2-1.5%); for European index options
             priced off the forward, set q so that F = S*exp((r-q)t)
* ``sigma``  volatility as a decimal
* Greeks are per 1 share/index point: theta per calendar day, vega per 1 vol point (0.01).

SPX options are European, so BSM with a dividend yield is the standard model. SPY
options are American; for short-dated, mostly OTM contracts BSM is a close approximation
and is labelled as such where displayed.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from scipy.optimize import brentq
from scipy.stats import norm

from tcc.domain.options import OptionRight

_SQRT_EPS = 1e-12


@dataclass(frozen=True)
class Greeks:
    price: float
    delta: float
    gamma: float
    theta: float
    vega: float
    rho: float


def _d1_d2(s: float, k: float, t: float, r: float, q: float, sigma: float) -> tuple[float, float]:
    vs = sigma * math.sqrt(t)
    d1 = (math.log(s / k) + (r - q + 0.5 * sigma * sigma) * t) / vs
    return d1, d1 - vs


def bsm_price(right: OptionRight, s: float, k: float, t: float, r: float, q: float, sigma: float) -> float:
    if t <= 0 or sigma <= 0:
        intrinsic = max(0.0, s - k) if right == OptionRight.CALL else max(0.0, k - s)
        return intrinsic
    d1, d2 = _d1_d2(s, k, t, r, q, sigma)
    df_q, df_r = math.exp(-q * t), math.exp(-r * t)
    if right == OptionRight.CALL:
        return float(s * df_q * norm.cdf(d1) - k * df_r * norm.cdf(d2))
    return float(k * df_r * norm.cdf(-d2) - s * df_q * norm.cdf(-d1))


def bsm_greeks(right: OptionRight, s: float, k: float, t: float, r: float, q: float, sigma: float) -> Greeks:
    if t <= 0 or sigma <= 0:
        raise ValueError("greeks undefined at or after expiry / zero vol")
    d1, d2 = _d1_d2(s, k, t, r, q, sigma)
    df_q, df_r = math.exp(-q * t), math.exp(-r * t)
    pdf = float(norm.pdf(d1))
    sqrt_t = math.sqrt(t)
    gamma = df_q * pdf / (s * sigma * sqrt_t)
    vega = s * df_q * pdf * sqrt_t / 100.0
    common_theta = -(s * df_q * pdf * sigma) / (2 * sqrt_t)
    if right == OptionRight.CALL:
        delta = df_q * float(norm.cdf(d1))
        theta = common_theta - r * k * df_r * float(norm.cdf(d2)) + q * s * df_q * float(norm.cdf(d1))
        rho = k * t * df_r * float(norm.cdf(d2)) / 100.0
    else:
        delta = -df_q * float(norm.cdf(-d1))
        theta = common_theta + r * k * df_r * float(norm.cdf(-d2)) - q * s * df_q * float(norm.cdf(-d1))
        rho = -k * t * df_r * float(norm.cdf(-d2)) / 100.0
    return Greeks(
        price=bsm_price(right, s, k, t, r, q, sigma),
        delta=delta,
        gamma=gamma,
        theta=theta / 365.0,
        vega=vega,
        rho=rho,
    )


def implied_vol(
    right: OptionRight,
    price: float,
    s: float,
    k: float,
    t: float,
    r: float,
    q: float,
    lo: float = 1e-4,
    hi: float = 5.0,
) -> float | None:
    """Solve for sigma. Returns None when the price is outside no-arbitrage bounds."""
    if t <= 0 or price <= 0:
        return None
    lower = bsm_price(right, s, k, t, r, q, lo)
    upper = bsm_price(right, s, k, t, r, q, hi)
    if not (lower - _SQRT_EPS <= price <= upper + _SQRT_EPS):
        return None
    # No identifiable time value (e.g. deep ITM): vol cannot be recovered, don't pretend.
    if price - lower <= 1e-9 * max(1.0, s):
        return None
    try:
        return float(brentq(lambda v: bsm_price(right, s, k, t, r, q, v) - price, lo, hi, xtol=1e-8))
    except ValueError:
        return None
