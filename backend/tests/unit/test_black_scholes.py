import math

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from tcc.analytics.black_scholes import bsm_greeks, bsm_price, implied_vol
from tcc.domain.options import OptionRight

C, P = OptionRight.CALL, OptionRight.PUT


def test_textbook_value():
    # Hull, Options Futures & Other Derivatives: S=42, K=40, r=10%, sigma=20%, T=0.5 -> c=4.76, p=0.81
    assert bsm_price(C, 42, 40, 0.5, 0.10, 0.0, 0.20) == pytest.approx(4.7594, abs=1e-3)
    assert bsm_price(P, 42, 40, 0.5, 0.10, 0.0, 0.20) == pytest.approx(0.8086, abs=1e-3)


@settings(max_examples=200, deadline=None)
@given(
    s=st.floats(50, 8000),
    k_ratio=st.floats(0.7, 1.3),
    t=st.floats(1 / 365 / 24, 2.0),
    r=st.floats(0, 0.08),
    q=st.floats(0, 0.04),
    sigma=st.floats(0.05, 1.5),
)
def test_put_call_parity(s, k_ratio, t, r, q, sigma):
    k = s * k_ratio
    c = bsm_price(C, s, k, t, r, q, sigma)
    p = bsm_price(P, s, k, t, r, q, sigma)
    assert c - p == pytest.approx(s * math.exp(-q * t) - k * math.exp(-r * t), rel=1e-7, abs=1e-6 * s)


@settings(max_examples=200, deadline=None)
@given(
    s=st.floats(100, 8000),
    k_ratio=st.floats(0.85, 1.15),
    t=st.floats(1 / 365, 1.0),
    sigma=st.floats(0.08, 0.9),
    right=st.sampled_from([C, P]),
)
def test_implied_vol_roundtrip(s, k_ratio, t, sigma, right):
    k = s * k_ratio
    price = bsm_price(right, s, k, t, 0.04, 0.013, sigma)
    # options with (numerically) no vol sensitivity carry no recoverable vol information
    if price < 1e-6 * s or bsm_greeks(right, s, k, t, 0.04, 0.013, sigma).vega < 1e-3:
        return
    iv = implied_vol(right, price, s, k, t, 0.04, 0.013)
    assert iv is not None
    assert iv == pytest.approx(sigma, abs=1e-4)


def test_greeks_against_finite_differences():
    s, k, t, r, q, v = 6600.0, 6580.0, 3 / 365, 0.04, 0.013, 0.14
    g = bsm_greeks(P, s, k, t, r, q, v)
    h = 0.01
    fd_delta = (bsm_price(P, s + h, k, t, r, q, v) - bsm_price(P, s - h, k, t, r, q, v)) / (2 * h)
    fd_gamma = bsm_price(P, s + 1, k, t, r, q, v) - 2 * g.price + bsm_price(P, s - 1, k, t, r, q, v)
    fd_vega = (bsm_price(P, s, k, t, r, q, v + 0.001) - bsm_price(P, s, k, t, r, q, v - 0.001)) / 0.002 / 100
    dt = 1e-6
    fd_theta = (bsm_price(P, s, k, t - dt, r, q, v) - g.price) / dt / 365
    assert g.delta == pytest.approx(fd_delta, rel=1e-4)
    assert g.gamma == pytest.approx(fd_gamma, rel=1e-3)
    assert g.vega == pytest.approx(fd_vega, rel=1e-4)
    assert g.theta == pytest.approx(fd_theta, rel=1e-3)
    assert -1 < g.delta < 0


def test_iv_outside_bounds_is_none():
    assert implied_vol(C, 0.0, 100, 100, 0.1, 0.0, 0.0) is None
    assert implied_vol(C, 150.0, 100, 100, 0.1, 0.0, 0.0) is None  # above max possible
