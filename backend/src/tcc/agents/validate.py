"""Validation of model outputs: reject, never repair.

Checks, in order:
1. the model called the output tool (no free text accepted);
2. strict schema validation (unknown fields such as ``verdict`` or ``approved`` are rejected);
3. every cited fact id exists in the evidence pack; claims cite facts that carry a value;
4. agent-specific checks: strikes and expirations exist in the stored chain; risk
   explanations cover exactly the decision's non-passing rules;
5. proposals: legs exist in the stored chain, the structure is valid, the limit lies within
   the combo's quoted range, and the claimed max profit, max loss and breakevens equal TCC's
   deterministic computation.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Any

from pydantic import BaseModel, ValidationError

from tcc.agents.evidence import EvidencePack
from tcc.agents.registry import AgentSpec
from tcc.agents.schemas import (
    Claim,
    OptionsAnalysis,
    ProposalDraft,
    RiskExplanation,
    StrategistOutput,
    Uncertainty,
)
from tcc.domain.options import OptionRight
from tcc.domain.strategies import (
    STRATEGY_PRICE_EFFECT,
    LegSide,
    OptionLeg,
    PriceEffect,
    StrategyStructure,
    StructureError,
    StructureMetrics,
    analyze_structure,
)

TOTAL_TOLERANCE = Decimal("1.00")
BREAKEVEN_TOLERANCE = Decimal("0.01")


class OutputRejected(ValueError):
    def __init__(self, reasons: list[str]) -> None:
        super().__init__("; ".join(reasons))
        self.reasons = reasons


@dataclass(frozen=True)
class ChainContext:
    """What the validator may check strikes/prices against (from one stored snapshot)."""

    snapshot_id: str
    quotes: dict[tuple[date, OptionRight, Decimal], tuple[float | None, float | None]]
    """(expiration, right, strike) -> (bid, ask)."""

    @property
    def expirations(self) -> set[date]:
        return {k[0] for k in self.quotes}

    @property
    def strikes(self) -> set[tuple[date, Decimal]]:
        return {(k[0], k[2]) for k in self.quotes}


def _collect(obj: Any, citable: list[str], any_ref: list[str], name: str = "") -> None:
    if isinstance(obj, Uncertainty):
        any_ref.extend(obj.evidence)
        return
    if isinstance(obj, Claim):
        citable.extend(obj.evidence)
        return
    if isinstance(obj, BaseModel):
        for field, value in obj:
            if field == "evidence" or field.endswith(("_evidence", "_refs")):
                citable.extend(value)
            elif field.endswith("_ref"):
                citable.append(value)
            else:
                _collect(value, citable, any_ref, field)
        return
    if isinstance(obj, list | tuple):
        for v in obj:
            _collect(v, citable, any_ref, name)


def _schema_reasons(e: ValidationError) -> list[str]:
    out = []
    for err in e.errors(include_url=False, include_input=False)[:15]:
        loc = ".".join(str(p) for p in err.get("loc", ()))
        out.append(f"{loc or '<root>'}: {err.get('msg', 'invalid')}")
    return out


def parse_output(
    spec: AgentSpec,
    tool_input: dict[str, Any] | None,
    pack: EvidencePack,
    *,
    chain: ChainContext | None = None,
    decision_rules: set[str] | None = None,
) -> BaseModel:
    if tool_input is None:
        raise OutputRejected(["model did not return the required tool call"])
    try:
        out = spec.output_model.model_validate(tool_input)
    except ValidationError as e:
        raise OutputRejected(_schema_reasons(e)) from None

    citable: list[str] = []
    any_ref: list[str] = []
    _collect(out, citable, any_ref)
    reasons = []
    for fid in sorted(set(citable) | set(any_ref)):
        if fid not in pack.facts:
            reasons.append(f"cites unknown fact '{fid}'")
    for fid in sorted(set(citable)):
        f = pack.facts.get(fid)
        if f is not None and not f.citable:
            reasons.append(f"claim cites fact '{fid}' which has no value ({f.status.value})")

    if isinstance(out, OptionsAnalysis):
        if not out.expected_move_ref.startswith("opt.") or "move" not in out.expected_move_ref:
            reasons.append("expected_move_ref must reference an expected-move fact")
        if chain is not None:
            listed = {k for _, k in chain.strikes}
            for ks in out.key_strikes:
                if ks.strike not in listed:
                    reasons.append(f"key strike {ks.strike} is not listed in chain {chain.snapshot_id}")
            for d in out.relevant_expirations:
                if d not in chain.expirations:
                    reasons.append(f"expiration {d} is not in chain {chain.snapshot_id}")
    if isinstance(out, RiskExplanation) and decision_rules is not None:
        got = {r.rule_id for r in out.rules}
        if got - decision_rules:
            reasons.append(f"explains rules that did not fail: {sorted(got - decision_rules)}")
        if decision_rules - got:
            reasons.append(f"does not explain non-passing rules: {sorted(decision_rules - got)}")
    if isinstance(out, StrategistOutput):
        if out.decision == "propose" and out.proposal is None:
            reasons.append("decision is 'propose' but no proposal was given")
        if out.decision == "no_trade" and out.proposal is not None:
            reasons.append("decision is 'no_trade' but a proposal was given")
        if out.decision == "no_trade" and not out.no_trade_reasons:
            reasons.append("no_trade needs at least one reason")
    if reasons:
        raise OutputRejected(reasons)
    return out


def _combo_range(draft: ProposalDraft, chain: ChainContext) -> tuple[Decimal, Decimal] | list[str]:
    """(worst, best) net price per unit from the stored quotes, in the draft's convention."""
    worst = best = Decimal(0)
    missing = []
    credit = draft.price_effect == "credit"
    for leg in draft.legs:
        q = chain.quotes.get((leg.expiration, leg.right, leg.strike))
        if q is None:
            missing.append(
                f"{leg.expiration} {leg.strike} {leg.right.value} is not in chain {chain.snapshot_id}"
            )
            continue
        bid, ask = q
        if bid is None or ask is None or ask <= 0:
            missing.append(f"{leg.expiration} {leg.strike} {leg.right.value} has no two-sided quote")
            continue
        b, a = Decimal(str(bid)), Decimal(str(ask))
        sell = leg.side == LegSide.SELL
        # credit convention: selling adds, buying subtracts; debit is the mirror image
        sign = 1 if sell == credit else -1
        worst += sign * (b if sign > 0 else a)
        best += sign * (a if sign > 0 else b)
    if missing:
        return missing
    return worst, best


