"""Robinhood mapping, grouping, day P/L and journal lifecycle against REAL connector payloads.

Fixtures: tests/fixtures/robinhood/ (first real sync, 2026-09-23, sanitized; see the README).
The expected figures below are the broker's own numbers (get_realized_pnl,
get_pnl_trade_history, positions) so the tests prove TCC reproduces them.
"""

from __future__ import annotations

import json
import uuid
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest
from pydantic import ValidationError

from tcc.accounts.grouping import group_positions
from tcc.accounts.pnl import DayPnl, DayPnlUnknown, day_pnl
from tcc.accounts.providers import legs_from_rows
from tcc.bridge.mappers import robinhood_account_snapshot, robinhood_orders, robinhood_positions
from tcc.bridge.schemas import AccountSnapshotImport, OrdersImport, PositionLegIn, PositionsImport
from tcc.domain.strategies import STRATEGY_PRICE_EFFECT, StrategyType
from tcc.journal import lifecycle
from tcc.journal.models import JournalTrade, TradeOrigin, TradeStatus
from tcc.journal.sync import (
    IgnoreAction,
    OpenAction,
    ReduceAction,
    ReviewAction,
    ScaleInAction,
    reconcile_order,
)
from tcc.risk.models import AccountEnvironment

FX = Path(__file__).parent.parent / "fixtures" / "robinhood"
NY = ZoneInfo("America/New_York")
ACCOUNT = "000000000"
CAPTURED = datetime.fromisoformat("2026-09-23T15:19:00+00:00")


def load(name: str) -> dict:
    return json.loads((FX / f"{name}.json").read_text())


@pytest.fixture(scope="module")
def snapshot() -> AccountSnapshotImport:
    raw = robinhood_account_snapshot(
        load("portfolio"), load("realized_pnl_week"), account_number=ACCOUNT, captured_at=CAPTURED
    )
    return AccountSnapshotImport.model_validate(raw)


@pytest.fixture(scope="module")
def positions() -> PositionsImport:
    raw = robinhood_positions(
        load("positions"), load("instruments"), load("quotes"), account_number=ACCOUNT, captured_at=CAPTURED
    )
    return PositionsImport.model_validate(raw)


@pytest.fixture(scope="module")
def orders() -> OrdersImport:
    return OrdersImport.model_validate(
        robinhood_orders(load("option_orders"), account_number=ACCOUNT, captured_at=CAPTURED)
    )


def _rows(p: PositionsImport) -> list[dict]:
    return [
        {
            "underlying": leg.underlying,
            "instrument_type": leg.instrument_type,
            "side": leg.side,
            "quantity": leg.quantity,
            "average_open_price": leg.average_open_price_per_share,
            "mark_price": leg.mark_price_per_share,
            "multiplier": leg.multiplier,
            "expiration": leg.expiration,
            "strike": leg.strike,
            "option_right": leg.right,
            "previous_close_price": leg.previous_close_price_per_share,
            "previous_close_date": leg.previous_close_date,
            "intraday_quantity": leg.intraday_quantity,
            "intraday_average_open_price": leg.intraday_average_open_price_per_share,
        }
        for leg in p.legs
    ]


# ------------------------------------------------------------------ account snapshot
def test_account_snapshot_mapping(snapshot):
    assert snapshot.equity == Decimal("1409.4")  # get_portfolio.total_value
    assert snapshot.cash == Decimal("1742.4")
    assert snapshot.buying_power == Decimal("142.4")
    # Robinhood reports no prior-close equity; it is never invented
    assert snapshot.equity_previous_close is None
    # today's bucket of get_realized_pnl (3 closing trades)
    assert snapshot.realized_pnl_today == Decimal("176")
    assert snapshot.realized_pnl_date == date(2026, 9, 23)
    # get_portfolio has no timestamp: as_of is the capture time
    assert snapshot.as_of == CAPTURED
    assert set(snapshot.retrieved_with) == {"get_accounts", "get_portfolio", "get_realized_pnl"}


def test_realized_for_a_day_without_bucket_stays_unknown():
    later = datetime.fromisoformat("2026-09-25T15:00:00+00:00")  # no bucket for 9/25 in the capture
    raw = robinhood_account_snapshot(
        load("portfolio"), load("realized_pnl_week"), account_number=ACCOUNT, captured_at=later
    )
    assert "realized_pnl_today" not in raw


