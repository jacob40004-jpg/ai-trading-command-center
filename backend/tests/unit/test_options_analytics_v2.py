"""Options Analytics v2: math properties, real-payload regression checks, and data-quality states.

Real inputs: tests/fixtures/cboe_chain_SPY.json (Cboe delayed chain, 2026-09-22 close) and
cboe_history_VIX.json / cboe_history_SPX.json (Cboe daily history). Pure-math tests use
explicit numeric vectors (they test formulas, not market data).
"""

from __future__ import annotations

import json
import math
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st
from pydantic import ValidationError

from tcc.analytics.gex import estimate_gex
from tcc.analytics.iv_history import iv_rank_percentile
from tcc.analytics.options_v2 import Inputs, build_report, session_date
from tcc.analytics.quality import Metric, Status, ValueKind
from tcc.analytics.realized_vol import close_to_close, parkinson
from tcc.analytics.vol_surface import (
    atm_iv,
    b76_iv,
    b76_price,
    build_slice,
    constant_maturity_iv,
    iv_at_delta,
    pricing_time,
)
from tcc.domain.options import OptionRight
from tcc.providers.cboe import parse_chain, parse_daily_history

FX = Path(__file__).parent.parent / "fixtures"
NY = ZoneInfo("America/New_York")


@pytest.fixture(scope="module")
def chain():
    raw = json.loads((FX / "cboe_chain_SPY.json").read_text())
    return parse_chain(
        "SPY", raw, datetime.now(UTC), max_expiries=8, strike_window_pct=None, today=date(2026, 9, 22)
    )


def _vix() -> list[tuple[date, float]]:
    raw = json.loads((FX / "cboe_history_VIX.json").read_text())
    s = parse_daily_history("VIX", raw, datetime.now(UTC), None)
    return [(b.ts.astimezone(NY).date(), b.close) for b in s.bars]


def _spx_bars():
    raw = json.loads((FX / "cboe_history_SPX.json").read_text())
    s = parse_daily_history("SPX", raw, datetime.now(UTC), None)
    return [(b.ts.astimezone(NY).date(), b.high, b.low, b.close) for b in s.bars]


# ------------------------------------------------------------------ envelopes
def test_metric_never_carries_value_without_data():
    with pytest.raises(ValidationError):
        Metric(value=1.0, kind=ValueKind.INTERNAL, status=Status.UNAVAILABLE, source="x", method="m")
    with pytest.raises(ValidationError):
        Metric(value=1.0, kind=ValueKind.INTERNAL, status=Status.INSUFFICIENT_HISTORY, source="x", method="m")
    with pytest.raises(ValidationError):
        Metric(value=None, kind=ValueKind.VENDOR, status=Status.OK, source="x", method="m")


# ------------------------------------------------------------------ time conventions
@pytest.mark.parametrize(
    ("local", "expected"),
    [
        ("2026-09-22T23:54:00", "2026-09-22T16:00:00"),  # after close -> that close
        ("2026-09-23T08:00:00", "2026-09-22T16:00:00"),  # pre-open -> previous close
        ("2026-09-23T11:00:00", "2026-09-23T11:00:00"),  # in session -> itself
        ("2026-09-26T12:00:00", "2026-09-25T16:00:00"),  # Saturday -> Friday close
        ("2026-09-28T07:00:00", "2026-09-25T16:00:00"),  # Monday pre-open -> Friday close
    ],
)
def test_pricing_time(local, expected):
    got = pricing_time(datetime.fromisoformat(local).replace(tzinfo=NY))
    assert got == datetime.fromisoformat(expected).replace(tzinfo=NY)


def test_session_date_assigns_pre_open_to_prior_session():
    assert session_date(datetime(2026, 9, 23, 8, 0, tzinfo=NY)) == date(2026, 9, 22)
    assert session_date(datetime(2026, 9, 23, 15, 0, tzinfo=NY)) == date(2026, 9, 23)


# ------------------------------------------------------------------ Black-76
@settings(max_examples=300, deadline=None)
@given(
    f=st.floats(50, 8000),
    moneyness=st.floats(0.85, 1.15),
    days=st.floats(0.5, 120),
    sigma=st.floats(0.05, 1.2),
    right=st.sampled_from(list(OptionRight)),
)
def test_b76_iv_round_trip(f, moneyness, days, sigma, right):
    k, t, d = f * moneyness, days / 365, math.exp(-0.04 * days / 365)
    price = b76_price(right, f, k, t, d, sigma)
    iv = b76_iv(right, price, f, k, t, d)
    if iv is None:  # only when no identifiable time value
        intrinsic = d * max(0.0, (f - k) if right == OptionRight.CALL else (k - f))
        assert price - intrinsic < 1e-6 * f
    else:
        assert abs(iv - sigma) < 1e-4


