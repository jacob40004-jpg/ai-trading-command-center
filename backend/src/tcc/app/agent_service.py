"""Stage B orchestrator: specialists -> strategist -> RiskService.submit -> explanation.

Flow of a ``proposal`` run (ADR 0010):
1. build an evidence pack from STORED data (chain snapshot, analytics v2, bars, calendar,
   minimized account budgets); its digest and input refs are recorded;
2. run the specialists in parallel (a specialist with no citable facts is skipped, e.g. news
   with no news source); every output is strictly validated or rejected;
3. the strategist returns ONE proposal or no_trade; the proposal's legs, price range and
   economics are verified against the stored chain and deterministic structure analysis;
4. a valid proposal is submitted exactly once through ``RiskService.submit`` (origin=agent);
   the engine's verdict is final: there is no retry, override or re-proposal in a run;
5. the risk-explanation agent explains the decision; the run and every step are stored
   append-only with prompt/model versions, tokens, cost, latency and cache use.

``analysis`` runs stop after step 2. Proposal runs require the AGENT_PROPOSALS capability,
which the hard-coded autonomy stage does not grant until Stage B is approved (ADR 0010).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel

from tcc.accounts.providers import AccountUnavailable
from tcc.agents.config import AgentsConfig
from tcc.agents.evidence import EvidencePack
from tcc.agents.llm import LlmClient, LlmError, LlmRequest, estimate_cost, estimate_tokens
from tcc.agents.registry import AGENT_VERSION, RISK_EXPLAINER, SPECIALISTS, STRATEGIST, AgentSpec
from tcc.agents.schemas import StrategistOutput
from tcc.agents.validate import ChainContext, OutputRejected, check_proposal, parse_output
from tcc.analytics.technicals import DailyBar
from tcc.app import agent_facts as af
from tcc.app.options_analytics_service import OptionsAnalyticsService
from tcc.app.risk_service import ProposalInput, RiskService
from tcc.autonomy.stages import AutonomyStage, Capability, capabilities
from tcc.db.agent_repo import AgentRepository
from tcc.db.bridge_repo import BridgeRepository
from tcc.db.repository import Repository
from tcc.domain.market import Timeframe
from tcc.privacy.masking import minimize
from tcc.providers.base import AccountProvider
from tcc.risk.models import ProposalOrigin
from tcc.risk.policy import RiskPolicy

Mode = Literal["analysis", "proposal"]
PROPOSAL_MARKER = "PROPOSAL_ONLY"
"""Stamped on every agent proposal (decision-log origin_detail, rationale, run summary).
Stage B proposals are advice for a human; nothing in TCC can execute them."""
YIELD_SERIES = ("DGS3MO", "DGS2", "DGS10", "T10Y2Y")


class _Blocked(Exception):
    """Internal: stop the run after recording the evidence (no LLM configured)."""


class AgentsUnavailable(RuntimeError):
    """The requested run cannot happen (stage gate, missing API key, budget)."""


def load_agents_config(path: Path) -> AgentsConfig:
    return AgentsConfig.model_validate(yaml.safe_load(path.read_text()))


@dataclass
class _RunState:
    run_id: uuid.UUID
    tokens: int = 0
    cost: Decimal = Decimal(0)
    cost_complete: bool = True
    latency_ms: int = 0
    calls: int = 0
    cache_hits: int = 0
    submissions: int = 0
    steps: list[dict[str, Any]] = field(default_factory=list)


class AgentOrchestrator:
    def __init__(
        self,
        *,
        repo: Repository,
        agents: AgentRepository,
        bridge: BridgeRepository,
        risk: RiskService,
        analytics: OptionsAnalyticsService,
        accounts: AccountProvider,
        policy: RiskPolicy,
        llm: LlmClient | None,
        config: AgentsConfig,
        stage: AutonomyStage,
        disabled_reason: str | None = None,
    ) -> None:
        self._repo = repo
        self._agents = agents
        self._bridge = bridge
        self._risk = risk
        self._analytics = analytics
        self._accounts = accounts
        self._policy = policy
        self._llm = llm
        self.config = config
        self.stage = stage
        self._disabled_reason = disabled_reason

    # ------------------------------------------------------------------ read models
    async def list_runs(self, limit: int) -> list[dict[str, Any]]:
        return await self._agents.runs(limit)

    async def get_run(self, run_id: uuid.UUID) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
        return await self._agents.run(run_id)

    # ------------------------------------------------------------------ status
    def status(self) -> dict[str, Any]:
        caps = capabilities(self.stage)
        return {
            "stage": self.stage.value,
            "llm_configured": self._llm is not None,
            "disabled_reason": self._disabled_reason,
            "analysis_enabled": self._llm is not None and Capability.ANALYZE in caps,
            "proposals_enabled": self._llm is not None and Capability.AGENT_PROPOSALS in caps,
            "config_version": self.config.config_version,
            "agents": {k: v.model_dump(mode="json") for k, v in self.config.agents.items()},
            "budgets": self.config.budgets.model_dump(mode="json"),
            "execution": "none: agents propose; the risk engine decides; a human executes manually",
        }

    def _gate(self, mode: Mode) -> None:
        caps = capabilities(self.stage)
        needed = Capability.AGENT_PROPOSALS if mode == "proposal" else Capability.ANALYZE
        if needed not in caps:
            raise AgentsUnavailable(
                f"autonomy stage {self.stage.value} does not allow {mode} runs "
                f"({needed.value} requires a later stage; see ADR 0010)"
            )

    async def _check_daily_budget(self, now: datetime) -> None:
        start = now.astimezone(af.NY).replace(hour=0, minute=0, second=0, microsecond=0)
        tokens, cost = await self._agents.tokens_and_cost_since(start)
        b = self.config.budgets
        if tokens >= b.max_tokens_per_day:
            raise AgentsUnavailable(f"daily token budget used ({tokens} of {b.max_tokens_per_day})")
        if b.max_usd_per_day is not None and Decimal(str(cost)) >= b.max_usd_per_day:
            raise AgentsUnavailable(f"daily cost budget used (${cost:.2f} of ${b.max_usd_per_day})")

    # ------------------------------------------------------------------ evidence
    async def build_pack(self, underlying: str, now: datetime) -> tuple[EvidencePack, ChainContext | None]:
        facts: list[dict[str, Any]] = []
        refs: list[str] = []
        chain_ctx = None
        report = await self._analytics.report(underlying, now)
        if report is not None:
            facts.append(af.options_facts(report))
            refs.append(f"chain:{report.chain_snapshot_id}")
            got = await self._repo.get_chain(snapshot_id=uuid.UUID(report.chain_snapshot_id))
            if got is not None:
                cf, chain_ctx = af.chain_facts_and_context(report.chain_snapshot_id, got[1], report.stale)
                facts.append(cf)
        bars, source = await self._repo.get_bars(underlying, Timeframe.D1, start=now - timedelta(days=420))
        if bars:
            daily = [DailyBar(b.ts.astimezone(af.NY).date(), b.high, b.low, b.close) for b in bars]
            last = daily[-1].day
            facts.append(
                af.technical_fact_map(
                    underlying,
                    daily,
                    datetime.combine(last, datetime.min.time(), af.NY),
                    stale=(now.astimezone(af.NY).date() - last).days > 4,
                )
            )
            refs.append(f"bars:{underlying}:1d:{source}")
        events = await self._bridge.events_between(now - timedelta(hours=12), now + timedelta(days=10))
        cov_max = timedelta(hours=self._policy.calendar.max_coverage_age_hours)
        coverage = [
            (c.event_type.value, c.covered_through, c.refreshed_at, now - c.refreshed_at > cov_max)
            for c in await self._bridge.coverage()
        ]
        yields = {}
        for sid in YIELD_SERIES:
            pts = await self._repo.get_series(sid, start=(now - timedelta(days=30)).date())
            if pts:
                d, v, _ = pts[-1]
                yields[sid] = (d, v)
        facts.append(af.macro_facts(events, coverage, yields, now))
        try:
            account = await self._accounts.get_account_state(now)
            facts.append(af.account_facts(account, self._policy, None))
        except AccountUnavailable as e:
            facts.append(af.account_facts(None, self._policy, str(e)))
        refs.append(f"policy:{self._policy.policy_id}:v{self._policy.version}")
        return af.pack(*facts, refs=refs), chain_ctx

    # ------------------------------------------------------------------ one agent call
    async def _call(
        self,
        st: _RunState,
        spec: AgentSpec,
        facts: EvidencePack,
        now: datetime,
        *,
        context: dict[str, Any] | None = None,
        chain: ChainContext | None = None,
        decision_rules: set[str] | None = None,
    ) -> BaseModel | None:
        settings = self.config.agents.get(spec.name)
        base = {
            "step_id": uuid.uuid4(),
            "run_id": st.run_id,
            "agent": spec.name,
            "agent_version": AGENT_VERSION,
            "prompt_version": spec.prompt_version,
            "model_requested": settings.model if settings else None,
            "model_returned": None,
            "input_digest": facts.digest(),
            "cached_from": None,
            "output": None,
            "usage": {},
            "cost_usd": None,
            "latency_ms": None,
            "created_at": datetime.now(UTC),
        }

        async def record(status: str, reasons: list[str], **kw: Any) -> None:
            row = {**base, "status": status, "reasons": reasons, **kw}
            row.setdefault("cache_key", "-")
            st.steps.append(row)
            await self._agents.add_step(row)

        if settings is None or not settings.enabled:
            await record("skipped", ["agent disabled in config"])
            return None
        if not any(f.citable for f in facts.facts.values()):
            await record("skipped", ["no citable facts (no data source for this agent)"])
            return None
        payload = {
            "task": spec.purpose,
            "facts": minimize(facts.for_prompt(), mask_free_text=True),
            "context": minimize(context or {}, mask_free_text=True),
        }
        user = json.dumps(payload, separators=(",", ":"), default=str)
        cache_key = hashlib.sha256(
            f"{spec.name}|{AGENT_VERSION}|{spec.prompt_version}|{settings.model}|{user}".encode()
        ).hexdigest()
        ttl = self.config.budgets.cache_ttl_seconds
        if ttl > 0:
            hit = await self._agents.cached_step(cache_key, now - timedelta(seconds=ttl))
            if hit is not None:
                try:
                    out = parse_output(spec, hit["output"], facts, chain=chain, decision_rules=decision_rules)
                except OutputRejected:
                    out = None
                if out is not None:
                    st.cache_hits += 1
                    await record(
                        "ok",
                        ["cache hit"],
                        cache_key=cache_key,
                        cached_from=hit["step_id"],
                        output=out.model_dump(mode="json"),
                        model_returned=hit["model_returned"],
                    )
                    return out
        est = estimate_tokens(spec.system_prompt) + estimate_tokens(user)
        b = self.config.budgets
        if est > b.max_input_tokens_per_call:
            await record(
                "budget_exceeded",
                [f"~{est} input tokens > per-call cap {b.max_input_tokens_per_call}"],
                cache_key=cache_key,
            )
            return None
        if st.tokens + est + settings.max_output_tokens > b.max_tokens_per_run:
            await record(
                "budget_exceeded",
                [f"run token budget {b.max_tokens_per_run} would be exceeded"],
                cache_key=cache_key,
            )
            return None
        req = LlmRequest(
            model=settings.model,
            system=spec.system_prompt,
            user_content=user,
            tool_name=spec.tool_name,
            tool_description=f"Return the {spec.name} output. Cite fact ids exactly as given.",
            input_schema=spec.output_model.model_json_schema(),
            max_tokens=settings.max_output_tokens,
        )
        assert self._llm is not None
        try:
            resp = await self._llm.complete(req)
        except LlmError as e:
            await record("error", [str(e)], cache_key=cache_key)
            return None
        st.calls += 1
        st.tokens += resp.usage.total
        st.latency_ms += resp.latency_ms
        cost = estimate_cost(resp.usage, self.config.prices.get(settings.model))
        if cost is None:
            st.cost_complete = False
        else:
            st.cost += cost
        common = {
            "cache_key": cache_key,
            "model_returned": resp.model,
            "usage": resp.usage.model_dump(),
            "cost_usd": cost,
            "latency_ms": resp.latency_ms,
        }
        try:
            out = parse_output(spec, resp.tool_input, facts, chain=chain, decision_rules=decision_rules)
        except OutputRejected as rej:
            await record("rejected", rej.reasons, output=resp.tool_input, **common)
            return None
        await record("ok", [], output=out.model_dump(mode="json"), **common)
        return out

    # ------------------------------------------------------------------ runs
    async def run(self, underlying: str, mode: Mode, now: datetime, requested_by: str) -> dict[str, Any]:
        self._gate(mode)
        await self._check_daily_budget(now)
        u = underlying.upper()
        if u not in self._policy.allowed_underlyings:
            raise AgentsUnavailable(f"{u} is not an allowed underlying")
        st = _RunState(run_id=uuid.uuid4())
        started = datetime.now(UTC)
        summary: dict[str, Any] = {"specialists": {}}
        proposal_id = decision_id = None
        verdict = None
        status = "completed"
        error = None
        pack, chain = await self.build_pack(u, now)
        summary["marker"] = PROPOSAL_MARKER if mode == "proposal" else "ANALYSIS_ONLY"
        summary["evidence_pack"] = pack.for_prompt()
        summary["facts_used"] = {
            spec.name: sorted(pack.subset(spec.fact_prefixes).facts)
            for spec in (*SPECIALISTS, *((STRATEGIST,) if mode == "proposal" else ()))
        }
        try:
            if self._llm is None:
                # Recorded, auditable no-op: the facts are captured, no model is called.
                status = "blocked_no_llm"
                error = self._disabled_reason or "no LLM client configured"
                raise _Blocked
            results = await asyncio.gather(
                *(
                    self._call(st, spec, pack.subset(spec.fact_prefixes), now, chain=chain)
                    for spec in SPECIALISTS
                )
            )
            analyses = {spec.name: r for spec, r in zip(SPECIALISTS, results, strict=True) if r is not None}
            summary["specialists"] = {k: v.model_dump(mode="json") for k, v in analyses.items()}
            if mode == "proposal":
                strat_pack = pack.subset(STRATEGIST.fact_prefixes)
                out = await self._call(
                    st,
                    STRATEGIST,
                    strat_pack,
                    now,
                    context={"specialist_analyses": summary["specialists"]},
                    chain=chain,
                )
                if not isinstance(out, StrategistOutput):
                    status = "no_valid_strategist_output"
                else:
                    summary["strategist"] = out.model_dump(mode="json")
                    if out.decision == "no_trade" or out.proposal is None:
                        status = "no_trade"
                    elif chain is None:
                        status = "proposal_invalid"
                        summary["proposal_rejections"] = ["no stored chain snapshot to verify against"]
                    else:
                        try:
                            structure, metrics = check_proposal(out.proposal, chain)
                        except OutputRejected as rej:
                            # terminal: the model is not asked to repair it and nothing is submitted
                            status = "proposal_invalid"
                            summary["proposal_rejections"] = rej.reasons
                            summary["terminated"] = "proposal failed validation before the risk engine"
                        else:
                            rationale = (
                                f"{PROPOSAL_MARKER}: "
                                + " | ".join(
                                    f"{c.text} [{', '.join(c.evidence)}]" for c in out.proposal.rationale
                                )
                            )[:10_000]
                            summary["proposal"] = {
                                "marker": PROPOSAL_MARKER,
                                "structure": structure.model_dump(mode="json"),
                                "deterministic_metrics": metrics.model_dump(mode="json"),
                                "chain_snapshot_id": chain.snapshot_id,
                            }
                            # exactly one submission per run; a second one is a programming error
                            if st.submissions >= self.config.max_proposals_per_run:
                                raise RuntimeError("proposal submission limit reached for this run")
                            st.submissions += 1
                            try:
                                result = await self._risk.submit(
                                    ProposalInput(
                                        structure=structure,
                                        rationale=rationale,
                                        origin_detail=f"{PROPOSAL_MARKER} run:{st.run_id}",
                                        chain_snapshot_id=uuid.UUID(chain.snapshot_id),
                                    ),
                                    ProposalOrigin.AGENT,
                                    now,
                                )
                            except AccountUnavailable as e:
                                # fail closed: the engine could not be given a usable account
                                status = "account_unavailable"
                                summary["terminated"] = f"no risk decision: {e}"
                                raise _Blocked from None
                            dec = result.decision
                            proposal_id = result.proposal.proposal_id
                            decision_id = dec.decision_id
                            verdict = dec.verdict.value
                            status = f"decided_{verdict}"
                            summary["decision"] = {
                                "decision_id": str(dec.decision_id),
                                "proposal_id": str(result.proposal.proposal_id),
                                "verdict": verdict,
                                "results": [r.model_dump(mode="json") for r in dec.results],
                                "sizing": dec.sizing.model_dump(mode="json") if dec.sizing else None,
                                "engine_version": dec.engine_version,
                                "policy_id": dec.policy_id,
                                "policy_version": dec.policy_version,
                                "policy_fingerprint": dec.policy_fingerprint,
                                "input_fingerprint": dec.input_fingerprint,
                                "account_profile_id": dec.account_profile_id,
                                "account_environment": dec.account_environment.value,
                                "evaluated_at": dec.evaluated_at.isoformat(),
                            }
                            if verdict != "approved":
                                # terminal: no retry, no modified re-proposal in this run
                                summary["terminated"] = "risk engine rejected the proposal; run ends here"
                            await self._explain(st, dec.model_dump(mode="json"), summary, now)
        except _Blocked:
            pass
        except Exception as e:  # recorded, then surfaced
            status, error = "error", f"{type(e).__name__}: {e}"[:500]
        totals = {
            "llm_calls": st.calls,
            "cache_hits": st.cache_hits,
            "risk_submissions": st.submissions,
            "tokens": st.tokens,
            "latency_ms": st.latency_ms,
            "cost_usd": str(st.cost) if st.cost_complete else None,
            "cost_note": None if st.cost_complete else "one or more models have no configured price",
            "steps": [{"agent": s["agent"], "status": s["status"]} for s in st.steps],
        }
        row = {
            "run_id": st.run_id,
            "started_at": started,
            "finished_at": datetime.now(UTC),
            "mode": mode,
            "underlying": u,
            "stage": self.stage.value,
            "status": status,
            "requested_by": requested_by[:64],
            "config_version": self.config.config_version,
            "pack_digest": pack.digest(),
            "pack_refs": pack.refs,
            "proposal_id": proposal_id,
            "decision_id": decision_id,
            "verdict": verdict,
            "totals": totals,
            "summary": summary,
            "error": error,
        }
        await self._agents.add_run(row)
        await self._repo.audit(
            f"agent:{st.run_id}",
            "agent_run",
            {
                "mode": mode,
                "underlying": u,
                "status": status,
                "decision_id": str(decision_id) if decision_id else None,
            },
        )
        return row

    async def _explain(
        self, st: _RunState, decision: dict[str, Any], summary: dict[str, Any], now: datetime
    ) -> None:
        rfacts, non_pass = af.risk_facts(decision)
        rp = af.pack(rfacts, refs=[f"decision:{decision['decision_id']}"])
        out = await self._call(st, RISK_EXPLAINER, rp, now, decision_rules=non_pass)
        if out is not None:
            summary["risk_explanation"] = out.model_dump(mode="json")

    async def explain_decision(
        self, decision_id: uuid.UUID, now: datetime, requested_by: str
    ) -> dict[str, Any]:
        """Stage-A capable: explain any stored decision (human or agent) without changing it."""
        self._gate("analysis")
        if self._llm is None:
            raise AgentsUnavailable(self._disabled_reason or "no LLM client configured")
        await self._check_daily_budget(now)
        d = await self._repo.decision_row(decision_id)
        if d is None:
            raise AgentsUnavailable("decision not found")
        st = _RunState(run_id=uuid.uuid4())
        started = datetime.now(UTC)
        summary: dict[str, Any] = {}
        await self._explain(st, d, summary, now)
        row = {
            "run_id": st.run_id,
            "started_at": started,
            "finished_at": datetime.now(UTC),
            "mode": "explain",
            "underlying": str(d.get("underlying") or "-"),
            "stage": self.stage.value,
            "status": "completed" if "risk_explanation" in summary else "no_valid_output",
            "requested_by": requested_by[:64],
            "config_version": self.config.config_version,
            "pack_digest": None,
            "pack_refs": [f"decision:{decision_id}"],
            "proposal_id": d.get("proposal_id"),
            "decision_id": decision_id,
            "verdict": d["verdict"],
            "totals": {
                "llm_calls": st.calls,
                "cache_hits": st.cache_hits,
                "tokens": st.tokens,
                "latency_ms": st.latency_ms,
                "cost_usd": str(st.cost) if st.cost_complete else None,
            },
            "summary": summary,
            "error": None,
        }
        await self._agents.add_run(row)
        return row
