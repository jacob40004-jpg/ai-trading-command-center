"""Evidence-pack builders: turn stored, deterministic TCC data into citable facts.

Privacy: account facts are built from an explicit allow-list. They never contain an account
number, account key or label, cash, buying power or equity; only the environment, the
risk budgets the engine would apply, allowed strategies and open-position structures.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any
from zoneinfo import ZoneInfo

from tcc.agents.evidence import EvidencePack, Fact, fact_from_metric, plain_fact
from tcc.agents.validate import ChainContext
from tcc.analytics.options_v2 import OptionsAnalyticsV2
from tcc.analytics.quality import ValueKind
from tcc.analytics.technicals import DailyBar, technical_facts
from tcc.analytics.vol_surface import mid
from tcc.domain.options import OptionChainSnapshot, OptionRight
from tcc.risk.models import AccountState, RuleOutcome
from tcc.risk.policy import RiskPolicy

NY = ZoneInfo("America/New_York")
CHAIN_FACT_EXPIRIES = 4
CHAIN_FACT_BAND = 0.04


def _put(facts: dict[str, Fact], f: Fact) -> None:
    facts[f.id] = f


def options_facts(r: OptionsAnalyticsV2) -> dict[str, Fact]:
    u = r.underlying.lower()
    facts: dict[str, Fact] = {}
    _put(facts, fact_from_metric(f"opt.{u}.spot", f"{r.underlying} spot in chain snapshot", r.spot))
    _put(
        facts,
        plain_fact(
            "chain.stale",
            "chain snapshot is stale (older than the analytics freshness limit)",
            r.stale,
            source="tcc.analytics",
            as_of=r.chain_as_of,
        ),
    )
    for key, m in (
        ("iv30.vendor", r.iv30_vendor),
        ("iv30.internal", r.iv30_internal),
        ("iv30.vendor_interp", r.iv30_vendor_interpolated),
        ("term.slope_30d_minus_front", r.term_structure_slope),
        ("gex.total", r.gex_total),
        ("gex.call_wall", r.gex_call_wall),
        ("gex.put_wall", r.gex_put_wall),
        ("gex.zero_gamma", r.gex_zero_gamma),
        ("gex.oi_coverage_pct", r.gex_coverage_pct),
    ):
        _put(facts, fact_from_metric(f"opt.{key}", f"{r.underlying} {key.replace('.', ' ')}", m))
    for b in r.iv_rank:
        sid = "vix" if b.series.startswith("VIX") else b.series
        for key, m in (("current", b.current), ("rank", b.iv_rank), ("percentile", b.iv_percentile)):
            label = f"IV {key} of {b.series}" + (f" (proxy for {b.stands_in_for})" if b.stands_in_for else "")
            _put(facts, fact_from_metric(f"opt.ivrank.{sid}.{key}", label, m))
    for m in r.vendor_term_structure:
        sym = m.method.split(" ")[0].lower()
        _put(facts, fact_from_metric(f"opt.vix.{sym}", m.method, m))
    for e in r.expiries[:10]:
        p = f"opt.exp.{e.expiration.isoformat()}"
        for key, m in (
            ("forward", e.forward),
            ("atm_iv_vendor", e.atm_iv_vendor),
            ("atm_iv_internal", e.atm_iv_internal),
            ("expected_move_straddle", e.straddle),
            ("expected_move_straddle_pct", e.expected_move_straddle_pct),
            ("expected_move_1sd", e.expected_move_1sd),
            ("expected_move_range_low", e.range_1sd_low),
            ("expected_move_range_high", e.range_1sd_high),
            ("strike_16d_put", e.range_16d_put_strike),
            ("strike_16d_call", e.range_16d_call_strike),
            ("iv_25d_put", e.iv_25d_put),
            ("iv_25d_call", e.iv_25d_call),
            ("rr25", e.risk_reversal_25d),
            ("bf25", e.butterfly_25d),
            ("forward_vol", e.forward_vol_from_previous),
        ):
            _put(facts, fact_from_metric(f"{p}.{key}", f"{e.expiration} ({e.days}d) {key}", m))
    for key, m in r.hv.items():
        _put(facts, fact_from_metric(f"hv.{key}", f"{r.underlying} realized vol {key}", m))
    _put(facts, fact_from_metric("hv.hv20_percentile_1y", "HV20 percentile over 1y", r.hv20_percentile_1y))
    _put(facts, fact_from_metric("hv.iv_minus_hv20", "30d IV minus HV20", r.iv_hv_spread))
    return facts


def chain_facts_and_context(
    snapshot_id: str, chain: OptionChainSnapshot, stale: bool
) -> tuple[dict[str, Fact], ChainContext]:
    """Tradable contracts near the money (for the strategist), and the validator's quote index."""
    facts: dict[str, Fact] = {}
    quotes: dict[tuple[date, OptionRight, Decimal], tuple[float | None, float | None]] = {}
    spot = chain.underlying_price
    as_of = chain.provenance.as_of
    for q in chain.quotes:
        quotes[(q.contract.expiration, q.contract.right, q.contract.strike)] = (q.bid, q.ask)
    for exp in chain.expirations()[:CHAIN_FACT_EXPIRIES]:
        for q in chain.for_expiration(exp):
            k = float(q.contract.strike)
            otm = (q.contract.right == OptionRight.PUT and k <= spot) or (
                q.contract.right == OptionRight.CALL and k >= spot
            )
            m = mid(q)
            if not otm or abs(k / spot - 1) > CHAIN_FACT_BAND or m is None:
                continue
            r = "p" if q.contract.right == OptionRight.PUT else "c"
            delta = f", delta {q.delta:.3f}" if q.delta is not None else ""
            _put(
                facts,
                plain_fact(
                    f"chain.{exp.isoformat()}.{r}.{q.contract.strike.normalize():f}",
                    f"{exp} {q.contract.strike.normalize():f} {q.contract.right.value}: "
                    f"bid {q.bid} ask {q.ask}{delta}",
                    round(m, 4),
                    source="cboe_delayed",
                    kind=ValueKind.VENDOR,
                    unit="mid",
                    as_of=as_of,
                    stale=stale,
                ),
            )
    return facts, ChainContext(snapshot_id=snapshot_id, quotes=quotes)


