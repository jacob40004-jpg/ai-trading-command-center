"""IV rank and IV percentile from stored daily observations (pure, reproducible).

Definitions (stated because vendors differ):
* window: the last ``lookback`` daily observations up to and including ``as_of_date``;
* IV rank = (current - min) / (max - min) over the window, in percent;
* IV percentile = share of the window's *prior* observations strictly below the current value,
  in percent.
Both need at least ``min_observations`` in the window; otherwise the result is
``insufficient_history`` with the count, never a guess from a shorter window.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date

DEFAULT_LOOKBACK = 252
DEFAULT_MIN_OBS = 200


@dataclass(frozen=True)
class RankResult:
    current: float | None
    current_date: date | None
    rank: float | None
    percentile: float | None
    n: int
    window_start: date | None
    window_end: date | None
    low: float | None
    high: float | None
    sufficient: bool
    required: int


def iv_rank_percentile(
    series: Sequence[tuple[date, float]],
    as_of_date: date,
    lookback: int = DEFAULT_LOOKBACK,
    min_observations: int = DEFAULT_MIN_OBS,
) -> RankResult:
    pts = [(d, v) for d, v in sorted(series) if d <= as_of_date and v is not None and v > 0]
    window = pts[-lookback:]
    n = len(window)
    if not window:
        return RankResult(None, None, None, None, 0, None, None, None, None, False, min_observations)
    cur_d, cur = window[-1]
    vals = [v for _, v in window]
    lo, hi = min(vals), max(vals)
    if n < min_observations:
        return RankResult(cur, cur_d, None, None, n, window[0][0], cur_d, lo, hi, False, min_observations)
    rank = 100.0 * (cur - lo) / (hi - lo) if hi > lo else None
    prior = vals[:-1]
    pct = 100.0 * sum(1 for v in prior if v < cur) / len(prior) if prior else None
    return RankResult(cur, cur_d, rank, pct, n, window[0][0], cur_d, lo, hi, True, min_observations)
