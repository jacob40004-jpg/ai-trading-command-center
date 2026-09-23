"""Options Analytics v2 report (pure): assembles vol-surface, expected-move, skew,
term-structure, GEX, historical-vol and IV-rank results into labeled ``Metric``s.

Everything here is computed from inputs passed in (a stored chain snapshot, stored daily bars,
stored IV observations); nothing is fetched and nothing reads the clock.
"""

from __future__ import annotations

import math
import statistics
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict

from tcc.analytics.gex import ASSUMPTIONS, estimate_gex
from tcc.analytics.iv_history import DEFAULT_LOOKBACK, DEFAULT_MIN_OBS, RankResult, iv_rank_percentile
from tcc.analytics.quality import Metric, Status, ValueKind, measured, unavailable
from tcc.analytics.realized_vol import close_to_close, parkinson, rolling_close_to_close
from tcc.analytics.vol_surface import (
    Slice,
    atm_iv,
    atm_straddle,
    build_slice,
    constant_maturity_iv,
    iv_at_delta,
    pricing_time,
    strike_at_delta,
)
from tcc.domain.options import OptionChainSnapshot, OptionRight

NY = ZoneInfo("America/New_York")
SESSION_OPEN = time(9, 30)
CM_TENOR_DAYS = 30
SRC = "tcc.analytics"
VENDOR = "cboe_delayed"
VENDOR_SERIES = frozenset({"cboe_iv30"})
"""Stored IV series whose values are vendor-reported (the rest are TCC computations)."""
VIX_FAMILY = {"VIX1D": 1, "VIX9D": 9, "VIX": 30, "VIX3M": 91, "VIX6M": 182}


def session_date(observed_at: datetime) -> date:
    """NY trading date an observation describes (pre-open data belongs to the prior session)."""
    local = observed_at.astimezone(NY)
    d = local.date()
    return d - timedelta(days=1) if local.time() < SESSION_OPEN else d


