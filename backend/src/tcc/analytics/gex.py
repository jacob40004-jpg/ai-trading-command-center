"""Gamma exposure (GEX) ESTIMATE from one chain snapshot (pure, deterministic).

GEX per strike = sign x gamma x open_interest x multiplier x S^2 x 1%  (dollar gamma per 1% move)

This is an **estimate** under assumptions that cannot be verified from public data:
* dealers are long the calls and short the puts customers trade (sign +1 calls, -1 puts);
* open interest is the prior session's (it is not updated intraday);
* only the strikes/expiries in the stored chain window are included (coverage reported);
* gamma: vendor gamma when present, otherwise Black-76 gamma from the internal IV.
The zero-gamma level re-prices every contract's gamma at hypothetical spots with its IV held
fixed; it is reported only when the aggregate changes sign inside the scanned range.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from tcc.analytics.vol_surface import Slice, npdf
from tcc.domain.options import OptionRight

ASSUMPTIONS = (
    "dealers long calls / short puts (conventional, unverifiable)",
    "open interest is prior-session",
    "limited to the stored strike window and expiries",
)


@dataclass(frozen=True)
class GexContract:
    strike: float
    right: OptionRight
    oi: float
    gamma: float
    iv: float | None
    t: float
    discount: float


@dataclass(frozen=True)
class GexResult:
    spot: float
    total: float
    """$ per 1% move, all included expiries."""
    by_strike: list[tuple[float, float]]
    call_wall: float | None
    """Strike with the largest positive call GEX."""
    put_wall: float | None
    """Strike with the most negative put GEX."""
    zero_gamma: float | None
    contracts: int
    contracts_without_gamma: int
    oi_covered: float
    oi_total: float


def _contracts(slices: list[Slice]) -> tuple[list[GexContract], int, float, float]:
    out, missing, covered, total = [], 0, 0.0, 0.0
    for s in slices:
        if s.forward is None or s.discount is None:
            continue
        pts = {(p.strike, p.right): p for p in s.points}
        for q in s.all_quotes:
            oi = q.open_interest or 0.0
            total += oi
            if oi <= 0:
                continue
            k = float(q.contract.strike)
            g = q.gamma
            iv = q.iv or None
            p = pts.get((k, q.contract.right))
            if (g is None or g <= 0) and p is not None and p.internal_gamma:
                g, iv = p.internal_gamma, p.internal_iv
            if g is None or g <= 0:
                missing += 1
                continue
            covered += oi
            out.append(GexContract(k, q.contract.right, oi, g, iv, s.t, s.discount))
    return out, missing, covered, total


def _gamma_at(c: GexContract, spot0: float, spot: float) -> float:
    if c.iv is None or c.t <= 0:
        return c.gamma if spot == spot0 else 0.0
    f = spot  # carry ignored when re-pricing: negligible for the short-dated expiries stored
    vs = c.iv * math.sqrt(c.t)
    d1 = (math.log(f / c.strike) + 0.5 * vs * vs) / vs
    return c.discount * npdf(d1) / (spot * vs)


def _total(contracts: list[GexContract], spot0: float, spot: float, multiplier: int) -> float:
    tot = 0.0
    for c in contracts:
        g = c.gamma if spot == spot0 else _gamma_at(c, spot0, spot)
        sign = 1.0 if c.right == OptionRight.CALL else -1.0
        tot += sign * g * c.oi * multiplier * spot * spot * 0.01
    return tot


def estimate_gex(
    slices: list[Slice], spot: float, multiplier: int = 100, scan_pct: float = 0.06
) -> GexResult:
    contracts, missing, covered, total_oi = _contracts(slices)
    by: dict[float, float] = {}
    calls: dict[float, float] = {}
    puts: dict[float, float] = {}
    for c in contracts:
        sign = 1.0 if c.right == OptionRight.CALL else -1.0
        v = sign * c.gamma * c.oi * multiplier * spot * spot * 0.01
        by[c.strike] = by.get(c.strike, 0.0) + v
        (calls if sign > 0 else puts)[c.strike] = (calls if sign > 0 else puts).get(c.strike, 0.0) + v
    total = sum(by.values())
    zero = None
    if contracts:
        steps = 60
        grid = [spot * (1 - scan_pct + 2 * scan_pct * i / steps) for i in range(steps + 1)]
        vals = [_total(contracts, spot, x, multiplier) for x in grid]
        crossings = [
            grid[i] - vals[i] * (grid[i + 1] - grid[i]) / (vals[i + 1] - vals[i])
            for i in range(steps)
            if vals[i] == 0 or (vals[i] < 0) != (vals[i + 1] < 0)
        ]
        if crossings:
            zero = min(crossings, key=lambda x: abs(x - spot))
    return GexResult(
        spot=spot,
        total=total,
        by_strike=sorted(by.items()),
        call_wall=max(calls, key=lambda k: calls[k]) if calls else None,
        put_wall=min(puts, key=lambda k: puts[k]) if puts else None,
        zero_gamma=zero,
        contracts=len(contracts),
        contracts_without_gamma=missing,
        oi_covered=covered,
        oi_total=total_oi,
    )
