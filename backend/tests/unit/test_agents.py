"""Stage B agents: strict output validation, proposal verification, LLM request shape,
privacy of evidence packs, cost accounting and the autonomy-stage gate.

The chain is the real Cboe SPY fixture; LLM outputs are hand-written dicts (they stand in for
model responses, which is exactly what the validator must police).
"""

from __future__ import annotations

import json
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

import httpx
import pytest
import respx

from tcc.agents.evidence import EvidencePack, plain_fact
from tcc.agents.llm import LlmError, LlmRequest, ModelPrice, Usage, estimate_cost
from tcc.agents.llm_anthropic import ALLOWED_PAYLOAD_KEYS, AnthropicClient, build_payload, parse_response
from tcc.agents.registry import ALL_AGENTS, RISK_EXPLAINER, STRATEGIST
from tcc.agents.schemas import LegDraft, ProposalDraft
from tcc.agents.validate import OutputRejected, check_proposal, parse_output
from tcc.app.agent_facts import account_facts, chain_facts_and_context, pack
from tcc.domain.options import OptionRight
from tcc.domain.strategies import Bias, LegSide, StrategyType
from tcc.providers.cboe import parse_chain
from tcc.risk.models import AccountEnvironment, AccountState, OpenPosition
from tcc.risk.policy import load_policy

FX = Path(__file__).parent.parent / "fixtures"
ROOT = Path(__file__).resolve().parents[3]
EXP = date(2026, 9, 24)


@pytest.fixture(scope="module")
def chain_ctx():
    raw = json.loads((FX / "cboe_chain_SPY.json").read_text())
    ch = parse_chain(
        "SPY", raw, datetime.now(UTC), max_expiries=8, strike_window_pct=None, today=date(2026, 9, 22)
    )
    facts, ctx = chain_facts_and_context("fixture", ch, stale=False)
    return ch, facts, ctx


@pytest.fixture(scope="module")
def evidence(chain_ctx):
    _, cf, _ = chain_ctx
    f = {
        "opt.exp.2026-09-24.expected_move_1sd": plain_fact(
            "opt.exp.2026-09-24.expected_move_1sd", "EM", 5.61, source="tcc.analytics"
        ),
        "opt.ivrank.vix.rank": plain_fact("opt.ivrank.vix.rank", "VIX rank", 4.2, source="tcc.analytics"),
        "opt.gex.total": plain_fact("opt.gex.total", "GEX", 4.6e9, source="tcc.analytics"),
        "opt.term.slope_30d_minus_front": plain_fact(
            "opt.term.slope_30d_minus_front", "slope", 0.02, source="x"
        ),
        "opt.exp.2026-09-24.rr25": plain_fact("opt.exp.2026-09-24.rr25", "rr25", -0.008, source="x"),
        "opt.iv30.internal": plain_fact("opt.iv30.internal", "iv30", None, source="x"),  # unavailable
    }
    return EvidencePack(facts={**f, **cf}, refs=["chain:fixture"])


def options_output(**kw):
    base = {
        "confidence": "medium",
        "conflicts": [{"text": "30d IV unavailable (expiries too short)", "evidence": ["opt.iv30.internal"]}],
        "iv_regime": "low",
        "iv_regime_evidence": ["opt.ivrank.vix.rank"],
        "skew_read": {"text": "Mild put skew.", "evidence": ["opt.exp.2026-09-24.rr25"]},
        "expected_move_ref": "opt.exp.2026-09-24.expected_move_1sd",
        "expected_move_read": {
            "text": "About 5.6 points to Thursday.",
            "evidence": ["opt.exp.2026-09-24.expected_move_1sd"],
        },
        "term_structure_read": {"text": "Upward sloping.", "evidence": ["opt.term.slope_30d_minus_front"]},
        "gex_read": {"text": "Positive estimated gamma.", "evidence": ["opt.gex.total"]},
        "key_strikes": [{"strike": "770", "role": "put_wall", "evidence": ["opt.gex.total"]}],
        "relevant_expirations": ["2026-09-24"],
    }
    base.update(kw)
    return base


# ------------------------------------------------------------------ output validation
def test_valid_options_output(evidence, chain_ctx):
    out = parse_output(ALL_AGENTS["options"], options_output(), evidence, chain=chain_ctx[2])
    assert out.iv_regime.value == "low"