# ----------------------------------------------------------------------------- models
class ExpiryAnalytics(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    expiration: date
    days: float
    root: str
    forward: Metric
    atm_iv_vendor: Metric
    atm_iv_internal: Metric
    straddle: Metric
    expected_move_straddle_pct: Metric
    expected_move_1sd: Metric
    range_1sd_low: Metric
    range_1sd_high: Metric
    range_16d_put_strike: Metric
    range_16d_call_strike: Metric
    iv_25d_put: Metric
    iv_25d_call: Metric
    risk_reversal_25d: Metric
    butterfly_25d: Metric
    skew_25d_normalized: Metric
    forward_vol_from_previous: Metric
    vendor_vs_internal_iv: Metric
    vendor_time_offset_hours: Metric
    """Time-to-expiry difference that would reconcile vendor and internal IV (uniform V/I ratio
    r implies vendor T = T / r^2). Hours > 0: the vendor clock runs later than the quote time."""
    compare_n: int
    compare_within_1pt_pct: float | None


class RankBlock(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    series: str
    kind: ValueKind
    stands_in_for: str | None = None
    current: Metric
    iv_rank: Metric
    iv_percentile: Metric
    observations: int
    required: int
    window_start: date | None
    window_end: date | None
    low: float | None
    high: float | None


class OptionsAnalyticsV2(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    underlying: str
    chain_snapshot_id: str
    chain_as_of: datetime | None
    chain_age_seconds: float | None
    stale: bool
    spot: Metric
    expiries: list[ExpiryAnalytics]
    term_structure_slope: Metric
    """ATM IV of the ~30d constant maturity minus the front expiry (vol points). > 0 = contango."""
    calendar_arbitrage_flags: list[str]
    iv30_vendor: Metric
    iv30_internal: Metric
    iv30_vendor_interpolated: Metric
    """30d constant maturity from vendor contract IVs (vendor inputs, TCC interpolation)."""
    iv_rank: list[RankBlock]
    vendor_term_structure: list[Metric]
    hv: dict[str, Metric]
    hv20_percentile_1y: Metric
    iv_hv_spread: Metric
    gex_total: Metric
    gex_call_wall: Metric
    gex_put_wall: Metric
    gex_zero_gamma: Metric
    gex_coverage_pct: Metric
    gex_assumptions: list[str]
    gex_by_strike: list[tuple[float, float]]
    notes: list[str]


@dataclass(frozen=True)
class Inputs:
    chain: OptionChainSnapshot
    chain_snapshot_id: str
    now: datetime
    max_age_seconds: float
    daily_bars: list[tuple[date, float | None, float | None, float]]
    """(date, high, low, close) of the underlying, oldest first."""
    iv_series: dict[str, list[tuple[date, float]]]
    """Stored daily IV observations by series name (decimals)."""
    vendor_iv30: tuple[float, datetime] | None
    """Cboe quote iv30 (decimal) and its as_of."""
    vix_family: dict[str, list[tuple[date, float]]]
    """Cboe VIX-family daily closes (index points = vol %)."""


# ----------------------------------------------------------------------------- helpers
def _m(
    value: float | None,
    kind: ValueKind,
    method: str,
    as_of: datetime | None,
    stale: bool,
    reason: str,
    *,
    source: str = SRC,
    unit: str = "",
    inputs: list[str] | None = None,
    note: str | None = None,
) -> Metric:
    if value is None or (isinstance(value, float) and not math.isfinite(value)):
        return unavailable(kind, source, method, reason, as_of=as_of, unit=unit, inputs=inputs or [])
    return measured(value, kind, source, method, as_of, stale=stale, unit=unit, note=note, inputs=inputs)


def _rank_block(
    series: str,
    kind: ValueKind,
    res: RankResult,
    as_of: datetime | None,
    stale: bool,
    stands_in_for: str | None,
    source: str,
) -> RankBlock:
    method = f"window={DEFAULT_LOOKBACK} daily obs, min={res.required}"
    if res.current is None:
        cur = unavailable(kind, source, "latest daily observation", "no stored observations", unit="vol")
    else:
        cur = measured(
            res.current,
            kind if kind != ValueKind.INTERNAL else ValueKind.INTERNAL,
            source,
            "latest daily observation",
            as_of,
            stale=stale,
            unit="vol",
        )
    rank_kind = ValueKind.PROXY if kind == ValueKind.PROXY else ValueKind.INTERNAL
    if not res.sufficient:
        why = f"{res.n} daily observations stored; {res.required} required"
        rank = pct = Metric(
            value=None,
            kind=rank_kind,
            status=Status.INSUFFICIENT_HISTORY,
            source=SRC,
            method=method,
            note=why,
            unit="%",
            inputs=[series],
        )
    else:
        rank = _m(
            res.rank, rank_kind, method, as_of, stale, "flat window (high == low)", unit="%", inputs=[series]
        )
        pct = _m(
            res.percentile,
            rank_kind,
            method,
            as_of,
            stale,
            "no prior observations",
            unit="%",
            inputs=[series],
        )
    return RankBlock(
        series=series,
        kind=kind,
        stands_in_for=stands_in_for,
        current=cur,
        iv_rank=rank,
        iv_percentile=pct,
        observations=res.n,
        required=res.required,
        window_start=res.window_start,
        window_end=res.window_end,
        low=res.low,
        high=res.high,
    )


# ----------------------------------------------------------------------------- expiry
def _expiry(
    s: Slice, prev: Slice | None, as_of: datetime | None, stale: bool, ref: list[str]
) -> ExpiryAnalytics:
    ki, kv = ValueKind.INTERNAL, ValueKind.VENDOR
    why = s.unavailable_reason or "insufficient quotes"
    fwd = _m(
        s.forward,
        ki,
        f"{s.forward_method} over {s.parity_strikes} strikes near spot",
        as_of,
        stale,
        why,
        inputs=ref,
    )
    iv_v = atm_iv(s, "vendor")
    iv_i = atm_iv(s, "internal")
    atm_v = _m(
        iv_v,
        kv,
        "Cboe contract IV, interpolated at the forward",
        as_of,
        stale,
        why,
        source=VENDOR,
        unit="vol",
        inputs=ref,
    )
    atm_i = _m(
        iv_i,
        ki,
        "Black-76 IV from two-sided mids, interpolated at the forward",
        as_of,
        stale,
        why,
        unit="vol",
        inputs=ref,
    )
    straddle = atm_straddle(s)
    f, t = s.forward, s.t
    sq = math.sqrt(t) if t > 0 else 0.0
    em_pct = straddle[1] / f if straddle and f else None
    iv_for_em = iv_i or iv_v
    em1 = f * iv_for_em * sq if f and iv_for_em and sq else None
    lo = f * math.exp(-iv_for_em * sq) if f and iv_for_em and sq else None
    hi = f * math.exp(iv_for_em * sq) if f and iv_for_em and sq else None
    em_src = "internal" if iv_i else "vendor"
    k16p = strike_at_delta(s, OptionRight.PUT, 0.16)
    k16c = strike_at_delta(s, OptionRight.CALL, 0.16)
    p25v, c25v = (
        iv_at_delta(s, OptionRight.PUT, 0.25, "vendor"),
        iv_at_delta(s, OptionRight.CALL, 0.25, "vendor"),
    )
    p25i = iv_at_delta(s, OptionRight.PUT, 0.25, "internal")
    c25i = iv_at_delta(s, OptionRight.CALL, 0.25, "internal")
    # prefer internal (consistent deltas/IVs), fall back to vendor; label which
    p25, c25, skew_src = (p25i, c25i, "internal") if p25i and c25i else (p25v, c25v, "vendor")
    atm_for_skew = iv_i if skew_src == "internal" else iv_v
    rr = c25 - p25 if p25 and c25 else None
    bf = (c25 + p25) / 2 - atm_for_skew if p25 and c25 and atm_for_skew else None
    norm_skew = (p25 - c25) / atm_for_skew if p25 and c25 and atm_for_skew else None
    fvol = None
    if prev is not None and prev.t > 0 and t > prev.t:
        a0, a1 = atm_iv(prev, em_src), atm_iv(s, em_src)
        if a0 and a1:
            w = (a1 * a1 * t - a0 * a0 * prev.t) / (t - prev.t)
            fvol = math.sqrt(w) if w > 0 else None
    # vendor vs internal comparison on OTM points with both values
    diffs = [abs(p.vendor_iv - p.internal_iv) for p in s.points if p.vendor_iv and p.internal_iv]
    med = statistics.median(diffs) if diffs else None
    ratios = [p.vendor_iv / p.internal_iv for p in s.points if p.vendor_iv and p.internal_iv]
    offset_h = None
    if ratios and med is not None and med > 0.005:
        r = statistics.median(ratios)
        spread = statistics.pstdev(ratios)
        if spread < 0.01:  # uniform ratio: a time convention, not a model/forward difference
            offset_h = (t - t / (r * r)) * 365 * 24
    within = 100.0 * sum(1 for d in diffs if d <= 0.01) / len(diffs) if diffs else None
    return ExpiryAnalytics(
        expiration=s.expiration,
        days=round(t * 365.0, 3),
        root=s.root,
        forward=fwd,
        atm_iv_vendor=atm_v,
        atm_iv_internal=atm_i,
        straddle=_m(
            straddle[1] if straddle else None,
            ki,
            "ATM straddle mid at the strike nearest the forward",
            as_of,
            stale,
            why,
            unit="pts",
            inputs=ref,
        ),
        expected_move_straddle_pct=_m(
            em_pct, ki, "straddle / forward (~0.8 sd)", as_of, stale, why, unit="%frac"
        ),
        expected_move_1sd=_m(em1, ki, f"F x ATM IV ({em_src}) x sqrt(T)", as_of, stale, why, unit="pts"),
        range_1sd_low=_m(lo, ki, f"F x exp(-IV sqrt T), {em_src} IV", as_of, stale, why, unit="px"),
        range_1sd_high=_m(hi, ki, f"F x exp(+IV sqrt T), {em_src} IV", as_of, stale, why, unit="px"),
        range_16d_put_strike=_m(
            k16p,
            ki,
            "strike at 16-delta put (vendor deltas)",
            as_of,
            stale,
            "16-delta not bracketed by quoted strikes",
            unit="px",
        ),
        range_16d_call_strike=_m(
            k16c,
            ki,
            "strike at 16-delta call (vendor deltas)",
            as_of,
            stale,
            "16-delta not bracketed by quoted strikes",
            unit="px",
        ),
        iv_25d_put=_m(
            p25,
            ki if skew_src == "internal" else kv,
            f"IV at 25-delta put ({skew_src})",
            as_of,
            stale,
            "25-delta not bracketed",
            unit="vol",
        ),
        iv_25d_call=_m(
            c25,
            ki if skew_src == "internal" else kv,
            f"IV at 25-delta call ({skew_src})",
            as_of,
            stale,
            "25-delta not bracketed",
            unit="vol",
        ),
        risk_reversal_25d=_m(
            rr, ki, f"IV25C - IV25P ({skew_src})", as_of, stale, "25-delta not bracketed", unit="vol"
        ),
        butterfly_25d=_m(
            bf,
            ki,
            f"(IV25C + IV25P)/2 - ATM ({skew_src})",
            as_of,
            stale,
            "25-delta not bracketed",
            unit="vol",
        ),
        skew_25d_normalized=_m(
            norm_skew,
            ki,
            f"(IV25P - IV25C) / ATM ({skew_src})",
            as_of,
            stale,
            "25-delta not bracketed",
            unit="ratio",
        ),
        forward_vol_from_previous=_m(
            fvol,
            ki,
            "sqrt of forward variance vs previous expiry",
            as_of,
            stale,
            "first expiry, or negative forward variance",
            unit="vol",
        ),
        vendor_vs_internal_iv=_m(
            med,
            ki,
            "median |vendor IV - internal IV| on OTM contracts",
            as_of,
            stale,
            "no contracts with both values",
            unit="vol",
        ),
        vendor_time_offset_hours=_m(
            offset_h,
            ki,
            "T x (1 - 1/r^2), r = median vendor/internal IV ratio (uniform ratios only)",
            as_of,
            stale,
            "vendor and internal IV agree, or differences are not a uniform time effect",
            unit="h",
        ),
        compare_n=len(diffs),
        compare_within_1pt_pct=within,
    )


# ----------------------------------------------------------------------------- report
def build_report(inp: Inputs) -> OptionsAnalyticsV2:
    ch = inp.chain
    as_of = ch.provenance.as_of
    age = (inp.now - as_of).total_seconds() if as_of else None
    stale = age is None or age > inp.max_age_seconds
    ref = [f"chain:{inp.chain_snapshot_id}"]
    notes: list[str] = []
    if stale:
        notes.append(
            f"chain snapshot is {int(age or 0)}s old (limit {int(inp.max_age_seconds)}s): values are STALE"
        )
    if ch.underlying == "SPY":
        notes.append("internal IV/greeks use Black-76 (European); SPY options are American: approximation")

    qt = pricing_time(as_of) if as_of else inp.now
    if as_of and qt != as_of:
        notes.append(
            f"quotes are frozen at the {qt.astimezone(NY):%Y-%m-%d %H:%M} ET close; "
            "time to expiry runs from there"
        )
    slices = [build_slice(ch, e, qt) for e in ch.expirations()]
    slices = [s for s in slices if s.t > 0]
    expiries = []
    prev: Slice | None = None
    for s in slices:
        expiries.append(_expiry(s, prev, as_of, stale, ref))
        if s.forward is not None:
            prev = s

    # term structure
    cm_pts_i = [(s.t, v) for s in slices if (v := atm_iv(s, "internal"))]
    cm_pts_v = [(s.t, v) for s in slices if (v := atm_iv(s, "vendor"))]
    target = CM_TENOR_DAYS / 365.0
    cm_i = constant_maturity_iv(cm_pts_i, target)
    cm_v = constant_maturity_iv(cm_pts_v, target)
    front = cm_pts_i[0][1] if cm_pts_i else None
    slope = (cm_i - front) if cm_i and front else None
    flags = [
        f"{e.expiration}: negative forward variance vs previous expiry"
        for e in expiries
        if e.forward_vol_from_previous.status == Status.UNAVAILABLE
        and e is not expiries[0]
        and e.atm_iv_internal.value is not None
    ]
    cm_reason = f"expiries do not bracket {CM_TENOR_DAYS} days (no extrapolation)"
    iv30_int = _m(
        cm_i,
        ValueKind.INTERNAL,
        f"{CM_TENOR_DAYS}d constant-maturity ATM IV (total-variance interp.)",
        as_of,
        stale,
        cm_reason,
        unit="vol",
        inputs=ref,
    )
    if inp.vendor_iv30 is not None:
        v, v_at = inp.vendor_iv30
        v_stale = (inp.now - v_at).total_seconds() > inp.max_age_seconds
        iv30_v = measured(
            v, ValueKind.VENDOR, VENDOR, "Cboe iv30 (quote feed)", v_at, stale=v_stale, unit="vol"
        )
    else:
        iv30_v = unavailable(ValueKind.VENDOR, VENDOR, "Cboe iv30 (quote feed)", "no stored quote with iv30")

    # IV rank / percentile
    today = session_date(inp.now)
    ranks = []
    for name in sorted(inp.iv_series):
        res = iv_rank_percentile(inp.iv_series[name], today)
        vendor_series = name in VENDOR_SERIES
        ranks.append(
            _rank_block(
                name,
                ValueKind.VENDOR if vendor_series else ValueKind.INTERNAL,
                res,
                as_of,
                stale,
                None,
                VENDOR if vendor_series else SRC,
            )
        )
    vix = inp.vix_family.get("VIX", [])
    vix_dec = [(d, v / 100.0) for d, v in vix]
    vix_res = iv_rank_percentile(vix_dec, today, DEFAULT_LOOKBACK, DEFAULT_MIN_OBS)
    vix_as_of = datetime.combine(vix_res.current_date, time(16, 15), NY) if vix_res.current_date else None
    vix_stale = vix_res.current_date is None or (today - vix_res.current_date).days > 4
    if ch.underlying in ("SPX", "XSP"):
        ranks.append(
            _rank_block(
                "VIX (Cboe SPX 30-day IV index)",
                ValueKind.VENDOR,
                vix_res,
                vix_as_of,
                vix_stale,
                None,
                "cboe_index",
            )
        )
    else:
        ranks.append(
            _rank_block(
                "VIX (Cboe SPX 30-day IV index)",
                ValueKind.PROXY,
                vix_res,
                vix_as_of,
                vix_stale,
                f"{ch.underlying} 30-day IV",
                "cboe_index",
            )
        )
    vts = []
    for sym, days in sorted(VIX_FAMILY.items(), key=lambda kv: kv[1]):
        pts = inp.vix_family.get(sym, [])
        label = f"{sym} ({days}d SPX IV)"
        if not pts:
            vts.append(unavailable(ValueKind.VENDOR, "cboe_index", label, "no stored daily closes"))
            continue
        d, v = pts[-1]
        vts.append(
            measured(
                v / 100.0,
                ValueKind.VENDOR if ch.underlying in ("SPX", "XSP") else ValueKind.PROXY,
                "cboe_index",
                label,
                datetime.combine(d, time(16, 15), NY),
                stale=(today - d).days > 4,
                unit="vol",
                note="end-of-day close",
            )
        )

    # historical volatility
    closes = [(d, c) for d, _, _, c in inp.daily_bars]
    hl = [(d, h, lo) for d, h, lo, _ in inp.daily_bars]
    last_bar = inp.daily_bars[-1][0] if inp.daily_bars else None
    bar_as_of = datetime.combine(last_bar, time(16, 0), NY) if last_bar else None
    bars_stale = last_bar is None or (today - last_bar).days > 4
    hv = {}
    for w in (10, 20, 30, 60):
        hv[f"hv{w}_cc"] = _m(
            close_to_close(closes, w),
            ValueKind.INTERNAL,
            f"close-to-close, {w} sessions",
            bar_as_of,
            bars_stale,
            f"fewer than {w + 1} daily closes",
            unit="vol",
        )
    hv["hv20_parkinson"] = _m(
        parkinson(hl, 20),
        ValueKind.INTERNAL,
        "Parkinson high-low, 20 sessions",
        bar_as_of,
        bars_stale,
        "fewer than 20 usable high/low bars",
        unit="vol",
    )
    roll = rolling_close_to_close(closes, 20)[-DEFAULT_LOOKBACK:]
    hv20 = hv["hv20_cc"].value
    if hv20 is not None and len(roll) >= DEFAULT_MIN_OBS:
        prior = [v for _, v in roll[:-1]]
        pctl = 100.0 * sum(1 for v in prior if v < hv20) / len(prior)
        hvp = measured(
            pctl,
            ValueKind.INTERNAL,
            SRC,
            "HV20 percentile over 252 sessions",
            bar_as_of,
            stale=bars_stale,
            unit="%",
        )
    else:
        hvp = Metric(
            value=None,
            kind=ValueKind.INTERNAL,
            status=Status.INSUFFICIENT_HISTORY,
            source=SRC,
            method="HV20 percentile over 252 sessions",
            note=f"{len(roll)} HV20 values; 200 required",
            unit="%",
        )
    iv_for_spread = cm_i if cm_i else (iv30_v.value if iv30_v.value is not None else None)
    spread = iv_for_spread - hv20 if iv_for_spread is not None and hv20 is not None else None
    spread_src = "internal 30d CM IV" if cm_i else "Cboe iv30"
    ivhv = _m(
        spread,
        ValueKind.INTERNAL,
        f"{spread_src} - HV20 (close-to-close)",
        as_of,
        stale or bars_stale,
        "IV or HV unavailable",
        unit="vol",
    )

    # GEX (estimate)
    g = estimate_gex(slices, ch.underlying_price)
    est = ValueKind.ESTIMATE
    gnote = "; ".join(ASSUMPTIONS)
    cov = 100.0 * g.oi_covered / g.oi_total if g.oi_total > 0 else None
    return OptionsAnalyticsV2(
        underlying=ch.underlying,
        chain_snapshot_id=inp.chain_snapshot_id,
        chain_as_of=as_of,
        chain_age_seconds=age,
        stale=stale,
        spot=measured(
            ch.underlying_price,
            ValueKind.VENDOR,
            VENDOR,
            "underlying price in chain snapshot",
            as_of,
            stale=stale,
            unit="px",
            inputs=ref,
        ),
        expiries=expiries,
        term_structure_slope=_m(
            slope,
            ValueKind.INTERNAL,
            "30d CM ATM IV - front expiry ATM IV (internal)",
            as_of,
            stale,
            cm_reason,
            unit="vol",
        ),
        calendar_arbitrage_flags=flags,
        iv30_vendor=iv30_v,
        iv30_internal=iv30_int,
        iv30_vendor_interpolated=_m(
            cm_v,
            ValueKind.INTERNAL,
            f"{CM_TENOR_DAYS}d constant maturity from Cboe contract IVs",
            as_of,
            stale,
            cm_reason,
            unit="vol",
            inputs=ref,
        ),
        iv_rank=ranks,
        vendor_term_structure=vts,
        hv=hv,
        hv20_percentile_1y=hvp,
        iv_hv_spread=ivhv,
        gex_total=_m(
            g.total if g.contracts else None,
            est,
            "sum sign*gamma*OI*100*S^2*1%",
            as_of,
            stale,
            "no contracts with gamma and OI",
            unit="$/1%",
            note=gnote,
            inputs=ref,
        ),
        gex_call_wall=_m(
            g.call_wall, est, "strike with largest call GEX", as_of, stale, "no call OI", unit="px"
        ),
        gex_put_wall=_m(
            g.put_wall, est, "strike with most negative put GEX", as_of, stale, "no put OI", unit="px"
        ),
        gex_zero_gamma=_m(
            g.zero_gamma,
            est,
            "spot where estimated GEX changes sign (+/-6% scan)",
            as_of,
            stale,
            "no sign change within +/-6% of spot",
            unit="px",
            note=gnote,
        ),
        gex_coverage_pct=_m(
            cov, est, "OI with usable gamma / OI in stored window", as_of, stale, "no OI", unit="%"
        ),
        gex_assumptions=list(ASSUMPTIONS),
        gex_by_strike=[(k, v) for k, v in g.by_strike if abs(k / ch.underlying_price - 1) <= 0.05],
        notes=notes,
    )