def technical_fact_map(
    underlying: str, bars: list[DailyBar], as_of: datetime | None, stale: bool
) -> dict[str, Fact]:
    facts: dict[str, Fact] = {}
    for key, v in technical_facts(bars).items():
        _put(
            facts,
            plain_fact(
                f"tech.{key}",
                f"{underlying} {key} (daily bars)",
                round(v, 4) if v is not None else None,
                source="cboe_delayed+tcc.analytics.technicals",
                as_of=as_of,
                stale=stale,
                method="deterministic, from stored daily bars",
            ),
        )
    return facts


def macro_facts(
    events: list[dict[str, Any]],
    coverage: list[tuple[str, date, datetime, bool]],
    yields: dict[str, tuple[date, float]],
    now: datetime,
) -> dict[str, Fact]:
    facts: dict[str, Fact] = {}
    for i, e in enumerate(events[:25]):
        at = e["scheduled_at"].astimezone(NY)
        extra = []
        for key in ("consensus", "prior", "actual"):
            if e.get(key) is not None:
                extra.append(f"{key} {e[key]}{e.get('unit') or ''}")
        _put(
            facts,
            plain_fact(
                f"macro.event.{i:02d}",
                f"{at:%a %Y-%m-%d %H:%M} ET · {e['event_type']} · {e['importance']}"
                + (f" · {', '.join(extra)}" if extra else ""),
                str(e["name"]),
                source=str(e["source"]),
                kind=ValueKind.VENDOR,
                as_of=e.get("received_at"),
            ),
        )
    for event_type, through, refreshed, stale in coverage:
        _put(
            facts,
            plain_fact(
                f"macro.coverage.{event_type}",
                f"calendar coverage for {event_type} "
                f"(refreshed {refreshed.astimezone(NY):%Y-%m-%d %H:%M} ET)",
                through.isoformat(),
                source="tcc.calendar_coverage",
                as_of=refreshed,
                stale=stale,
            ),
        )
    for sid, (d, v) in yields.items():
        _put(
            facts,
            plain_fact(
                f"macro.yield.{sid.lower()}",
                f"FRED {sid} (%)",
                v,
                source="fred",
                kind=ValueKind.VENDOR,
                unit="%",
                as_of=datetime.combine(d, datetime.min.time(), NY),
                stale=(now.date() - d) > timedelta(days=5),
            ),
        )
    return facts