@pytest.mark.parametrize(
    ("mutation", "fragment"),
    [
        ({"verdict": "approved"}, "Extra inputs"),
        ({"approved": True}, "Extra inputs"),
        ({"place_order": {"qty": 1}}, "Extra inputs"),
        ({"iv_regime_evidence": ["opt.made.up"]}, "unknown fact"),
        ({"skew_read": {"text": "x", "evidence": ["opt.iv30.internal"]}}, "has no value"),
        ({"skew_read": {"text": "<script>alert(1)</script>", "evidence": ["opt.gex.total"]}}, "pattern"),
        ({"skew_read": {"text": "no evidence", "evidence": []}}, "at least 1"),
        (
            {"key_strikes": [{"strike": "771.5", "role": "other", "evidence": ["opt.gex.total"]}]},
            "not listed",
        ),
        ({"relevant_expirations": ["2026-12-31"]}, "not in chain"),
        ({"expected_move_ref": "opt.gex.total"}, "expected-move fact"),
        ({"confidence": "certain"}, "confidence"),
    ],
)
def test_invalid_outputs_are_rejected_not_repaired(evidence, chain_ctx, mutation, fragment):
    with pytest.raises(OutputRejected) as e:
        parse_output(ALL_AGENTS["options"], options_output(**mutation), evidence, chain=chain_ctx[2])
    assert fragment.lower() in str(e.value).lower()


def test_missing_tool_call_rejected(evidence):
    with pytest.raises(OutputRejected, match="tool call"):
        parse_output(ALL_AGENTS["options"], None, evidence)


def test_risk_explanation_must_cover_exactly_the_failed_rules():
    ev = EvidencePack(
        facts={
            "risk.rule.max_risk_per_trade.message": plain_fact(
                "risk.rule.max_risk_per_trade.message", "m", "Max loss 75 exceeds 10.52", source="engine"
            )
        },
        refs=[],
    )
    good = {
        "confidence": "high",
        "summary": "Rejected: the spread risks more than 1% of equity.",
        "rules": [
            {
                "rule_id": "max_risk_per_trade",
                "explanation": "Too large.",
                "evidence": ["risk.rule.max_risk_per_trade.message"],
            }
        ],
    }
    parse_output(RISK_EXPLAINER, good, ev, decision_rules={"max_risk_per_trade"})
    with pytest.raises(OutputRejected, match="does not explain"):
        parse_output(RISK_EXPLAINER, good, ev, decision_rules={"max_risk_per_trade", "max_open_positions"})
    with pytest.raises(OutputRejected, match="Extra inputs"):
        parse_output(
            RISK_EXPLAINER,
            {**good, "override_verdict": "approved"},
            ev,
            decision_rules={"max_risk_per_trade"},
        )


# ------------------------------------------------------------------ proposal verification
def _q(ch, k, right):
    return next(
        q for q in ch.for_expiration(EXP) if q.contract.strike == Decimal(k) and q.contract.right == right
    )


def _draft(ch, **kw):
    s, lo = _q(ch, "765", OptionRight.PUT), _q(ch, "764", OptionRight.PUT)
    net = Decimal(str(round((s.bid + s.ask) / 2 - (lo.bid + lo.ask) / 2, 2)))
    base = {
        "underlying": "SPY",
        "strategy_type": StrategyType.PUT_CREDIT_SPREAD,
        "legs": [
            LegDraft(side=LegSide.SELL, right=OptionRight.PUT, strike=Decimal(765), expiration=EXP),
            LegDraft(side=LegSide.BUY, right=OptionRight.PUT, strike=Decimal(764), expiration=EXP),
        ],
        "quantity": 1,
        "limit_price": net,
        "price_effect": "credit",
        "max_profit": net * 100,
        "max_loss": (1 - net) * 100,
        "breakevens": [Decimal(765) - net],
        "entry_assumptions": [{"text": "Fill near mid.", "evidence": ["opt.gex.total"]}],
        "rationale": [{"text": "Below expected move.", "evidence": ["opt.gex.total"]}],
    }
    base.update(kw)
    return ProposalDraft(**base)


def test_valid_proposal_matches_deterministic_economics(chain_ctx):
    ch, _, ctx = chain_ctx
    structure, metrics = check_proposal(_draft(ch), ctx)
    assert structure.strategy_type == StrategyType.PUT_CREDIT_SPREAD
    assert metrics.total_max_loss + metrics.total_max_profit == Decimal("100.00")


@pytest.mark.parametrize(
    ("change", "fragment"),
    [
        ({"max_loss": Decimal("20.00")}, "claimed max_loss"),
        ({"max_profit": Decimal("99.00")}, "claimed max_profit"),
        ({"breakevens": [Decimal("700")]}, "breakevens"),
        ({"limit_price": Decimal("0.95")}, "outside the quoted range"),
        ({"price_effect": "debit"}, "credit strategy"),
    ],
)
def test_fabricated_or_unquoted_proposals_rejected(chain_ctx, change, fragment):
    ch, _, ctx = chain_ctx
    with pytest.raises(OutputRejected, match=fragment):
        check_proposal(_draft(ch, **change), ctx)


