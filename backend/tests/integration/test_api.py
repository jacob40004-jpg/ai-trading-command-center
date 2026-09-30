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
from tests.route_util import all_routes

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
    fed = [c for c in st["calendar_coverage"] if c["source"] == "federal_reserve"]
    assert fed and fed[0]["event_type"] == "fomc_decision" and fed[0]["covered_through"] == "2026-12-09"
    assert st["account_profile"] == {
        "profile_id": "dev",
        "environment": "development",
        "display_name": "Development profile ($10,000)",
    }
    assert st["autonomy_stage"] == "B_ai_proposals"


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


def test_options_analytics_v2(client):
    r = client.get("/api/options/SPY/analytics")
    assert r.status_code == 200, r.text
    a = r.json()
    assert a["chain_snapshot_id"]
    kinds = {"vendor", "internal", "estimate", "proxy"}
    statuses = {"ok", "stale", "insufficient_history", "unavailable"}

    def metrics(obj):
        if isinstance(obj, dict):
            if {"value", "kind", "status", "method"} <= obj.keys():
                yield obj
            for v in obj.values():
                yield from metrics(v)
        elif isinstance(obj, list):
            for v in obj:
                yield from metrics(v)

    ms = list(metrics(a))
    assert len(ms) > 50
    for m in ms:
        assert m["kind"] in kinds and m["status"] in statuses and m["method"]
        if m["status"] in ("unavailable", "insufficient_history"):
            assert m["value"] is None  # never filled in
        else:
            assert m["value"] is not None
    assert a["gex_total"]["kind"] == "estimate"
    # the fixture chain is 3 days deep: no 30d constant maturity, stated rather than extrapolated
    assert a["iv30_internal"]["status"] == "unavailable"
    assert client.get("/api/options/QQQ/analytics").status_code == 404


def test_macro(client):
    ev = client.get("/api/macro/events", params={"days": 365}).json()
    # no calendar source for CPI yet (bridge not run in this test): reported, not invented
    assert "cpi" in ev["missing_coverage"]
    assert ev["coverage"]["fomc_decision"]["covered"] is True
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
    assert d["policy_id"] == "default" and d["policy_version"] == 2
    assert d["account_environment"] == "development" and d["account_profile_id"] == "dev"
    # CPI/PPI/NFP/PCE have no calendar source in this test -> fail safe, never "no events"
    cov = next(x for x in d["results"] if x["rule_id"] == "calendar_coverage")
    assert cov["outcome"] == "fail"
    assert d["verdict"] == "rejected"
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
    # make sure a row exists: row-level triggers cannot fire on an empty table
    assert client.post("/api/risk/evaluate", json=_spy_pcs(client)).status_code == 200

    async def try_delete() -> str:
        async with client.app.state.ctx.repo.engine.begin() as conn:
            from sqlalchemy import text

            await conn.execute(text("DELETE FROM risk_decisions"))
        return "deleted"

    with pytest.raises(Exception, match="append-only"):
        client.portal.call(try_delete)


def test_policy_version_tamper_detected(client):
    from tcc.db.repository import PolicyVersionConflict

    policy = load_policy(BACKEND.parent / "config/risk_policies/default.v2.yaml")
    tampered = policy.model_copy(update={"max_risk_per_trade_pct": policy.max_risk_per_trade_pct * 5})
    with pytest.raises(PolicyVersionConflict):
        client.portal.call(client.app.state.ctx.repo.register_policy, tampered)


# Every HTTP route the API exposes, reviewed. Adding a route requires adding it here, so an
# execution/command endpoint can never appear unnoticed. No route sends anything to a broker.
APPROVED_ROUTES = {
    ("GET", "/api/health"),
    ("GET", "/api/system/status"),
    ("GET", "/api/system/autonomy"),
    ("GET", "/api/accounts/profiles"),
    ("GET", "/api/market/quotes"),
    ("GET", "/api/market/bars/{symbol}"),
    ("GET", "/api/options/{underlying}/expirations"),
    ("GET", "/api/options/{underlying}/chain"),
    ("GET", "/api/options/{underlying}/term-structure"),
    ("GET", "/api/options/{underlying}/analytics"),
    ("GET", "/api/agents/status"),
    ("POST", "/api/agents/runs"),
    ("GET", "/api/agents/runs"),
    ("GET", "/api/agents/runs/{run_id}"),
    ("POST", "/api/agents/explanations/{decision_id}"),
    ("GET", "/api/macro/events"),
    ("GET", "/api/macro/yields"),
    ("GET", "/api/risk/policy"),
    ("GET", "/api/risk/account"),
    ("POST", "/api/risk/evaluate"),
    ("GET", "/api/risk/decisions"),
    ("GET", "/api/journal/trades"),
    ("GET", "/api/journal/trades/{trade_id}"),
    ("POST", "/api/journal/trades"),
    ("POST", "/api/journal/trades/{trade_id}/close"),
    ("POST", "/api/journal/trades/{trade_id}/annotate"),
    ("GET", "/api/journal/analytics"),
    ("GET", "/api/journal/violations"),
    ("GET", "/api/broker/account"),
    ("GET", "/api/broker/positions"),
    ("GET", "/api/broker/orders"),
    ("GET", "/api/broker/reconciliation"),
    ("POST", "/api/bridge/v1/import_account_snapshot"),
    ("POST", "/api/bridge/v1/import_positions"),
    ("POST", "/api/bridge/v1/import_orders"),
    ("POST", "/api/bridge/v1/import_economic_events"),
    ("GET", "/api/bridge/v1/status"),
}


def test_route_manifest_is_exact(client):
    routes = all_routes(client.app)
    assert len(routes) >= len(APPROVED_ROUTES), "route flattening found too few routes (vacuous test)"
    actual = {
        (m, path)
        for path, methods in routes
        if methods and not path.startswith(("/docs", "/redoc", "/openapi"))
        for m in methods - {"HEAD"}
    }
    assert actual == APPROVED_ROUTES, {
        "unexpected": actual - APPROVED_ROUTES,
        "missing": APPROVED_ROUTES - actual,
    }


def test_no_execution_verbs_in_routes(client):
    import re

    verbs = re.compile(
        r"(^|[/_\-])(place|execute|submit|send|transmit|exercise|cancel|preview|review|buy|sell|"
        r"order_now|trade_now)([/_\-]|$)"
    )
    routes = all_routes(client.app)
    assert len(routes) >= len(APPROVED_ROUTES)  # guard against a vacuous scan
    paths = [p for p, _ in routes]
    assert "/api/risk/evaluate" in paths and "/ws/stream" in paths
    assert not [p for p in paths if verbs.search(p.lower())], paths
    methods = {m for _, ms in routes for m in ms}
    assert not methods & {"PUT", "PATCH", "DELETE"}


def test_websocket_hello(client):
    with client.websocket_connect("/ws/stream") as ws:
        msg = ws.receive_json()
        assert msg["type"] == "hello"
