"""Volatility-surface analytics from one option-chain snapshot (pure, deterministic).

Method choices (documented because every one changes the numbers):
* **Forward and discount from put-call parity.** Across strikes within +/-1.5% of spot with
  two-sided quotes, ``C - P = D*F - D*K`` is fit by least squares. The slope gives the discount
  factor ``D``; the intercept gives the forward ``F``. No assumed rate or dividend yield.
  American options (SPY) bend parity through early-exercise premium, which can push the
  fitted D above 1. When the fit is implausible and the expiry is under 60 days, D is fixed at
  1 and F = median(K + C - P) near the money, labeled ``parity_median_d1``. A rate error of
  that size moves F by far less than a cent near the money. Otherwise the slice is unavailable.
* **Internal IV/greeks** use Black-76 on that forward (European model; SPY is American,
  so for SPY this is an approximation and labeled so). Mids only from two-sided markets.
* **OTM convention**: puts below the forward, calls at/above it, as is standard for surfaces.
* **ATM IV** is linearly interpolated in strike at the forward (not the nearest strike).
* **25-delta / 16-delta** points are interpolated in delta between bracketing OTM strikes;
  no extrapolation beyond the quoted strikes.
* **Time** is calendar time (ACT/365) from the *quote time* to the 16:00 ET expiry close. The
  quote time is the snapshot's as-of during the session (09:30-16:15 ET, weekdays); outside it,
  quotes are frozen at the last close, so time runs from that close. Measuring from the publish
  time or "now" instead inflated IV by ~20% on next-day expiries (found on real Cboe data).
* When an expiration has both AM- and PM-settled roots (SPX vs SPXW), PM is used.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from itertools import pairwise
from zoneinfo import ZoneInfo

from scipy.optimize import brentq

from tcc.analytics.chain_metrics import years_to_expiry
from tcc.domain.options import OptionChainSnapshot, OptionQuote, OptionRight, Settlement

NY = ZoneInfo("America/New_York")
SESSION_OPEN = time(9, 30)
SESSION_END = time(16, 15)
PARITY_BAND = 0.015
D1_FALLBACK_MAX_T = 60 / 365
MIN_PARITY_STRIKES = 3


_SQRT2 = math.sqrt(2.0)
_INV_SQRT_2PI = 1.0 / math.sqrt(2.0 * math.pi)


def ncdf(x: float) -> float:
    """Standard normal CDF via erf (identical to scipy.stats.norm.cdf, ~100x cheaper per call)."""
    return 0.5 * (1.0 + math.erf(x / _SQRT2))


def npdf(x: float) -> float:
    return _INV_SQRT_2PI * math.exp(-0.5 * x * x)


def mid(q: OptionQuote) -> float | None:
    """Two-sided mid only (bid > 0, ask >= bid)."""
    if q.bid is None or q.ask is None or q.bid <= 0 or q.ask < q.bid:
        return None
    return (q.bid + q.ask) / 2.0


# ----------------------------------------------------------------------------- Black-76
def b76_price(right: OptionRight, f: float, k: float, t: float, d: float, sigma: float) -> float:
    if t <= 0 or sigma <= 0:
        return d * (max(0.0, f - k) if right == OptionRight.CALL else max(0.0, k - f))
    vs = sigma * math.sqrt(t)
    d1 = (math.log(f / k) + 0.5 * vs * vs) / vs
    d2 = d1 - vs
    if right == OptionRight.CALL:
        return float(d * (f * ncdf(d1) - k * ncdf(d2)))
    return float(d * (k * ncdf(-d2) - f * ncdf(-d1)))


def b76_iv(right: OptionRight, price: float, f: float, k: float, t: float, d: float) -> float | None:
    if t <= 0 or price <= 0:
        return None
    lo, hi = 1e-4, 5.0
    intrinsic = b76_price(right, f, k, t, d, lo)
    if price <= intrinsic + 1e-9 * max(1.0, f) or price >= b76_price(right, f, k, t, d, hi):
        return None
    try:
        return float(brentq(lambda v: b76_price(right, f, k, t, d, v) - price, lo, hi, xtol=1e-8))
    except ValueError:
        return None


def b76_spot_delta_gamma(
    right: OptionRight, spot: float, f: float, k: float, t: float, d: float, sigma: float
) -> tuple[float, float]:
    """Spot delta and gamma (per 1 point of the underlying), BSM-equivalent via e^{-qT} = D*F/S."""
    vs = sigma * math.sqrt(t)
    d1 = (math.log(f / k) + 0.5 * vs * vs) / vs
    carry = d * f / spot
    delta = carry * (ncdf(d1)) if right == OptionRight.CALL else -carry * (ncdf(-d1))
    gamma = carry * (npdf(d1)) / (spot * vs)
    return delta, gamma


# ----------------------------------------------------------------------------- slices
@dataclass(frozen=True)
class SurfacePoint:
    strike: float
    right: OptionRight
    mid: float | None
    vendor_iv: float | None
    internal_iv: float | None
    vendor_delta: float | None
    internal_delta: float | None
    vendor_gamma: float | None
    internal_gamma: float | None
    open_interest: float | None
    volume: float | None


@dataclass(frozen=True)
class Slice:
    expiration: date
    t: float
    """Years to the 16:00 ET close."""
    root: str
    forward: float | None
    discount: float | None
    parity_strikes: int
    unavailable_reason: str | None
    forward_method: str
    points: list[SurfacePoint] = field(default_factory=list)
    """OTM points, sorted by strike."""
    all_quotes: list[OptionQuote] = field(default_factory=list)


def _expiry_quotes(chain: OptionChainSnapshot, expiration: date) -> tuple[str, list[OptionQuote]]:
    quotes = chain.for_expiration(expiration)
    pm = [q for q in quotes if q.contract.settlement == Settlement.PM]
    use = pm or quotes
    roots = sorted({q.contract.root for q in use})
    return "/".join(roots), use


def implied_forward(
    calls: dict[float, OptionQuote], puts: dict[float, OptionQuote], spot: float, t: float
) -> tuple[float, float, int, str] | None:
    xs, ys = [], []
    for k in sorted(set(calls) & set(puts)):
        if abs(k / spot - 1) > PARITY_BAND:
            continue
        c, p = mid(calls[k]), mid(puts[k])
        if c is None or p is None:
            continue
        xs.append(k)
        ys.append(c - p)
    n = len(xs)
    if n < MIN_PARITY_STRIKES:
        return None
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx <= 0:
        return None
    slope = sum((x - mx) * (y - my) for x, y in zip(xs, ys, strict=True)) / sxx
    d = -slope
    if 0.9 < d <= 1.0:
        f = (my - slope * mx) / d
        if abs(f / spot - 1) <= 0.05:
            return f, d, n, "parity_ols"
    if t <= D1_FALLBACK_MAX_T:
        f = statistics.median(k + y for k, y in zip(xs, ys, strict=True))
        if abs(f / spot - 1) <= 0.05:
            return f, 1.0, n, "parity_median_d1"
    return None


def pricing_time(as_of: datetime) -> datetime:
    """When the snapshot's quotes were live: as-of in-session, else the previous 16:00 ET close.

    Exchange holidays are not modeled (the prior weekday close is used).
    """
    local = as_of.astimezone(NY)
    if local.weekday() < 5 and SESSION_OPEN <= local.time() <= SESSION_END:
        return as_of
    d = local.date()
    if local.weekday() >= 5 or local.time() < SESSION_OPEN:
        d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return datetime.combine(d, time(16, 0), NY)


def build_slice(chain: OptionChainSnapshot, expiration: date, quote_time: datetime) -> Slice:
    """``quote_time``: from :func:`pricing_time` (never the wall clock)."""
    t = years_to_expiry(expiration, quote_time)
    root, quotes = _expiry_quotes(chain, expiration)
    calls = {float(q.contract.strike): q for q in quotes if q.contract.right == OptionRight.CALL}
    puts = {float(q.contract.strike): q for q in quotes if q.contract.right == OptionRight.PUT}

    def empty(reason: str) -> Slice:
        return Slice(expiration, t, root, None, None, 0, reason, "", [], quotes)

    if t <= 0:
        return empty("expired")
    fit = implied_forward(calls, puts, chain.underlying_price, t)
    if fit is None:
        return empty("put-call parity fit failed (too few two-sided strikes near spot)")
    f, d, n, fmethod = fit
    points = []
    for k in sorted(set(calls) | set(puts)):
        q = puts.get(k) if k < f else calls.get(k)
        if q is None:
            continue
        m = mid(q)
        iv = b76_iv(q.contract.right, m, f, k, t, d) if m is not None else None
        idelta = igamma = None
        if iv is not None:
            idelta, igamma = b76_spot_delta_gamma(q.contract.right, chain.underlying_price, f, k, t, d, iv)
        points.append(
            SurfacePoint(
                strike=k,
                right=q.contract.right,
                mid=m,
                vendor_iv=q.iv or None,
                internal_iv=iv,
                vendor_delta=q.delta,
                internal_delta=idelta,
                vendor_gamma=q.gamma,
                internal_gamma=igamma,
                open_interest=q.open_interest,
                volume=q.volume,
            )
        )
    return Slice(expiration, t, root, f, d, n, None, fmethod, points, quotes)


# ----------------------------------------------------------------------------- interpolation
def _lin(x: float, x0: float, x1: float, y0: float, y1: float) -> float:
    return y0 if x1 == x0 else y0 + (y1 - y0) * (x - x0) / (x1 - x0)


def atm_iv(s: Slice, source: str) -> float | None:
    """IV at the forward, linear in strike between the bracketing OTM points (no extrapolation)."""
    if s.forward is None:
        return None
    pts = [(p.strike, getattr(p, f"{source}_iv")) for p in s.points if getattr(p, f"{source}_iv")]
    below = [x for x in pts if x[0] <= s.forward]
    above = [x for x in pts if x[0] >= s.forward]
    if not below or not above:
        return None
    (k0, v0), (k1, v1) = below[-1], above[0]
    return _lin(s.forward, k0, k1, v0, v1)


def iv_at_delta(s: Slice, right: OptionRight, target: float, source: str) -> float | None:
    """IV at |delta| == target on the OTM wing, linear in delta between bracketing strikes."""
    pts = []
    for p in s.points:
        dlt, iv = getattr(p, f"{source}_delta"), getattr(p, f"{source}_iv")
        if p.right == right and dlt is not None and iv:
            pts.append((abs(dlt), iv))
    pts.sort()
    for (d0, v0), (d1, v1) in pairwise(pts):
        if d0 <= target <= d1:
            return _lin(target, d0, d1, v0, v1)
    return None


def strike_at_delta(s: Slice, right: OptionRight, target: float, source: str = "vendor") -> float | None:
    pts = []
    for p in s.points:
        dlt = getattr(p, f"{source}_delta")
        if p.right == right and dlt is not None:
            pts.append((abs(dlt), p.strike))
    pts.sort()
    for (d0, k0), (d1, k1) in pairwise(pts):
        if d0 <= target <= d1:
            return _lin(target, d0, d1, k0, k1)
    return None


def atm_straddle(s: Slice) -> tuple[float, float] | None:
    """(strike, call mid + put mid) at the strike nearest the forward."""
    if s.forward is None:
        return None
    calls = {float(q.contract.strike): q for q in s.all_quotes if q.contract.right == OptionRight.CALL}
    puts = {float(q.contract.strike): q for q in s.all_quotes if q.contract.right == OptionRight.PUT}
    both = [k for k in calls if k in puts and mid(calls[k]) is not None and mid(puts[k]) is not None]
    if not both:
        return None
    k = min(both, key=lambda x: abs(x - (s.forward or 0)))
    c, p = mid(calls[k]), mid(puts[k])
    assert c is not None
    assert p is not None
    return k, c + p


def constant_maturity_iv(slices: list[tuple[float, float]], target_t: float) -> float | None:
    """Interpolate total variance linearly in time between bracketing (t, iv) pairs.

    No extrapolation: None when ``target_t`` is outside the quoted expiries.
    """
    pts = sorted((t, iv * iv * t) for t, iv in slices if t > 0 and iv > 0)
    for (t0, w0), (t1, w1) in pairwise(pts):
        if t0 <= target_t <= t1:
            w = _lin(target_t, t0, t1, w0, w1)
            return math.sqrt(w / target_t) if w > 0 else None
    return None