def test_proposal_with_unlisted_strike_rejected(chain_ctx):
    ch, _, ctx = chain_ctx
    legs = [
        LegDraft(side=LegSide.SELL, right=OptionRight.PUT, strike=Decimal("765.5"), expiration=EXP),
        LegDraft(side=LegSide.BUY, right=OptionRight.PUT, strike=Decimal(764), expiration=EXP),
    ]
    with pytest.raises(OutputRejected, match="not in chain"):
        check_proposal(_draft(ch, legs=legs), ctx)


def test_strategist_schema_has_no_verdict_or_policy_fields():
    props = json.dumps(STRATEGIST.output_model.model_json_schema())
    for word in ("verdict", "approve", "override", "policy", "limit_pct", "execute", "order_id"):
        assert word not in props.lower()


# ------------------------------------------------------------------ LLM request shape
def _req() -> LlmRequest:
    spec = ALL_AGENTS["options"]
    return LlmRequest(
        model="claude-sonnet-5",
        system=spec.system_prompt,
        user_content="{}",
        tool_name=spec.tool_name,
        tool_description="d",
        input_schema=spec.output_model.model_json_schema(),
        max_tokens=1000,
    )


def test_payload_has_exactly_one_forced_output_tool_and_no_mcp():
    p = build_payload(_req())
    assert set(p) <= ALLOWED_PAYLOAD_KEYS
    assert "mcp_servers" not in p and "betas" not in p
    assert [t["name"] for t in p["tools"]] == ["submit_options"]
    assert p["tool_choice"] == {"type": "tool", "name": "submit_options"}
    assert p["system"][0]["cache_control"] == {"type": "ephemeral"}
    text = json.dumps(p).lower()
    for w in ("place_option_order", "robinhood", "cancel_"):
        assert w not in text


def test_parse_response_reads_tool_input_and_usage():
    body = {
        "model": "claude-sonnet-5-20260901",
        "stop_reason": "tool_use",
        "content": [
            {"type": "text", "text": "ignored"},
            {"type": "tool_use", "name": "submit_options", "input": {"a": 1}},
        ],
        "usage": {"input_tokens": 100, "output_tokens": 50, "cache_read_input_tokens": 900},
    }
    r = parse_response(body, "submit_options", 12, "req_1")
    assert r.tool_input == {"a": 1} and r.model == "claude-sonnet-5-20260901"
    assert r.usage.total == 1050


@respx.mock
async def test_anthropic_client_errors_do_not_echo_request():
    respx.post("https://api.test/v1/messages").mock(
        return_value=httpx.Response(
            400, json={"error": {"type": "invalid_request_error", "message": "facts..."}}
        )
    )
    async with httpx.AsyncClient() as http:
        c = AnthropicClient(http, "k", "https://api.test/v1/messages")
        with pytest.raises(LlmError) as e:
            await c.complete(_req())
    assert "invalid_request_error" in str(e.value) and "facts" not in str(e.value)


# ------------------------------------------------------------------ privacy
def test_account_facts_are_minimized():
    policy = load_policy(ROOT / "config" / "risk_policies" / "default.v2.yaml")
    acct = AccountState(
        as_of=datetime(2026, 9, 23, 15, 0, tzinfo=UTC),
        source="robinhood_bridge",
        profile_id="robinhood_live",
        environment=AccountEnvironment.LIVE,
        snapshot_as_of=datetime(2026, 9, 23, 15, 0, tzinfo=UTC),
        equity=Decimal("1052.40"),
        unrealized_pnl_today=Decimal("364.00"),
        open_positions=[
            OpenPosition(
                position_id="SPY:sp765|lp764",
                underlying="SPY",
                strategy_type=StrategyType.PUT_CREDIT_SPREAD,
                bias=Bias.BULLISH,
                max_loss=Decimal("410"),
                unrealized_pnl=Decimal("10"),
            )
        ],
    )
    text = json.dumps(pack(account_facts(acct, policy, None), refs=[]).for_prompt())
    assert "1052.4" not in text and "equity" not in text.lower()
    assert "robinhood_live" not in text and "****" not in text and "account_key" not in text
    assert '"acct.budget_per_trade_usd"' in text and "10.52" in text


# ------------------------------------------------------------------ cost
def test_cost_estimate_and_unknown_price():
    u = Usage(input_tokens=1_000_000, output_tokens=200_000, cache_read_input_tokens=500_000)
    p = ModelPrice(input=Decimal(1), output=Decimal(5), cache_read=Decimal("0.1"))
    assert estimate_cost(u, p) == Decimal("2.050000")
    assert estimate_cost(u, None) is None
    assert estimate_cost(u, ModelPrice()) is None
