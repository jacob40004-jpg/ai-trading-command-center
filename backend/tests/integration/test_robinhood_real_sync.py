"""The first real Robinhood sync, replayed end-to-end through the real bridge service,
PostgreSQL, journal reconciliation and account provider (fixtures: tests/fixtures/robinhood/).

The service is called with ``now`` pinned to the capture time so the checks stay valid later.
"""

from __future__ import annotations

import json
from datetime import date, datetime, timedelta
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from tcc.accounts.providers import AccountUnavailable, BrokerSnapshotAccountProvider
from tcc.api.app import create_app
from tcc.bridge.mappers import robinhood_account_snapshot, robinhood_orders, robinhood_positions
from tcc.bridge.schemas import ImportKind
from tcc.bridge.service import BridgeRejected
from tcc.journal.models import TradeStatus
from tests.integration.test_api import _reset_db
from tests.integration.test_bridge_journal import SALT, TOKEN, _mock_http, settings

pytestmark = pytest.mark.db

FX = Path(__file__).parent.parent / "fixtures" / "robinhood"
CAPTURED = datetime.fromisoformat("2026-09-23T15:19:00+00:00")
NOW = CAPTURED + timedelta(minutes=1)
ACCT = "RH0TEST7891"  # distinctive stand-in; the real number never enters the repo
PROFILE = "robinhood_live"


def load(name: str) -> dict:
    return json.loads((FX / f"{name}.json").read_text())


@pytest.fixture(scope="module")
def synced(tmp_path_factory):
    try:
        _reset_db()
    except Exception as e:
        pytest.skip(f"test database unavailable: {e}")
    prof = tmp_path_factory.mktemp("profiles")
    (prof / "dev.yaml").write_text(Path("../config/profiles/dev.yaml").read_text())
    (prof / "rh.yaml").write_text(
        "profile:\n  profile_id: robinhood_live\n  display_name: Robinhood (live)\n  environment: live\n"
        "  kind: broker_snapshot\n  broker: robinhood\n  accepts_bridge_sources: [robinhood_via_claude]\n"
        "  expected_account_last4: '7891'\n"
    )
    cfg = settings(profiles_dir=str(prof), bridge_token=TOKEN, account_hash_salt=SALT)
    with _mock_http(), TestClient(create_app(cfg, start_ingestion=False)) as c:
        ctx = c.app.state.ctx
        realized = load("realized_pnl_week")
        realized["data"]["account_number"] = ACCT
        payloads = {
            ImportKind.ACCOUNT_SNAPSHOT: robinhood_account_snapshot(
                load("portfolio"), realized, account_number=ACCT, captured_at=CAPTURED
            ),
            ImportKind.POSITIONS: robinhood_positions(
                load("positions"),
                load("instruments"),
                load("quotes"),
                account_number=ACCT,
                captured_at=CAPTURED,
            ),
            ImportKind.ORDERS: robinhood_orders(
                load("option_orders"), account_number=ACCT, captured_at=CAPTURED
            ),
        }
        receipts = {
            k: c.portal.call(ctx.bridge.ingest, k, json.dumps(v).encode(), TOKEN, NOW)
            for k, v in payloads.items()
        }
        yield c, receipts, payloads


def test_receipts(synced):
    _, receipts, _ = synced
    acct = receipts[ImportKind.ACCOUNT_SNAPSHOT]
    assert acct.environment == "live" and acct.profile_id == PROFILE
    assert acct.account_label == "****7891"
    assert acct.warnings == []  # pinned profile, realized P/L present
    assert receipts[ImportKind.POSITIONS].record_count == 6
    assert receipts[ImportKind.ORDERS].record_count == 38


