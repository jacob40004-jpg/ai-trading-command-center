"""End-to-end API tests against a real PostgreSQL database.

External HTTP is served from the captured real payloads in tests/fixtures (respx), so the
full path provider -> ingestion -> database -> API -> risk engine is exercised offline.
Requires TCC_TEST_DATABASE_URL (default: local tcc_test database); skipped if unreachable.
"""

from __future__ import annotations

import asyncio
import os
import subprocess
from pathlib import Path

import asyncpg
import httpx
import pytest
import respx
from fastapi.testclient import TestClient

from tcc.api.app import create_app
from tcc.config import Settings
from tcc.risk.policy import load_policy

pytestmark = pytest.mark.db

BACKEND = Path(__file__).resolve().parents[2]
FX = BACKEND / "tests" / "fixtures"
DB_URL = os.environ.get("TCC_TEST_DATABASE_URL", "postgresql+asyncpg://tcc:tcc@127.0.0.1:5432/tcc_test")


def _reset_db() -> None:
    async def go() -> None:
        conn = await asyncpg.connect(DB_URL.replace("+asyncpg", ""))
        try:
            await conn.execute("DROP SCHEMA public CASCADE; CREATE SCHEMA public;")
        finally:
            await conn.close()

    asyncio.run(go())
    env = {**os.environ, "TCC_DATABASE_URL": DB_URL}
    subprocess.run(["alembic", "upgrade", "head"], cwd=BACKEND, env=env, check=True, capture_output=True)


@pytest.fixture(scope="module")
def client():
    try:
        _reset_db()
    except (OSError, asyncpg.PostgresError) as e:
        pytest.skip(f"test database unavailable: {e}")
    settings = Settings(
        database_url=DB_URL,
        quote_symbols=["SPX", "SPY", "VIX"],
        chain_underlyings=["SPY"],
        chain_strike_window_pct=0.03,
    )
    router = respx.mock(assert_all_called=False, assert_all_mocked=True)
    base = "https://cdn.cboe.com/api/global/delayed_quotes"
    for sym in ("SPY", "_SPX", "_VIX"):
        router.get(f"{base}/quotes/{sym}.json").mock(
            return_value=httpx.Response(200, content=(FX / f"cboe_quote_{sym.strip('_')}.json").read_bytes())
        )
    router.get(f"{base}/options/SPY.json").mock(
        return_value=httpx.Response(200, content=(FX / "cboe_chain_SPY.json").read_bytes())
    )
    router.get(url__regex=rf"{base}/charts/historical/.*").mock(
        return_value=httpx.Response(200, content=(FX / "cboe_history_SPX.json").read_bytes())
    )
    router.get(url__regex=rf"{base}/charts/intraday/.*").mock(
        return_value=httpx.Response(200, content=(FX / "cboe_intraday_SPY.json").read_bytes())
    )
    csv = (FX / "fred_DGS10.csv").read_text()
    router.get("https://fred.stlouisfed.org/graph/fredgraph.csv").mock(
        side_effect=lambda req: httpx.Response(200, text=csv.replace("DGS10", req.url.params["id"]))
    )
    router.get("https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm").mock(
        return_value=httpx.Response(200, text=(FX / "fomc_calendar.html").read_text())
    )
    with router, TestClient(create_app(settings, start_ingestion=False)) as c:
        ctx = c.app.state.ctx
        for name, _src, _interval, fn in ctx.ingestion.job_specs():
            c.portal.call(ctx.ingestion.run_job, name, fn)
        yield c


def test_health_and_ingestion_status(client):
    h = client.get("/api/health").json()
    assert h["status"] == "ok" and h["database"] is True
    st = client.get("/api/system/status").json()
    jobs = {j["name"]: j for j in st["ingestion"]}
    for name in (
        "quotes",
        "option_chains",
        "daily_bars",
        "intraday_bars",
        "economic_calendar",
        "treasury_yields",
    ):
        assert jobs[name]["last_error"] is None, (name, jobs[name]["last_error"])
        assert jobs[name]["healthy"], name
    assert st["broker"]["mode"] == "read_only"
    assert st["broker"]["connected"] is False  # not configured in tests
    assert "place_option_order" not in st["broker"]["allowed_tools"]
    assert st["account_source"] == "dev_profile"
    assert st["calendar_coverage"]["fomc_decision"] == "2026-12-09"


def test_quotes_carry_provenance(client):
    qs = {q["symbol"]: q for q in client.get("/api/market/quotes").json()}
    assert set(qs) == {"SPX", "SPY", "VIX"}
    for q in qs.values():
        assert q["provenance"]["source"] == "cboe_delayed"
        assert q["provenance"]["quality"] == "delayed"
        assert q["provenance"]["as_of"]


def test_unchanged_snapshot_not_stored_twice(client):
    ctx = client.app.state.ctx
    before = client.portal.call(ctx.repo.count, "quote_snapshots")
    client.portal.call(ctx.ingestion.run_job, "quotes", ctx.ingestion.refresh_quotes)
    assert client.portal.call(ctx.repo.count, "quote_snapshots") == before


