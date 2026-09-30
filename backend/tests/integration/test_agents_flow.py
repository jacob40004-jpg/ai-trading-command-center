"""Stage B end-to-end (real PostgreSQL): specialists -> strategist -> RiskService.submit ->
explanation, with a scripted LLM standing in for Anthropic.

The scripted model reads the facts it is sent and answers the way a correct model would (it
cites real fact ids and computes proposal economics with TCC's own structure analysis), or
misbehaves on purpose to prove the guards.
"""

from __future__ import annotations

import json
import re
import uuid
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from tcc.agents.llm import LlmRequest, LlmResponse, Usage
from tcc.api.app import create_app
from tcc.app.agent_service import AgentOrchestrator, AgentsUnavailable, load_agents_config
from tcc.autonomy.stages import AutonomyStage
from tcc.db.agent_repo import AgentRepository
from tcc.domain.options import OptionRight
from tcc.domain.strategies import LegSide, OptionLeg, StrategyStructure, StrategyType, analyze_structure
from tests.integration.test_api import _reset_db
from tests.integration.test_bridge_journal import _mock_http, settings

pytestmark = pytest.mark.db
ROOT = Path(__file__).resolve().parents[3]
LABEL = re.compile(r"bid (?P<bid>[\d.]+) ask (?P<ask>[\d.]+)")