def test_journal_reconciled_from_real_orders(synced):
    c, _, _ = synced
    j = c.app.state.ctx.journal_repo
    trades = c.portal.call(j.list_trades, PROFILE)
    closed = [t for t in trades if t.status == TradeStatus.CLOSED]
    still_open = [t for t in trades if t.status == TradeStatus.OPEN]
    assert not [t for t in trades if t.status == TradeStatus.NEEDS_REVIEW]
    assert len(still_open) == 3
    assert sum(t.realized_pnl for t in closed) == Decimal("-401")  # get_realized_pnl week total
    assert all(t.environment.value == "live" for t in trades)
    orders = c.portal.call(c.app.state.ctx.bridge_repo.orders, PROFILE, 100)
    status = {o["reconcile_status"] for o in orders}
    assert status <= {"linked", "ignored"}
    assert sum(o["reconcile_status"] == "linked" for o in orders) == 22  # 21 filled + 1 partial fill


def test_averaging_down_findings_recorded(synced):
    c, _, _ = synced
    rows = c.portal.call(c.app.state.ctx.journal_repo.violations, PROFILE)
    avg_down = [r for r in rows if r["rule_id"] == "no_averaging_down" and r["detector"] == "fill_analysis"]
    assert len(avg_down) == 2  # two positions were added to while losing (4 adds in total)


def test_live_account_state_uses_component_day_pnl(synced):
    c, _, _ = synced
    ctx = c.app.state.ctx
    prov = BrokerSnapshotAccountProvider(ctx.profiles[PROFILE].profile, ctx.bridge_repo, ctx.journal_repo)
    state = c.portal.call(prov.get_account_state, NOW)
    assert state.environment.value == "live" and state.profile_id == PROFILE
    assert state.equity == Decimal("1054.90")  # 1409.40 - (176 realized + 178.50 open change)
    assert state.unrealized_pnl_today == Decimal("354.50")
    assert len(state.open_positions) == 3
    assert state.snapshot_as_of == datetime.fromisoformat("2026-09-23T15:18:28.518863+00:00")
    # the next New York day has no realized figure yet: evaluation is refused, not zero-filled
    with pytest.raises(AccountUnavailable, match="P/L is unknown"):
        c.portal.call(prov.get_account_state, NOW + timedelta(days=1))


def test_dev_profile_cannot_receive_the_real_payload(synced):
    c, _, payloads = synced
    body = {**payloads[ImportKind.ACCOUNT_SNAPSHOT], "profile_id": "dev"}
    with pytest.raises(BridgeRejected, match="cannot receive broker imports"):
        c.portal.call(
            c.app.state.ctx.bridge.ingest, ImportKind.ACCOUNT_SNAPSHOT, json.dumps(body).encode(), TOKEN, NOW
        )


def test_other_account_rejected_by_pin(synced):
    c, _, payloads = synced
    body = {**payloads[ImportKind.ACCOUNT_SNAPSHOT], "account_number": "RH0TEST0760"}
    with pytest.raises(BridgeRejected, match="pinned"):
        c.portal.call(
            c.app.state.ctx.bridge.ingest, ImportKind.ACCOUNT_SNAPSHOT, json.dumps(body).encode(), TOKEN, NOW
        )


def test_raw_account_number_never_stored(synced):
    c, _, _ = synced

    async def scan() -> list[str]:
        hits = []
        async with c.app.state.ctx.repo.engine.connect() as conn:
            tables = (
                (
                    await conn.execute(
                        text("SELECT table_name FROM information_schema.tables WHERE table_schema='public'")
                    )
                )
                .scalars()
                .all()
            )
            for t in tables:
                n = (
                    await conn.execute(
                        text(f'SELECT count(*) FROM "{t}" AS r WHERE r::text LIKE :p'), {"p": f"%{ACCT}%"}
                    )
                ).scalar()
                if n:
                    hits.append(t)
        return hits

    assert c.portal.call(scan) == []


def test_calendar_day_matches(synced):
    _, _, payloads = synced
    assert payloads[ImportKind.ACCOUNT_SNAPSHOT]["realized_pnl_date"] == date(2026, 9, 23).isoformat()