def account_facts(account: AccountState | None, policy: RiskPolicy, reason: str | None) -> dict[str, Fact]:
    """Minimized account context: budgets and structures only (see module docstring)."""
    facts: dict[str, Fact] = {}
    src = "tcc.risk.policy"
    _put(
        facts,
        plain_fact(
            "acct.allowed_underlyings",
            "allowed underlyings",
            ",".join(policy.allowed_underlyings),
            source=src,
        ),
    )
    _put(
        facts,
        plain_fact(
            "acct.allowed_strategies",
            "allowed strategies",
            ",".join(s.value for s in policy.allowed_strategies),
            source=src,
        ),
    )
    if account is None:
        _put(
            facts,
            plain_fact(
                "acct.budget_per_trade_usd", f"per-trade risk budget (unknown: {reason})", None, source=src
            ),
        )
        return facts
    per_trade = account.equity * policy.max_risk_per_trade_pct / 100
    day_limit = account.equity * policy.max_daily_loss_pct / 100
    day_loss = max(Decimal(0), -(account.realized_pnl_today + account.unrealized_pnl_today))
    _put(
        facts,
        plain_fact(
            "acct.environment", "account environment", account.environment.value, source="tcc.accounts"
        ),
    )
    _put(
        facts,
        plain_fact(
            "acct.budget_per_trade_usd",
            "max loss allowed per trade (USD)",
            float(round(per_trade, 2)),
            source=src,
            unit="USD",
        ),
    )
    _put(
        facts,
        plain_fact(
            "acct.budget_daily_remaining_usd",
            "remaining daily loss budget (USD)",
            float(round(max(Decimal(0), day_limit - day_loss), 2)),
            source=src,
            unit="USD",
        ),
    )
    _put(
        facts,
        plain_fact("acct.max_open_positions", "max open positions", policy.max_open_positions, source=src),
    )
    _put(
        facts,
        plain_fact(
            "acct.open_positions", "open positions", len(account.open_positions), source="tcc.accounts"
        ),
    )
    for i, p in enumerate(account.open_positions[:10]):
        st = p.strategy_type.value if p.strategy_type else "unclassified"
        desc = f"{p.underlying} {st} bias {p.bias.value}"
        if p.max_loss is not None:
            desc += f", max loss {p.max_loss}"
        _put(
            facts,
            plain_fact(f"acct.position.{i}", "open position (structure only)", desc, source="tcc.accounts"),
        )
    return facts


def risk_facts(decision: dict[str, Any]) -> tuple[dict[str, Fact], set[str]]:
    facts: dict[str, Fact] = {}
    src = "tcc.risk.engine"
    _put(facts, plain_fact("risk.verdict", "risk engine verdict", str(decision["verdict"]), source=src))
    non_pass = set()
    for r in decision["results"]:
        rid = r["rule_id"]
        _put(facts, plain_fact(f"risk.rule.{rid}.outcome", f"{rid} outcome", r["outcome"], source=src))
        _put(facts, plain_fact(f"risk.rule.{rid}.message", f"{rid} message", r["message"], source=src))
        if r.get("observed") is not None:
            _put(
                facts,
                plain_fact(f"risk.rule.{rid}.observed", f"{rid} observed", str(r["observed"]), source=src),
            )
        if r.get("limit") is not None:
            _put(facts, plain_fact(f"risk.rule.{rid}.limit", f"{rid} limit", str(r["limit"]), source=src))
        if r["outcome"] != RuleOutcome.PASS.value:
            non_pass.add(rid)
    return facts, non_pass


def pack(*parts: dict[str, Fact], refs: list[str]) -> EvidencePack:
    facts: dict[str, Fact] = {}
    for p in parts:
        facts.update(p)
    return EvidencePack(facts=facts, refs=sorted(set(refs)))