# ------------------------------------------------------------------ positions
def test_positions_mapping(positions):
    legs = {(leg.expiration, leg.strike, leg.right, leg.side): leg for leg in positions.legs}
    assert len(legs) == 6
    short_put = legs[(date(2026, 9, 24), Decimal(765), "put", "short")]
    # average_price "-96.0000" per contract -> 0.96 per share, unsigned
    assert short_put.average_open_price_per_share == Decimal("0.96")
    assert short_put.quantity == 5
    assert short_put.mark_price_per_share == Decimal("0.645")
    assert short_put.previous_close_price_per_share == Decimal("0.34")
    assert short_put.intraday_quantity == 5
    # scaled-in position: 105.6667 per contract -> 1.056667 per share (6 decimals kept)
    long_call = legs[(date(2026, 9, 25), Decimal(775), "call", "long")]
    assert long_call.average_open_price_per_share == Decimal("1.056667")
    assert long_call.intraday_quantity == 0
    assert long_call.intraday_average_open_price_per_share is None
    # as_of is the OLDEST quote time, not the capture time
    assert positions.as_of == datetime.fromisoformat("2026-09-23T15:18:28.518863+00:00")


def test_signed_per_contract_price_is_rejected_by_schema():
    # the pre-sync assumption (divide by 100, keep the sign) would send -0.96: refused
    with pytest.raises(ValidationError):
        PositionLegIn.model_validate(
            {
                "instrument_type": "option",
                "underlying": "SPY",
                "option_root": "SPY",
                "expiration": "2026-09-24",
                "strike": "765",
                "right": "put",
                "side": "short",
                "quantity": "5",
                "average_open_price_per_share": "-0.96",
                "multiplier": 100,
            }
        )


def test_real_positions_group_into_three_credit_spreads(positions):
    grouped = group_positions(legs_from_rows(_rows(positions)))
    by_exp = {g.legs[0].expiration: g for g in grouped}
    assert len(grouped) == 3
    pcs = by_exp[date(2026, 9, 24)]
    assert pcs.strategy_type == StrategyType.PUT_CREDIT_SPREAD
    assert pcs.quantity == 5
    assert pcs.max_loss == Decimal("410.00")  # (1 - 0.18) * 100 * 5
    assert pcs.unrealized_pnl == Decimal("20.00")  # credit 0.18 vs mark 0.645-0.505=0.14
    ccs6 = by_exp[date(2026, 9, 25)]
    assert ccs6.strategy_type == StrategyType.CALL_CREDIT_SPREAD
    assert ccs6.quantity == 6
    assert ccs6.max_loss == Decimal("446.00")  # (1 - 0.256666) * 600, rounded to cents
    ccs5 = by_exp[date(2026, 9, 28)]
    assert ccs5.strategy_type == StrategyType.CALL_CREDIT_SPREAD
    assert ccs5.max_loss == Decimal("375.00")
    assert all(g.defined_risk for g in grouped)


# ------------------------------------------------------------------ day P/L
def test_day_pnl_from_broker_components(snapshot, positions):
    snap = snapshot.model_dump()
    got = day_pnl(snap, _rows(positions), date(2026, 9, 23))
    assert isinstance(got, DayPnl)
    assert got.basis == "components"
    assert got.realized_today == Decimal("176")
    # intraday legs vs their open price, overnight legs vs the official 9/22 close
    assert got.open_change_today == Decimal("178.50")
    assert got.day_pnl == Decimal("354.50")
    assert got.start_of_day_equity == Decimal("1054.90")


@pytest.mark.parametrize(
    ("mutate", "reason"),
    [
        (lambda s, rows: s.update(realized_pnl_today=None, realized_pnl_date=None), "realized"),
        (lambda s, rows: s.update(realized_pnl_date=date(2026, 9, 22)), "realized"),
        (lambda s, rows: rows[4].update(mark_price=None), "no mark"),
        (lambda s, rows: rows[4].update(previous_close_price=None), "prior close"),
        (lambda s, rows: rows[0].update(intraday_quantity=None), "intraday quantity"),
    ],
)
def test_day_pnl_unknown_fails_closed(snapshot, positions, mutate, reason):
    snap, rows = snapshot.model_dump(), _rows(positions)
    mutate(snap, rows)
    got = day_pnl(snap, rows, date(2026, 9, 23))
    assert isinstance(got, DayPnlUnknown)
    assert reason in got.reason


def test_broker_prior_close_used_when_reported(snapshot, positions):
    snap = {**snapshot.model_dump(), "equity_previous_close": Decimal("1000")}
    got = day_pnl(snap, _rows(positions), date(2026, 9, 23))
    assert isinstance(got, DayPnl)
    assert got.basis == "broker_prior_close"
    assert got.day_pnl == Decimal("409.40")


# ------------------------------------------------------------------ orders
def test_orders_mapping(orders):
    assert len(orders.orders) == 38
    by_ref = {o.broker_order_ref: o for o in orders.orders}
    first = orders.orders[0]
    assert first.state == "filled"
    assert first.average_net_fill_price == Decimal("0.18")  # processed_premium 90 / (5 * 100)
    assert first.filled_at is not None and first.filled_at >= first.created_at
    assert first.placed_by == "user"
    assert {leg.position_effect for leg in first.legs} == {"open"}
    # a cancelled order that still filled 1 of 8
    partial = [o for o in by_ref.values() if o.state == "cancelled" and o.processed_quantity > 0]
    assert len(partial) == 1
    assert partial[0].processed_quantity == 1
    assert partial[0].average_net_fill_price == Decimal("0.95")