def check_proposal(draft: ProposalDraft, chain: ChainContext) -> tuple[StrategyStructure, StructureMetrics]:
    reasons: list[str] = []
    rng = _combo_range(draft, chain)
    if isinstance(rng, list):
        raise OutputRejected(rng)
    try:
        structure = StrategyStructure(
            underlying=draft.underlying,
            strategy_type=draft.strategy_type,
            legs=[
                OptionLeg(side=leg.side, right=leg.right, strike=leg.strike, expiration=leg.expiration)
                for leg in draft.legs
            ],
            quantity=draft.quantity,
            limit_price=draft.limit_price,
        )
        metrics = analyze_structure(structure)
    except (StructureError, ValueError) as e:
        raise OutputRejected([f"invalid structure: {e}"]) from None
    if STRATEGY_PRICE_EFFECT[draft.strategy_type] != PriceEffect(draft.price_effect):
        reasons.append(
            f"{draft.strategy_type.value} is a {STRATEGY_PRICE_EFFECT[draft.strategy_type].value} strategy"
        )
    worst, best = rng
    lo, hi = min(worst, best), max(worst, best)
    if not (lo <= draft.limit_price <= hi):
        reasons.append(
            f"limit {draft.limit_price} is outside the quoted range {lo}..{hi} in chain {chain.snapshot_id}"
        )
    for label, claimed, actual in (
        ("max_profit", draft.max_profit, metrics.total_max_profit),
        ("max_loss", draft.max_loss, metrics.total_max_loss),
    ):
        if abs(claimed - actual) > max(TOTAL_TOLERANCE, actual * Decimal("0.01")):
            reasons.append(f"claimed {label} {claimed} but the structure gives {actual}")
    be_claimed, be_actual = sorted(draft.breakevens), sorted(metrics.breakevens)
    if len(be_claimed) != len(be_actual) or any(
        abs(a - b) > BREAKEVEN_TOLERANCE for a, b in zip(be_claimed, be_actual, strict=False)
    ):
        reasons.append(f"claimed breakevens {be_claimed} but the structure gives {be_actual}")
    if reasons:
        raise OutputRejected(reasons)
    return structure, metrics