@settings(max_examples=200, deadline=None)
@given(
    pts=st.lists(
        st.tuples(st.floats(1, 400), st.floats(0.05, 1.0)),
        min_size=2,
        max_size=6,
        unique_by=lambda x: round(x[0], 3),
    ),
    target=st.floats(0.5, 500),
)
def test_constant_maturity_never_extrapolates(pts, target):
    ts = [(d / 365, v) for d, v in pts]
    got = constant_maturity_iv(ts, target / 365)
    lo, hi = min(t for t, _ in ts), max(t for t, _ in ts)
    if not (lo <= target / 365 <= hi):
        assert got is None
    elif got is not None:
        # total variance is interpolated between neighbors: IV within the neighbors' range
        assert min(v for _, v in ts) - 1e-9 <= got <= max(v for _, v in ts) * math.sqrt(hi / lo) + 1e-9


def test_flat_term_structure_interpolates_flat():
    assert constant_maturity_iv([(7 / 365, 0.2), (60 / 365, 0.2)], 30 / 365) == pytest.approx(0.2)
    assert constant_maturity_iv([(7 / 365, 0.2), (20 / 365, 0.2)], 30 / 365) is None


# ------------------------------------------------------------------ real chain (regression guards)
def test_real_spy_chain_surface(chain):
    qt = pricing_time(chain.provenance.as_of)
    assert qt == datetime(2026, 9, 22, 16, 0, tzinfo=NY)
    s = build_slice(chain, date(2026, 9, 24), qt)
    assert s.unavailable_reason is None
    assert s.forward_method in ("parity_ols", "parity_median_d1")
    assert 0.9 < s.discount <= 1.0
    assert abs(s.forward / chain.underlying_price - 1) < 0.002
    # internal IV (Black-76 on the parity forward) agrees with Cboe's per-contract IV
    v, i = atm_iv(s, "vendor"), atm_iv(s, "internal")
    assert abs(v - i) < 0.005
    diffs = [abs(p.vendor_iv - p.internal_iv) for p in s.points if p.vendor_iv and p.internal_iv]
    assert len(diffs) > 30
    assert sorted(diffs)[len(diffs) // 2] < 0.005
    # 25-delta interpolation brackets or declines, never extrapolates
    p25 = iv_at_delta(s, OptionRight.PUT, 0.25, "internal")
    assert p25 is not None and p25 > 0
    assert iv_at_delta(s, OptionRight.PUT, 0.999, "internal") is None


def test_report_labels_every_value(chain):
    now = chain.provenance.as_of + timedelta(minutes=5)
    r = build_report(
        Inputs(
            chain=chain,
            chain_snapshot_id="fixture",
            now=now,
            max_age_seconds=900,
            daily_bars=_spx_bars(),
            iv_series={"atm30_internal": []},
            vendor_iv30=None,
            vix_family={"VIX": _vix()},
        )
    )
    assert not r.stale
    e = next(x for x in r.expiries if x.expiration == date(2026, 9, 24))
    assert e.atm_iv_vendor.kind == ValueKind.VENDOR and e.atm_iv_vendor.status == Status.OK
    assert e.atm_iv_internal.kind == ValueKind.INTERNAL
    assert e.expected_move_1sd.value > 0 and e.range_1sd_low.value < e.forward.value < e.range_1sd_high.value
    assert e.range_16d_put_strike.value < e.forward.value < e.range_16d_call_strike.value
    assert e.vendor_vs_internal_iv.value < 0.005
    # the fixture has 3 expiries (<= 2 days): a 30d constant maturity cannot be interpolated
    assert r.iv30_internal.status == Status.UNAVAILABLE and r.iv30_internal.value is None
    assert "no extrapolation" in r.iv30_internal.note
    # no vendor iv30 stored -> unavailable, not zero
    assert r.iv30_vendor.status == Status.UNAVAILABLE
    # internal IV history empty -> insufficient, with counts
    internal = next(b for b in r.iv_rank if b.series == "atm30_internal")
    assert internal.iv_rank.status == Status.INSUFFICIENT_HISTORY and internal.iv_rank.value is None
    assert internal.observations == 0 and internal.required == 200
    # VIX rank for SPY is a labeled PROXY computed from 252 real VIX closes
    vix = next(b for b in r.iv_rank if b.series.startswith("VIX"))
    assert vix.kind == ValueKind.PROXY and vix.stands_in_for == "SPY 30-day IV"
    assert vix.iv_rank.status == Status.OK and 0 <= vix.iv_rank.value <= 100
    assert vix.iv_rank.kind == ValueKind.PROXY
    # HV: 40 SPX closes support HV10/20/30 but not HV60
    assert r.hv["hv20_cc"].status == Status.OK and r.hv["hv20_cc"].value > 0
    assert r.hv["hv60_cc"].status == Status.UNAVAILABLE
    assert r.hv20_percentile_1y.status == Status.INSUFFICIENT_HISTORY
    # GEX is always an estimate, with its assumptions attached
    assert r.gex_total.kind == ValueKind.ESTIMATE and r.gex_total.note
    assert r.gex_call_wall.value is not None and r.gex_put_wall.value is not None
    # every metric obeys the envelope rules (validated on construction) and names a method
    for m in [e.forward, e.straddle, r.iv30_internal, r.gex_zero_gamma, *r.hv.values()]:
        assert m.method


def test_report_marks_stale_data(chain):
    later = chain.provenance.as_of + timedelta(hours=12)
    r = build_report(Inputs(chain, "fixture", later, 900, [], {}, None, {}))
    assert r.stale
    assert r.spot.status == Status.STALE
    assert all(e.atm_iv_vendor.status in (Status.STALE, Status.UNAVAILABLE) for e in r.expiries)
    assert any("STALE" in n for n in r.notes)


# ------------------------------------------------------------------ IV rank / percentile
def test_iv_rank_on_real_vix_history():
    vix = _vix()
    res = iv_rank_percentile(vix, vix[-1][0])
    assert res.sufficient and res.n == 252
    lo, hi, cur = res.low, res.high, res.current
    assert res.rank == pytest.approx(100 * (cur - lo) / (hi - lo))
    prior = [v for _, v in vix[-252:-1]]
    assert res.percentile == pytest.approx(100 * sum(v < cur for v in prior) / len(prior))
    # no look-ahead: evaluating as of an earlier date ignores later observations
    mid = vix[-100][0]
    early = iv_rank_percentile(vix, mid)
    assert early.current_date == mid and early.window_end == mid
    assert iv_rank_percentile(vix[: len(vix) - 99], mid) == early


def test_iv_rank_insufficient_history_is_explicit():
    res = iv_rank_percentile(
        [(date(2026, 9, 1) + timedelta(days=i), 0.2 + i / 100) for i in range(50)], date(2026, 12, 1)
    )
    assert not res.sufficient and res.rank is None and res.percentile is None and res.n == 50


@settings(max_examples=100, deadline=None)
@given(vals=st.lists(st.floats(0.05, 1.5), min_size=200, max_size=300))
def test_iv_rank_bounds(vals):
    series = [(date(2025, 1, 1) + timedelta(days=i), v) for i, v in enumerate(vals)]
    res = iv_rank_percentile(series, series[-1][0])
    if res.rank is not None:
        assert 0 <= res.rank <= 100
    assert res.percentile is None or 0 <= res.percentile <= 100


# ------------------------------------------------------------------ realized vol
def test_realized_vol_formulas():
    d0 = date(2026, 1, 1)
    flat = [(d0 + timedelta(days=i), 100.0) for i in range(30)]
    assert close_to_close(flat, 20) == 0.0
    alt = [(d0 + timedelta(days=i), 100.0 * (1.01 if i % 2 else 1.0)) for i in range(30)]
    r = math.log(1.01)
    rets = [r if i % 2 else -r for i in range(10, 30)]
    m = sum(rets) / 20
    expected = math.sqrt(sum((x - m) ** 2 for x in rets) / 19 * 252)
    assert close_to_close(alt, 20) == pytest.approx(expected)
    assert close_to_close(flat[:10], 20) is None
    # zero high/low bars are skipped, not imputed
    hl = [(d0 + timedelta(days=i), 101.0, 99.0) for i in range(20)] + [(d0 + timedelta(days=30), 0.0, 0.0)]
    assert parkinson(hl, 20) == pytest.approx(math.sqrt(math.log(101 / 99) ** 2 / (4 * math.log(2)) * 252))
    assert parkinson(hl, 21) is None


# ------------------------------------------------------------------ GEX
def test_gex_sign_convention_on_real_chain(chain):
    qt = pricing_time(chain.provenance.as_of)
    slices = [build_slice(chain, e, qt) for e in chain.expirations()]
    slices = [s for s in slices if s.t > 0]
    g = estimate_gex(slices, chain.underlying_price)
    calls = sum(v for k, v in g.by_strike if k > chain.underlying_price * 1.03)
    puts = sum(v for k, v in g.by_strike if k < chain.underlying_price * 0.97)
    assert calls >= 0 >= puts  # far OTM calls add, far OTM puts subtract (dealer long calls / short puts)
    assert 0 < g.oi_covered <= g.oi_total
    if g.zero_gamma is not None:
        assert abs(g.zero_gamma / chain.underlying_price - 1) <= 0.06


@settings(max_examples=300, deadline=None)
@given(x=st.floats(-12, 12))
def test_fast_normal_matches_scipy(x):
    from scipy.stats import norm

    from tcc.analytics.vol_surface import ncdf, npdf

    assert ncdf(x) == pytest.approx(float(norm.cdf(x)), abs=1e-12)
    assert npdf(x) == pytest.approx(float(norm.pdf(x)), abs=1e-12)