def test_bars(client):
    d = client.get("/api/market/bars/SPX", params={"timeframe": "1d", "days": 3650}).json()
    assert d["source"] == "cboe_delayed" and len(d["bars"]) >= 40
    m = client.get("/api/market/bars/SPY", params={"timeframe": "1m"}).json()
    assert len(m["bars"]) == 30
    assert client.get("/api/market/bars/NOPE").status_code == 404


def test_option_chain_and_term_structure(client):
    exps = client.get("/api/options/SPY/expirations").json()["expirations"]
    assert exps
    ch = client.get("/api/options/SPY/chain", params={"expiration": exps[-1]}).json()
    assert ch["provenance"]["quality"] == "delayed"
    assert ch["rows"] and all("strike" in r for r in ch["rows"])
    assert ch["metrics"] is not None
    ts = client.get("/api/options/SPY/term-structure").json()
    assert isinstance(ts["expiries"], list)
    assert client.get("/api/options/QQQ/chain").status_code == 404  # nothing stored -> 404, not fake data


def test_macro(client):
    ev = client.get("/api/macro/events", params={"days": 365}).json()
    assert "cpi" in ev["missing_coverage"]  # manual calendar ships empty; reported, not invented
    y = client.get("/api/macro/yields", params={"days": 3650}).json()
    assert {s["series_id"] for s in y["series"]} >= {"DGS10", "DGS2"}
    assert all(s["points"] for s in y["series"])


def _spy_pcs(client) -> dict:
    ch = client.get("/api/options/SPY/chain").json()
    strikes = sorted(float(r["strike"]) for r in ch["rows"] if r["put"])
    spot = ch["underlying_price"]
    below = [k for k in strikes if k < spot]
    short, long_ = below[-3], below[-4]
    return {
        "structure": {
            "underlying": "SPY",
            "strategy_type": "put_credit_spread",
            "legs": [
                {"side": "sell", "right": "put", "strike": str(short), "expiration": ch["expiration"]},
                {"side": "buy", "right": "put", "strike": str(long_), "expiration": ch["expiration"]},
            ],
            "quantity": 1,
            "limit_price": "0.25",
        },
        "rationale": "integration test",
        "chain_snapshot_id": ch["snapshot_id"],
    }


def test_risk_evaluation_end_to_end(client):
    body = _spy_pcs(client)
    r = client.post("/api/risk/evaluate", json=body)
    assert r.status_code == 200, r.text
    res = r.json()
    d = res["decision"]
    assert d["verdict"] in ("approved", "rejected")
    assert res["account_source"] == "dev_profile"
    assert res["chain_snapshot_id"] == body["chain_snapshot_id"]
    rules = {x["rule_id"] for x in d["results"]}
    assert {"max_risk_per_trade", "max_daily_loss", "event_blackout", "market_data_fresh"} <= rules
    assert d["policy_id"] == "default" and d["policy_version"] == 1
    recent = client.get("/api/risk/decisions").json()
    assert any(x["decision_id"] == d["decision_id"] for x in recent)


@pytest.mark.parametrize(
    "extra",
    [
        {"approved": True},
        {"verdict": "approved"},
        {"override": True},
        {"account": {"equity": "1e9"}},
        {"now": "2020-01-01T00:00:00Z"},
        {"market": {}},
    ],
)
def test_evaluate_rejects_injected_fields(client, extra):
    body = {**_spy_pcs(client), **extra}
    assert client.post("/api/risk/evaluate", json=body).status_code == 422


def test_structure_level_injection_rejected(client):
    body = _spy_pcs(client)
    body["structure"]["max_loss"] = "1"
    assert client.post("/api/risk/evaluate", json=body).status_code == 422


def test_decision_log_is_append_only(client):
    async def try_delete() -> str:
        async with client.app.state.ctx.repo.engine.begin() as conn:
            from sqlalchemy import text

            await conn.execute(text("DELETE FROM risk_decisions"))
        return "deleted"

    with pytest.raises(Exception, match="append-only"):
        client.portal.call(try_delete)


def test_policy_version_tamper_detected(client):
    from tcc.db.repository import PolicyVersionConflict

    policy = load_policy(BACKEND.parent / "config/risk_policies/default.v1.yaml")
    tampered = policy.model_copy(update={"max_risk_per_trade_pct": policy.max_risk_per_trade_pct * 5})
    with pytest.raises(PolicyVersionConflict):
        client.portal.call(client.app.state.ctx.repo.register_policy, tampered)


def test_no_execution_routes(client):
    paths = [getattr(r, "path", "") for r in client.app.routes]
    banned = ("order", "execute", "place", "trade", "exercise", "cancel", "broker/call")
    assert not [p for p in paths for b in banned if b in p.lower()], paths
    methods = {m for r in client.app.routes for m in (getattr(r, "methods", None) or [])}
    assert not methods & {"PUT", "PATCH", "DELETE"}


def test_websocket_hello(client):
    with client.websocket_connect("/ws/stream") as ws:
        msg = ws.receive_json()
        assert msg["type"] == "hello"