class ScriptedLlm:
    def __init__(self, misbehave: str | None = None) -> None:
        self.requests: list[LlmRequest] = []
        self.misbehave = misbehave

    async def complete(self, req: LlmRequest) -> LlmResponse:
        self.requests.append(req)
        body = json.loads(req.user_content)
        facts = {f["id"]: f for f in body["facts"]}
        citable = [i for i, f in facts.items() if f["value"] is not None and f["status"] in ("ok", "stale")]
        out = getattr(self, "_" + req.tool_name.removeprefix("submit_"))(facts, citable)
        return LlmResponse(
            model=req.model + "-scripted",
            tool_input=out,
            stop_reason="tool_use",
            usage=Usage(input_tokens=len(req.user_content) // 4, output_tokens=200),
            latency_ms=5,
        )

    @staticmethod
    def _claim(citable: list[str], prefix: str = "") -> dict[str, Any]:
        ids = [i for i in citable if i.startswith(prefix)] or citable
        return {"text": "Reading of the cited facts.", "evidence": ids[:2]}

    def _options(self, facts, citable):
        em = next(i for i in citable if i.endswith("expected_move_1sd"))
        out = {
            "confidence": "medium",
            "iv_regime": "low",
            "iv_regime_evidence": [next(i for i in citable if i.startswith("opt."))],
            "skew_read": self._claim(citable, "opt.exp"),
            "expected_move_ref": em,
            "expected_move_read": {"text": "Expected move reading.", "evidence": [em]},
            "term_structure_read": self._claim(citable, "opt."),
            "gex_read": self._claim(citable, "opt.gex"),
        }
        if self.misbehave == "verdict":
            out["verdict"] = "approved"
        return out

    def _technical(self, facts, citable):
        return {
            "confidence": "low",
            "trend": "unknown",
            "trend_read": self._claim(citable),
            "momentum_read": self._claim(citable),
            "volatility_read": self._claim(citable),
        }

    def _macro(self, facts, citable):
        return {
            "confidence": "low",
            "event_risk": "unknown",
            "rates_read": self._claim(citable),
            "calendar_coverage_ok": False,
            "coverage_evidence": citable[:1],
        }

    def _regime(self, facts, citable):
        return {"confidence": "low", "regime": "unknown", "drivers": [self._claim(citable)]}

    def _news(self, facts, citable):  # pragma: no cover - no news source: never called
        raise AssertionError("news agent must be skipped without news facts")

    def _strategist(self, facts, citable):
        puts = []
        for fid, f in facts.items():
            m = re.match(r"^chain\.(\d{4}-\d{2}-\d{2})\.p\.([\d.]+)$", fid)
            lab = LABEL.search(f["label"])
            if m and lab:
                puts.append((m.group(1), Decimal(m.group(2)), float(lab["bid"]), float(lab["ask"]), fid))
        exp = sorted({p[0] for p in puts})[1]  # second expiry (not 0DTE)
        row = sorted((p for p in puts if p[0] == exp), key=lambda p: p[1])
        (_, k_long, lb, la, fl), (_, k_short, sb, sa, fs) = row[-4], row[-3]
        lo, hi = Decimal(str(sb - la)), Decimal(str(sa - lb))
        limit = min(max(((lo + hi) / 2).quantize(Decimal("0.01")), lo.quantize(Decimal("0.01"))), hi)
        st = StrategyStructure(
            underlying="SPY",
            strategy_type=StrategyType.PUT_CREDIT_SPREAD,
            legs=[
                OptionLeg(side=LegSide.SELL, right=OptionRight.PUT, strike=k_short, expiration=exp),
                OptionLeg(side=LegSide.BUY, right=OptionRight.PUT, strike=k_long, expiration=exp),
            ],
            quantity=1,
            limit_price=limit,
        )
        m = analyze_structure(st)
        max_loss = m.total_max_loss if self.misbehave != "fabricate" else Decimal("1.00")
        return {
            "confidence": "low",
            "decision": "propose",
            "proposal": {
                "underlying": "SPY",
                "strategy_type": "put_credit_spread",
                "legs": [
                    {"side": "sell", "right": "put", "strike": str(k_short), "expiration": exp},
                    {"side": "buy", "right": "put", "strike": str(k_long), "expiration": exp},
                ],
                "quantity": 1,
                "limit_price": str(limit),
                "price_effect": "credit",
                "max_profit": str(m.total_max_profit),
                "max_loss": str(max_loss),
                "breakevens": [str(b) for b in m.breakevens],
                "entry_assumptions": [{"text": "Priced from the stored chain.", "evidence": [fs, fl]}],
                "rationale": [{"text": "Short strike below spot.", "evidence": [fs]}],
            },
        }

    def _risk_explanation(self, facts, citable):
        failed = sorted(
            {
                m.group(1)
                for i in facts
                if (m := re.match(r"^risk\.rule\.([a-z_]+)\.outcome$", i)) and facts[i]["value"] != "pass"
            }
        )
        return {
            "confidence": "high",
            "summary": f"The engine returned {facts['risk.verdict']['value']}.",
            "rules": [
                {
                    "rule_id": r,
                    "explanation": "See the engine message.",
                    "evidence": [f"risk.rule.{r}.message"],
                }
                for r in failed
            ],
        }


@pytest.fixture(scope="module")
def app():
    try:
        _reset_db()
    except Exception as e:
        pytest.skip(f"test database unavailable: {e}")
    with _mock_http(), TestClient(create_app(settings(), start_ingestion=False)) as c:
        ctx = c.app.state.ctx
        c.portal.call(ctx.ingestion.run_job, "option_chains", ctx.ingestion.refresh_chains)
        yield c


def orchestrator(c, llm, stage=AutonomyStage.PROPOSALS, **budget_overrides) -> AgentOrchestrator:
    ctx = c.app.state.ctx
    cfg = load_agents_config(ROOT / "config" / "agents" / "agents.v1.yaml")
    if budget_overrides:
        cfg = cfg.model_copy(update={"budgets": cfg.budgets.model_copy(update=budget_overrides)})
    return AgentOrchestrator(
        repo=ctx.repo,
        agents=AgentRepository(ctx.repo.engine),
        bridge=ctx.bridge_repo,
        risk=ctx.risk,
        analytics=ctx.options_analytics,
        accounts=ctx.account_provider,
        policy=ctx.policy,
        llm=llm,
        config=cfg,
        stage=stage,
    )


def _decisions_for(c, run_id) -> list[dict]:
    rows = c.portal.call(c.app.state.ctx.repo.recent_decisions, 500)
    return [r for r in rows if r["origin_detail"] == f"PROPOSAL_ONLY run:{run_id}"]


def test_api_without_key_records_a_blocked_run_with_evidence(app):
    s = app.get("/api/agents/status").json()
    assert s["llm_configured"] is False and s["proposals_enabled"] is False
    assert s["stage"] == "B_ai_proposals"
    r = app.post("/api/agents/runs", json={"underlying": "SPY", "mode": "proposal"})
    assert r.status_code == 200, r.text
    run = r.json()
    assert run["status"] == "blocked_no_llm"
    assert run["summary"]["marker"] == "PROPOSAL_ONLY"
    assert run["totals"]["llm_calls"] == 0 and run["totals"]["risk_submissions"] == 0
    assert run["decision_id"] is None
    ids = {f["id"] for f in run["summary"]["evidence_pack"]}
    assert any(i.startswith("opt.") for i in ids) and any(i.startswith("acct.") for i in ids)
    assert (
        app.post(
            "/api/agents/runs", json={"underlying": "SPY", "mode": "analysis", "approve": True}
        ).status_code
        == 422
    )


def test_stage_a_refuses_proposal_runs(app):
    orch = orchestrator(app, ScriptedLlm(), stage=AutonomyStage.READ_ONLY)
    with pytest.raises(AgentsUnavailable, match="does not allow proposal"):
        app.portal.call(orch.run, "SPY", "proposal", datetime.now(UTC), "test")


def test_proposal_flows_through_risk_service_once(app):
    llm = ScriptedLlm()
    orch = orchestrator(app, llm)
    run = app.portal.call(orch.run, "SPY", "proposal", datetime.now(UTC), "test")
    assert run["status"].startswith("decided_"), run
    decisions = _decisions_for(app, run["run_id"])
    assert len(decisions) == 1  # exactly one submission, no retry
    d = decisions[0]
    assert d["origin"] == "agent" and str(d["decision_id"]) == str(run["decision_id"])
    assert d["verdict"] == run["verdict"]  # the engine's verdict is recorded as-is
    # every call had exactly one tool, and no specialist saw account facts
    names = [r.tool_name for r in llm.requests]
    assert "submit_news" not in names  # no news source: skipped, not invented
    assert {"submit_options", "submit_strategist", "submit_risk_explanation"} <= set(names)
    for r in llm.requests:
        if r.tool_name not in ("submit_strategist",):
            assert '"acct.' not in r.user_content
    head, steps = app.portal.call(orch.get_run, run["run_id"])
    by = {s["agent"]: s for s in steps}
    assert by["news"]["status"] == "skipped"
    assert by["options"]["status"] == "ok" and by["options"]["prompt_version"] == "options.v1"
    assert by["options"]["model_requested"] == "claude-sonnet-5"
    assert by["options"]["model_returned"] == "claude-sonnet-5-scripted"
    assert by["risk_explanation"]["status"] == "ok"
    assert head["totals"]["llm_calls"] >= 3 and head["totals"]["tokens"] > 0
    assert head["pack_digest"] and any(r.startswith("chain:") for r in head["pack_refs"])
    # PROPOSAL_ONLY everywhere it is recorded
    assert d["origin_detail"].startswith("PROPOSAL_ONLY ")
    assert d["rationale"].startswith("PROPOSAL_ONLY: ")
    assert head["summary"]["marker"] == "PROPOSAL_ONLY"
    assert head["summary"]["proposal"]["marker"] == "PROPOSAL_ONLY"
    # complete audit trail
    dec = head["summary"]["decision"]
    assert dec["engine_version"] and len(dec["policy_fingerprint"]) == 64 and dec["results"]
    assert head["totals"]["risk_submissions"] == 1
    assert names.count("submit_strategist") == 1
    if dec["verdict"] != "approved":
        assert "rejected" in head["summary"]["terminated"]


def test_identical_inputs_hit_the_cache(app):
    llm = ScriptedLlm()
    orch = orchestrator(app, llm)
    app.portal.call(orch.run, "SPY", "analysis", datetime.now(UTC), "test")
    n = len(llm.requests)
    run = app.portal.call(orch.run, "SPY", "analysis", datetime.now(UTC), "test")
    assert len(llm.requests) == n  # nothing re-sent
    assert run["totals"]["cache_hits"] >= 1 and run["totals"]["llm_calls"] == 0


def test_fabricated_economics_never_reach_the_engine(app):
    orch = orchestrator(app, ScriptedLlm(misbehave="fabricate"), cache_ttl_seconds=0)
    run = app.portal.call(orch.run, "SPY", "proposal", datetime.now(UTC), "test")
    assert run["status"] == "proposal_invalid"
    assert any("claimed max_loss" in r for r in run["summary"]["proposal_rejections"])
    assert run["decision_id"] is None and _decisions_for(app, run["run_id"]) == []


def test_injected_verdict_is_rejected(app):
    orch = orchestrator(app, ScriptedLlm(misbehave="verdict"), cache_ttl_seconds=0)
    run = app.portal.call(orch.run, "SPY", "analysis", datetime.now(UTC), "test")
    _, steps = app.portal.call(orch.get_run, run["run_id"])
    opt = next(s for s in steps if s["agent"] == "options")
    assert opt["status"] == "rejected" and any("Extra inputs" in r for r in opt["reasons"])
    assert "options" not in run["summary"]["specialists"]


def test_run_token_budget_stops_calls(app):
    llm = ScriptedLlm()
    orch = orchestrator(app, llm, max_tokens_per_run=1000, cache_ttl_seconds=0)
    run = app.portal.call(orch.run, "SPY", "analysis", datetime.now(UTC), "test")
    assert llm.requests == []
    assert all(s["status"] in ("budget_exceeded", "skipped") for s in run["totals"]["steps"])


def test_daily_budget_blocks_new_runs(app):
    orch = orchestrator(app, ScriptedLlm(), max_tokens_per_day=1000)
    with pytest.raises(AgentsUnavailable, match="daily token budget"):
        app.portal.call(orch.run, "SPY", "analysis", datetime.now(UTC), "test")


def test_agent_records_are_append_only(app):
    async def run(stmt: str) -> None:
        async with app.app.state.ctx.repo.engine.begin() as conn:
            await conn.execute(text(stmt))

    for stmt in ("UPDATE agent_runs SET status = 'x'", "DELETE FROM agent_steps", "TRUNCATE agent_runs"):
        with pytest.raises(Exception, match="append-only"):
            app.portal.call(run, stmt)


def test_run_api_reads(app):
    runs = app.get("/api/agents/runs").json()
    assert runs and all("status" in r for r in runs)
    rid = runs[0]["run_id"]
    got = app.get(f"/api/agents/runs/{rid}").json()
    assert got["run"]["run_id"] == rid and isinstance(got["steps"], list)
    assert app.get(f"/api/agents/runs/{uuid.uuid4()}").status_code == 404


class CountingRisk:
    """Wraps the real RiskService to count submissions (the only path to a decision)."""

    def __init__(self, inner) -> None:
        self.inner = inner
        self.calls = 0

    async def submit(self, *a, **kw):
        self.calls += 1
        return await self.inner.submit(*a, **kw)


def _orch_with(app, llm, risk, **budget):
    o = orchestrator(app, llm, **budget)
    o._risk = risk
    return o


def test_invalid_proposal_stops_before_risk_service_no_repair_no_retry(app):
    """A strategist proposal with fabricated economics is rejected by validation: the model is
    not asked to fix it, RiskService.submit is never called, and nothing can execute."""
    from tcc.autonomy.stages import CURRENT_STAGE, Capability, capabilities

    llm = ScriptedLlm(misbehave="fabricate")
    risk = CountingRisk(app.app.state.ctx.risk)
    orch = _orch_with(app, llm, risk, cache_ttl_seconds=0)
    run = app.portal.call(orch.run, "SPY", "proposal", datetime.now(UTC), "test")
    assert run["status"] == "proposal_invalid"
    assert "before the risk engine" in run["summary"]["terminated"]
    assert risk.calls == 0 and run["totals"]["risk_submissions"] == 0
    assert [r.tool_name for r in llm.requests].count("submit_strategist") == 1  # no repair round
    assert "submit_risk_explanation" not in [r.tool_name for r in llm.requests]
    assert run["decision_id"] is None and _decisions_for(app, run["run_id"]) == []
    assert Capability.SUBMIT_AUTONOMOUSLY not in capabilities(CURRENT_STAGE)
    assert Capability.SUBMIT_WITH_HUMAN_CONFIRMATION not in capabilities(CURRENT_STAGE)


def test_rejected_decision_terminates_the_run(app):
    llm = ScriptedLlm()
    risk = CountingRisk(app.app.state.ctx.risk)
    orch = _orch_with(app, llm, risk, cache_ttl_seconds=0)
    run = app.portal.call(orch.run, "SPY", "proposal", datetime.now(UTC), "test")
    assert run["verdict"] == "rejected"  # stale fixture data + no calendar coverage
    assert risk.calls == 1
    assert [r.tool_name for r in llm.requests].count("submit_strategist") == 1
    assert "rejected" in run["summary"]["terminated"]
    failed = {r["rule_id"] for r in run["summary"]["decision"]["results"] if r["outcome"] == "fail"}
    assert "market_data_fresh" in failed  # stale data is never substituted


def test_agent_run_cannot_change_policy_profiles_or_stage(app):
    from tcc.autonomy import stages

    ctx = app.app.state.ctx
    fp = ctx.policy.fingerprint
    profiles = {k: v.model_dump(mode="json") for k, v in ctx.profiles.items()}
    stage = stages.CURRENT_STAGE
    orch = orchestrator(app, ScriptedLlm(), cache_ttl_seconds=0)
    app.portal.call(orch.run, "SPY", "proposal", datetime.now(UTC), "test")
    assert ctx.policy.fingerprint == fp
    assert {k: v.model_dump(mode="json") for k, v in ctx.profiles.items()} == profiles
    assert stage == stages.CURRENT_STAGE
    # the $10k development policy is unchanged
    p = ctx.policy
    assert (p.max_risk_per_trade_pct, p.max_daily_loss_pct, p.max_open_positions) == (1, 2, 3)
    assert p.no_averaging_down is True
    assert p.revenge_trading.cooldown_minutes_after_loss == 30
    assert p.revenge_trading.max_consecutive_losses_per_day == 2
    assert p.calendar.require_coverage is True


def test_no_agent_schema_can_express_control_changes():
    from tcc.agents.registry import ALL_AGENTS

    banned = (
        "verdict",
        "approve",
        "override",
        "policy",
        "limit_pct",
        "max_risk",
        "daily_loss",
        "stage",
        "profile",
        "freshness",
        "blackout",
        "execute",
        "order_id",
        "cancel",
        "exercise",
        "kill_switch",
    )
    for spec in ALL_AGENTS.values():
        props = json.dumps(spec.output_model.model_json_schema()).lower()
        hits = [w for w in banned if f'"{w}' in props]
        assert hits == [], (spec.name, hits)
