import json
from datetime import UTC, date, datetime
from pathlib import Path

import httpx
import pytest
import respx
from pydantic import SecretStr

from tcc.accounts.profiles import load_profile_file
from tcc.accounts.providers import StaticProfileAccountProvider
from tcc.analytics.chain_metrics import term_structure
from tcc.domain.calendar import EventType
from tcc.domain.market import InstrumentType, Timeframe
from tcc.domain.options import ExerciseStyle, OptionRight, Settlement, parse_occ_symbol
from tcc.domain.provenance import DataQuality
from tcc.providers.alpha_vantage import AlphaVantageProvider, parse_global_quote
from tcc.providers.base import ProviderError
from tcc.providers.cboe import (
    CboeDelayedProvider,
    parse_chain,
    parse_daily_history,
    parse_intraday,
    parse_quote,
)
from tcc.providers.fed_calendar import fomc_events, parse_fomc_html
from tcc.providers.fred import parse_fred_csv
from tcc.providers.local_files import ManualCalendarProvider

FX = Path(__file__).resolve().parents[1] / "fixtures"
ROOT = Path(__file__).resolve().parents[3]
NOW = datetime(2026, 9, 23, 11, 30, tzinfo=UTC)


def load(name: str):
    return json.loads((FX / name).read_text())


def test_occ_parsing():
    c = parse_occ_symbol("SPXW260923P06600000")
    assert c.underlying == "SPX" and c.root == "SPXW"
    assert c.expiration == date(2026, 9, 23) and str(c.strike) == "6600"
    assert c.right == OptionRight.PUT and c.exercise_style == ExerciseStyle.EUROPEAN
    assert c.settlement == Settlement.PM
    assert parse_occ_symbol("SPX261016C06700000").settlement == Settlement.AM
    spy = parse_occ_symbol("SPY260923C00772500")
    assert str(spy.strike) == "772.5" and spy.exercise_style == ExerciseStyle.AMERICAN


def test_cboe_quotes():
    vix = parse_quote("VIX", load("cboe_quote_VIX.json"), NOW)
    assert vix.instrument_type == InstrumentType.INDEX
    assert vix.last and vix.last > 0
    assert vix.bid is None  # 0 in feed means "no value" for indexes
    assert vix.provenance.quality == DataQuality.DELAYED
    assert vix.provenance.as_of is not None and vix.provenance.as_of.tzinfo is not None
    assert vix.last_trade_at is not None and vix.last_trade_at.utcoffset() is not None
    spy = parse_quote("SPY", load("cboe_quote_SPY.json"), NOW)
    assert spy.bid and spy.ask and spy.bid <= spy.ask


def test_cboe_chain_parsing_and_filters():
    payload = load("cboe_chain_SPY.json")
    chain = parse_chain("SPY", payload, NOW, max_expiries=8, strike_window_pct=0.02, today=date(2026, 9, 23))
    spot = chain.underlying_price
    assert chain.quotes
    assert all(q.contract.expiration >= date(2026, 9, 23) for q in chain.quotes), "expired contracts dropped"
    assert all(abs(float(q.contract.strike) - spot) <= spot * 0.02 for q in chain.quotes)
    one = parse_chain("SPY", payload, NOW, max_expiries=1, strike_window_pct=None, today=date(2026, 9, 23))
    assert len(one.expirations()) == 1
    ivs = [q.iv for q in chain.quotes if q.iv]
    assert ivs and all(0 < v < 5 for v in ivs)


def test_chain_metrics_on_real_snapshot():
    chain = parse_chain(
        "SPY",
        load("cboe_chain_SPY.json"),
        NOW,
        max_expiries=8,
        strike_window_pct=None,
        today=date(2026, 9, 23),
    )
    ts = term_structure(chain, NOW)
    assert ts
    first = ts[0]
    assert abs(first.atm_strike - chain.underlying_price) <= 1.0
    assert first.expected_move_straddle is None or first.expected_move_straddle > 0
    assert first.atm_iv is None or 0 < first.atm_iv < 2


def test_cboe_history_and_intraday():
    hist = parse_daily_history("SPX", load("cboe_history_SPX.json"), NOW, start=None)
    assert hist.timeframe == Timeframe.D1 and len(hist.bars) == 43
    assert hist.bars[0].open is None  # 1975 rows have open=0 -> unknown, not zero
    assert hist.provenance.quality == DataQuality.END_OF_DAY
    recent = parse_daily_history("SPX", load("cboe_history_SPX.json"), NOW, start=date(2026, 1, 1))
    assert len(recent.bars) == 40
    # ETF history feeds send a time-only timestamp and numeric fields; as_of comes from the last bar
    etf = {
        "timestamp": "11:18:39",
        "symbol": "SPY",
        "data": [
            {
                "date": "2026-09-21",
                "volume": 48689091,
                "open": 766.39,
                "high": 774.89,
                "low": 766.03,
                "close": 773.5,
            }
        ],
    }
    spy = parse_daily_history("SPY", etf, NOW, start=None)
    assert spy.provenance.as_of == spy.bars[-1].ts
    assert spy.bars[-1].volume == 48689091
    intra = parse_intraday("SPY", load("cboe_intraday_SPY.json"), NOW)
    assert len(intra.bars) == 30 and intra.bars[0].ts.hour == 9


