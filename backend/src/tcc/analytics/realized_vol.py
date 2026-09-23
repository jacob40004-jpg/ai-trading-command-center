"""Historical (realized) volatility from daily OHLC bars (pure, deterministic).

* close-to-close: stdev of daily log returns x sqrt(252) (sample stdev, n-1);
* Parkinson: sqrt(sum(ln(H/L)^2) / (4 ln 2 n)) x sqrt(252); bars with a missing/zero high or
  low are skipped (early Cboe index history has open=0), never imputed.
Returns None when fewer than ``window`` usable observations exist.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from datetime import date

TRADING_DAYS = 252


def close_to_close(closes: Sequence[tuple[date, float]], window: int) -> float | None:
    px = [c for _, c in sorted(closes) if c and c > 0]
    if len(px) < window + 1:
        return None
    rets = [math.log(b / a) for a, b in zip(px[-window - 1 : -1], px[-window:], strict=True)]
    m = sum(rets) / window
    var = sum((r - m) ** 2 for r in rets) / (window - 1)
    return math.sqrt(var * TRADING_DAYS)


def parkinson(hl: Sequence[tuple[date, float | None, float | None]], window: int) -> float | None:
    usable = [(h, lo) for _, h, lo in sorted(hl) if h and lo and h > 0 and lo > 0 and h >= lo]
    if len(usable) < window:
        return None
    s = sum(math.log(h / lo) ** 2 for h, lo in usable[-window:])
    return math.sqrt(s / (4 * math.log(2) * window) * TRADING_DAYS)


def rolling_close_to_close(closes: Sequence[tuple[date, float]], window: int) -> list[tuple[date, float]]:
    """HV series (one value per date with a full window) for percentile context."""
    pts = [(d, c) for d, c in sorted(closes) if c and c > 0]
    out = []
    for i in range(window, len(pts)):
        hv = close_to_close(pts[i - window : i + 1], window)
        if hv is not None:
            out.append((pts[i][0], hv))
    return out