def _replay(
    orders: OrdersImport,
) -> tuple[dict[uuid.UUID, JournalTrade], list[tuple[datetime, Decimal]], list]:
    """Pure replay of the journal service's reconciliation over the real order history."""
    trades: dict[uuid.UUID, JournalTrade] = {}
    realized: list[tuple[datetime, Decimal]] = []
    notes: list = []
    ordered = sorted(orders.orders, key=lambda o: (o.filled_at or o.updated_at, o.created_at))
    for n, o in enumerate(ordered):
        open_trades = [t for t in trades.values() if t.status == TradeStatus.OPEN]
        a = reconcile_order(o, open_trades)
        if isinstance(a, OpenAction):
            assert a.strategy_type is not None, a.review_reason
            t = JournalTrade(
                trade_id=uuid.UUID(int=n + 1),
                profile_id="robinhood_live",
                environment=AccountEnvironment.LIVE,
                origin=TradeOrigin.BROKER_SYNC,
                status=TradeStatus.OPEN,
                underlying=a.underlying,
                strategy_type=a.strategy_type,
                bias=None,
                quantity=a.quantity,
                price_effect=STRATEGY_PRICE_EFFECT[a.strategy_type],
                entry_price=a.entry_price,
                opened_at=o.filled_at,
                max_loss=None,
                max_profit=None,
                legs=a.legs,
            )
            trades[t.trade_id] = lifecycle.initial(t, a.order_ref)
        elif isinstance(a, ScaleInAction):
            notes.append(("add", a.trade.trade_id, lifecycle.adds_to_loser(a.trade, a.price)))
            trades[a.trade.trade_id] = lifecycle.add(a.trade, a.quantity, a.price, a.at, a.order_ref)
        elif isinstance(a, ReduceAction):
            new, piece = lifecycle.reduce(a.trade, a.quantity, a.exit_price, a.at, a.order_ref)
            trades[new.trade_id] = new
            realized.append((a.at, piece))
        elif isinstance(a, ReviewAction):
            notes.append(("review", a.reason))
        else:
            assert isinstance(a, IgnoreAction)
    return trades, realized, notes


def test_journal_replay_reproduces_broker_realized_pnl_fifo(orders):
    _, realized, notes = _replay(orders)
    assert not [n for n in notes if n[0] == "review"]
    # every closing fill matches get_pnl_trade_history's realized_gain (FIFO lots)
    broker = sorted(
        (Decimal(t["realized_gain"]) for t in load("pnl_trade_history_week")["data"]["trades"]),
    )
    assert sorted(p for _, p in realized) == broker
    # and the daily buckets of get_realized_pnl
    per_day: dict[date, Decimal] = defaultdict(Decimal)
    for at, p in realized:
        per_day[at.astimezone(NY).date()] += p
    assert per_day == {
        date(2026, 9, 21): Decimal("-628"),
        date(2026, 9, 22): Decimal("51"),
        date(2026, 9, 23): Decimal("176"),
    }


def test_journal_replay_open_trades_match_broker_positions(orders, positions):
    trades, _, notes = _replay(orders)
    still_open = sorted(
        (t.expiration, t.remaining, t.entry_price) for t in trades.values() if t.status == TradeStatus.OPEN
    )
    assert still_open == [
        (date(2026, 9, 24), 5, Decimal("0.18")),
        (date(2026, 9, 25), 6, Decimal("0.256667")),  # 5 @ 0.22 (9/21) + 1 @ 0.44 (9/22)
        (date(2026, 9, 28), 5, Decimal("0.25")),
    ]
    grouped = group_positions(legs_from_rows(_rows(positions)))
    assert sorted((g.legs[0].expiration, int(g.quantity)) for g in grouped) == [
        (e, q) for e, q, _ in still_open
    ]
    # Every add in this history was averaging down: three adds (0.40/0.45/0.52 credit vs a 0.20
    # open) to the 9/21 0DTE 770/771 call spread, later closed for -530, and the 9/22 add (0.44
    # vs 0.22) to the 9/25 774/775 call spread.
    adds = [n for n in notes if n[0] == "add"]
    assert len(adds) == 4
    assert all(losing for _, _, losing in adds)


def test_day_pnl_unknown_when_quotes_have_not_rolled_to_today(snapshot, positions):
    """Pre-market (or stale) quotes carry the prior close of the day before: fail closed."""
    snap = {**snapshot.model_dump(), "realized_pnl_date": date(2026, 9, 24)}
    got = day_pnl(snap, _rows(positions), date(2026, 9, 24))
    assert isinstance(got, DayPnlUnknown) and "expected 2026-09-23" in got.reason