def test_cboe_malformed_payload_raises():
    with pytest.raises(ProviderError):
        parse_quote("SPY", {"data": {}}, NOW)
    with pytest.raises(ProviderError):
        parse_chain(
            "SPY", {"data": {"options": []}}, NOW, max_expiries=1, strike_window_pct=None, today=NOW.date()
        )


@respx.mock
async def test_cboe_http_error_surfaces():
    respx.get(url__regex=r"https://cdn\.cboe\.com/.*").mock(return_value=httpx.Response(503))
    async with httpx.AsyncClient() as client:
        with pytest.raises(ProviderError, match="503"):
            await CboeDelayedProvider(client).get_quotes(["SPY"])


def test_fred_csv():
    s = parse_fred_csv("DGS10", (FX / "fred_DGS10.csv").read_text(), NOW)
    assert s.points and all(0 < p.value < 20 for p in s.points)
    assert s.provenance.quality == DataQuality.END_OF_DAY
    with pytest.raises(ProviderError):
        parse_fred_csv("DGS2", (FX / "fred_DGS10.csv").read_text(), NOW)


def test_fomc_calendar():
    meetings = parse_fomc_html((FX / "fomc_calendar.html").read_text())
    days = [d for d, _ in meetings]
    assert date(2026, 1, 28) in days and date(2026, 9, 16) in days and date(2026, 12, 9) in days
    assert date(2025, 8, 22) not in days  # notation vote is not a scheduled meeting
    events = fomc_events(meetings)
    assert all(e.event_type == EventType.FOMC_DECISION and e.scheduled_at.hour == 14 for e in events)
    with pytest.raises(ProviderError):
        parse_fomc_html("<html>layout changed</html>")


async def test_manual_calendar_and_coverage(tmp_path):
    f = tmp_path / "cal.yaml"
    f.write_text(
        "covers:\n  - event_type: cpi\n    through: 2026-12-31\n"
        "events:\n  - event_type: cpi\n    name: CPI test\n    scheduled_at: '2026-10-14T08:30:00'\n"
    )
    r = await ManualCalendarProvider(f).get_events(date(2026, 10, 1), date(2026, 10, 31))
    assert r.covered_types == [EventType.CPI]
    assert r.events[0].scheduled_at.utcoffset() is not None
    # coverage not declared past window end -> not covered
    r2 = await ManualCalendarProvider(f).get_events(date(2026, 12, 1), date(2027, 1, 31))
    assert r2.covered_types == []
    shipped = await ManualCalendarProvider(ROOT / "config/calendars/manual_events.yaml").get_events(
        date(2026, 1, 1), date(2026, 12, 31)
    )
    assert shipped.events == [] and shipped.covered_types == []  # nothing invented


async def test_dev_profile_is_labelled():
    pf = load_profile_file(ROOT / "config/profiles/dev.yaml")
    acct = await StaticProfileAccountProvider(pf).get_account_state(NOW)
    assert acct.source == "dev_profile"
    assert acct.environment.value == "development" and acct.snapshot_as_of is None
    assert str(acct.equity) == "10000.00"


def test_alpha_vantage_parsing():
    payload = {
        "Global Quote": {
            "01. symbol": "SPY",
            "05. price": "773.38",
            "10. change percent": "-0.0155%",
            "07. latest trading day": "2026-09-22",
        }
    }
    q = parse_global_quote("SPY", payload, NOW, realtime=False)
    assert q.last == 773.38 and q.change_pct == -0.0155 and q.provenance.quality == DataQuality.DELAYED
    with pytest.raises(ProviderError, match="rate"):
        parse_global_quote("SPY", {"Note": "rate limit"}, NOW, realtime=False)


@respx.mock
async def test_alpha_vantage_error_never_leaks_key():
    respx.get("https://www.alphavantage.co/query").mock(return_value=httpx.Response(500))
    async with httpx.AsyncClient() as client:
        p = AlphaVantageProvider(client, SecretStr("SUPERSECRETKEY"))
        with pytest.raises(ProviderError) as e:
            await p.get_quotes(["SPY"])
    assert "SUPERSECRETKEY" not in str(e.value)
    assert e.value.__cause__ is None


def test_chain_expiries_judged_by_data_time_not_wall_clock():
    """A stored snapshot keeps the expiries that were live at its as-of time, whatever today is
    (staleness is a separate, as_of-based check). Regression: tests broke when the clock moved."""
    payload = load("cboe_chain_SPY.json")
    later = parse_chain("SPY", payload, NOW, max_expiries=8, strike_window_pct=None, today=date(2030, 1, 1))
    assert later.expirations() and min(later.expirations()) == date(2026, 9, 23)
