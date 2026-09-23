"""Deterministic technical/market-structure facts from daily bars (pure).

Agents receive these numbers; they never compute them. Every function returns None when the
history is too short, never a partial-window value.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date
from itertools import pairwise


@dataclass(frozen=True)
class DailyBar:
    day: date
    high: float
    low: float
    close: float


def sma(closes: Sequence[float], n: int) -> float | None:
    return sum(closes[-n:]) / n if len(closes) >= n else None


def rsi(closes: Sequence[float], n: int = 14) -> float | None:
    """Wilder RSI over the full available history (seeded with the first n changes)."""
    if len(closes) < n + 1:
        return None
    ch = [b - a for a, b in pairwise(closes)]
    gain = sum(max(c, 0.0) for c in ch[:n]) / n
    loss = sum(max(-c, 0.0) for c in ch[:n]) / n
    for c in ch[n:]:
        gain = (gain * (n - 1) + max(c, 0.0)) / n
        loss = (loss * (n - 1) + max(-c, 0.0)) / n
    if loss == 0:
        return 100.0
    return 100.0 - 100.0 / (1.0 + gain / loss)


def atr(bars: Sequence[DailyBar], n: int = 14) -> float | None:
    """Wilder ATR; bars with a non-positive high/low (unknown) make the result unavailable."""
    if len(bars) < n + 1 or any(b.high <= 0 or b.low <= 0 for b in bars[-(n + 1) :]):
        return None
    trs = [max(b.high - b.low, abs(b.high - p.close), abs(b.low - p.close)) for p, b in pairwise(bars)]
    a = sum(trs[:n]) / n
    for tr in trs[n:]:
        a = (a * (n - 1) + tr) / n
    return a


def technical_facts(bars: Sequence[DailyBar]) -> dict[str, float | None]:
    """Named facts for the latest bar (all derived from the given bars only)."""
    closes = [b.close for b in bars]
    last = bars[-1] if bars else None
    prev = bars[-2] if len(bars) >= 2 else None
    window20 = bars[-20:] if len(bars) >= 20 else []
    usable20 = [b for b in window20 if b.high > 0 and b.low > 0]
    return {
        "close": last.close if last else None,
        "prior_close": prev.close if prev else None,
        "prior_high": prev.high if prev and prev.high > 0 else None,
        "prior_low": prev.low if prev and prev.low > 0 else None,
        "sma20": sma(closes, 20),
        "sma50": sma(closes, 50),
        "sma200": sma(closes, 200),
        "rsi14": rsi(closes, 14),
        "atr14": atr(bars, 14),
        "high20": max(b.high for b in usable20) if len(usable20) == 20 else None,
        "low20": min(b.low for b in usable20) if len(usable20) == 20 else None,
        "return_5d_pct": (closes[-1] / closes[-6] - 1) * 100 if len(closes) >= 6 else None,
        "return_20d_pct": (closes[-1] / closes[-21] - 1) * 100 if len(closes) >= 21 else None,
    }
