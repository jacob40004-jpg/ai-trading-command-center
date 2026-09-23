"""Specialist registry: what each agent reads and what it must return."""

from __future__ import annotations

from dataclasses import dataclass

from pydantic import BaseModel

from tcc.agents.prompts import PROMPTS
from tcc.agents.schemas import (
    MacroAnalysis,
    NewsAnalysis,
    OptionsAnalysis,
    RegimeAnalysis,
    RiskExplanation,
    StrategistOutput,
    TechnicalAnalysis,
)

AGENT_VERSION = "1"


@dataclass(frozen=True)
class AgentSpec:
    name: str
    output_model: type[BaseModel]
    fact_prefixes: tuple[str, ...]
    purpose: str

    @property
    def prompt_version(self) -> str:
        return PROMPTS[self.name][0]

    @property
    def system_prompt(self) -> str:
        return PROMPTS[self.name][1]

    @property
    def tool_name(self) -> str:
        return f"submit_{self.name}"


SPECIALISTS: tuple[AgentSpec, ...] = (
    AgentSpec("options", OptionsAnalysis, ("opt.", "chain.", "hv."), "IV, skew, expected move, term, GEX"),
    AgentSpec("technical", TechnicalAnalysis, ("tech.", "hv."), "trend, momentum, levels"),
    AgentSpec("macro", MacroAnalysis, ("macro.",), "events, calendar coverage, rates"),
    AgentSpec("news", NewsAnalysis, ("news.",), "headlines supplied as facts"),
    AgentSpec(
        "regime", RegimeAnalysis, ("opt.iv", "opt.vix", "opt.term", "hv.", "tech.", "macro.event"), "regime"
    ),
)
STRATEGIST = AgentSpec(
    "strategist",
    StrategistOutput,
    ("opt.", "chain.", "tech.", "macro.", "hv.", "acct."),
    "one proposal or none",
)
RISK_EXPLAINER = AgentSpec("risk_explanation", RiskExplanation, ("risk.",), "explain the engine's decision")
ALL_AGENTS = {s.name: s for s in (*SPECIALISTS, STRATEGIST, RISK_EXPLAINER)}
