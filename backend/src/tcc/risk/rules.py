"""Individual risk rules.

Each rule is a pure function ``(RuleContext) -> RuleResult``. Rules fail closed: when a
rule cannot be evaluated (e.g. the structure is invalid so max loss is unknown) it
returns FAIL or SKIPPED-with-rejection, never PASS.

To add a rule: write the function, then append it to ``RULES`` in the order it should
appear in the decision report.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta
from decimal import ROUND_DOWN, Decimal

from tcc.domain.provenance import DataQuality
from tcc.domain.strategies import StructureMetrics
from tcc.risk.models import (
    AccountEnvironment,
    AccountState,
    MarketContext,
    RuleOutcome,
    RuleResult,
    TradeProposal,
)
from tcc.risk.policy import RiskPolicy

CENT = Decimal("0.01")
UNKNOWN = "unknown"
"""``observed`` marker for a FAIL caused by missing information rather than a breach."""


def money(x: Decimal) -> Decimal:
    return x.quantize(CENT)


@dataclass(frozen=True)
class RuleContext:
    proposal: TradeProposal
    account: AccountState
    market: MarketContext
    policy: RiskPolicy
    metrics: StructureMetrics | None
    structure_problems: tuple[str, ...]

    @property
    def per_trade_budget(self) -> Decimal:
        return money(self.account.equity * self.policy.max_risk_per_trade_pct / 100)

    @property
    def daily_loss_limit(self) -> Decimal:
        return money(self.account.equity * self.policy.max_daily_loss_pct / 100)

    @property
    def current_daily_loss(self) -> Decimal:
        pnl = self.account.realized_pnl_today + self.account.unrealized_pnl_today
        return money(max(Decimal(0), -pnl))


Rule = Callable[[RuleContext], RuleResult]


def _r(
    rule_id: str, outcome: RuleOutcome, message: str, observed: object = None, limit: object = None
) -> RuleResult:
    return RuleResult(
        rule_id=rule_id,
        outcome=outcome,
        message=message,
        observed=None if observed is None else str(observed),
        limit=None if limit is None else str(limit),
    )


def kill_switch(c: RuleContext) -> RuleResult:
    if not c.policy.proposals_enabled:
        return _r("kill_switch", RuleOutcome.FAIL, "Proposals are disabled by policy (kill switch on).")
    return _r("kill_switch", RuleOutcome.PASS, "Proposals enabled.")


def account_sane(c: RuleContext) -> RuleResult:
    if c.account.equity <= 0:
        return _r("account_sane", RuleOutcome.FAIL, "Account equity must be positive.", c.account.equity)
    return _r("account_sane", RuleOutcome.PASS, f"Equity {money(c.account.equity)} ({c.account.source}).")


def underlying_allowed(c: RuleContext) -> RuleResult:
    u = c.proposal.structure.underlying
    if u not in c.policy.allowed_underlyings:
        return _r(
            "underlying_allowed",
            RuleOutcome.FAIL,
            f"{u} is not an allowed underlying.",
            u,
            ",".join(c.policy.allowed_underlyings),
        )
    return _r("underlying_allowed", RuleOutcome.PASS, f"{u} allowed.")


def strategy_allowed(c: RuleContext) -> RuleResult:
    st = c.proposal.structure.strategy_type
    if st not in c.policy.allowed_strategies:
        return _r("strategy_allowed", RuleOutcome.FAIL, f"{st} is not an allowed strategy.", st)
    return _r("strategy_allowed", RuleOutcome.PASS, f"{st} allowed.")


def structure_valid(c: RuleContext) -> RuleResult:
    if c.metrics is None:
        return _r(
            "structure_valid",
            RuleOutcome.FAIL,
            "Invalid structure: " + "; ".join(c.structure_problems),
        )
    return _r(
        "structure_valid",
        RuleOutcome.PASS,
        f"Defined-risk {c.metrics.strategy_type}, width {c.metrics.width}, "
        f"max loss/unit {money(c.metrics.max_loss_per_unit)}.",
    )


def expiration_valid(c: RuleContext) -> RuleResult:
    exp_dt = c.proposal.structure.expiration_datetime()
    if exp_dt <= c.market.now:
        return _r(
            "expiration_valid",
            RuleOutcome.FAIL,
            "Position would already be expired/settled.",
            c.market.now.isoformat(),
            exp_dt.isoformat(),
        )
    return _r("expiration_valid", RuleOutcome.PASS, f"Settles {exp_dt.isoformat()}.")


def max_risk_per_trade(c: RuleContext) -> RuleResult:
    if c.metrics is None:
        return _r("max_risk_per_trade", RuleOutcome.SKIPPED, "Max loss unknown (invalid structure).")
    loss = money(c.metrics.total_max_loss)
    budget = c.per_trade_budget
    if loss > budget:
        return _r(
            "max_risk_per_trade",
            RuleOutcome.FAIL,
            f"Max loss {loss} exceeds per-trade limit {budget} "
            f"({c.policy.max_risk_per_trade_pct}% of equity).",
            loss,
            budget,
        )
    return _r("max_risk_per_trade", RuleOutcome.PASS, f"Max loss {loss} within {budget}.", loss, budget)


def max_daily_loss(c: RuleContext) -> RuleResult:
    limit = c.daily_loss_limit
    current = c.current_daily_loss
    if current >= limit:
        return _r(
            "max_daily_loss",
            RuleOutcome.FAIL,
            f"Daily loss limit reached: down {current} today, limit {limit}. No new trades today.",
            current,
            limit,
        )
    if c.policy.daily_budget_includes_new_trade:
        if c.metrics is None:
            return _r("max_daily_loss", RuleOutcome.SKIPPED, "Max loss unknown (invalid structure).")
        worst = money(current + c.metrics.total_max_loss)
        if worst > limit:
            return _r(
                "max_daily_loss",
                RuleOutcome.FAIL,
                f"If this trade hits max loss, today's loss would be {worst}, above the daily limit {limit} "
                f"(remaining budget {money(limit - current)}).",
                worst,
                limit,
            )
    return _r("max_daily_loss", RuleOutcome.PASS, f"Down {current} today; limit {limit}.", current, limit)


def max_open_positions(c: RuleContext) -> RuleResult:
    n = len(c.account.open_positions)
    cap = c.policy.max_open_positions
    if n + 1 > cap:
        return _r(
            "max_open_positions",
            RuleOutcome.FAIL,
            f"{n} positions already open; limit is {cap}.",
            n + 1,
            cap,
        )
    return _r("max_open_positions", RuleOutcome.PASS, f"{n} open; would become {n + 1} of {cap}.", n + 1, cap)


def no_averaging_down(c: RuleContext) -> RuleResult:
    if not c.policy.no_averaging_down:
        return _r("no_averaging_down", RuleOutcome.SKIPPED, "Disabled by policy.")
    if c.metrics is None:
        return _r("no_averaging_down", RuleOutcome.SKIPPED, "Bias unknown (invalid structure).")
    group = c.policy.exposure_group(c.proposal.structure.underlying)
    same = [p for p in c.account.open_positions if p.underlying.upper() in group and p.bias == c.metrics.bias]
    unknown = [p for p in same if p.unrealized_pnl is None]
    losers = [p for p in same if p.unrealized_pnl is not None and p.unrealized_pnl < 0]
    label = "/".join(sorted(group))
    if losers:
        ids = ",".join(p.position_id for p in losers)
        return _r(
            "no_averaging_down",
            RuleOutcome.FAIL,
            f"Adding {c.metrics.bias} exposure to {label} while same-direction position(s) {ids} "
            "are losing is averaging down.",
            ids,
        )
    if unknown:
        ids = ",".join(p.position_id for p in unknown)
        return _r(
            "no_averaging_down",
            RuleOutcome.FAIL,
            f"Cannot verify: unrealized P/L unknown for same-direction {label} position(s) {ids}. "
            "Failing closed.",
            UNKNOWN,
        )
    return _r(
        "no_averaging_down", RuleOutcome.PASS, "No losing same-direction position in this exposure group."
    )


def revenge_trading(c: RuleContext) -> RuleResult:
    rp = c.policy.revenge_trading
    if not rp.enabled:
        return _r("revenge_trading", RuleOutcome.SKIPPED, "Disabled by policy.")
    trades = sorted(c.account.closed_trades_today, key=lambda t: t.closed_at)
    streak = 0
    for t in reversed(trades):
        if t.realized_pnl < 0:
            streak += 1
        else:
            break
    if streak >= rp.max_consecutive_losses_per_day:
        return _r(
            "revenge_trading",
            RuleOutcome.FAIL,
            f"{streak} consecutive losing trades today; stopped for the day.",
            streak,
            rp.max_consecutive_losses_per_day,
        )
    if trades and trades[-1].realized_pnl < 0:
        until = trades[-1].closed_at + timedelta(minutes=rp.cooldown_minutes_after_loss)
        if c.market.now < until:
            mins = int((until - c.market.now).total_seconds() // 60) + 1
            return _r(
                "revenge_trading",
                RuleOutcome.FAIL,
                f"Cooldown after a losing trade: ~{mins} more minute(s) (until {until.isoformat()}).",
                c.market.now.isoformat(),
                until.isoformat(),
            )
    return _r("revenge_trading", RuleOutcome.PASS, "No active loss cooldown.")


def event_blackout(c: RuleContext) -> RuleResult:
    if not c.policy.event_blackouts:
        return _r("event_blackout", RuleOutcome.SKIPPED, "No blackout windows configured.")
    now = c.market.now
    exp_dt = c.proposal.structure.expiration_datetime()
    hits: list[str] = []
    for rule in c.policy.event_blackouts:
        for ev in c.market.events:
            if ev.event_type not in rule.event_types:
                continue
            start = ev.scheduled_at - timedelta(minutes=rule.minutes_before)
            end = ev.scheduled_at + timedelta(minutes=rule.minutes_after)
            if start <= now <= end:
                hits.append(f"inside blackout for {ev.name} at {ev.scheduled_at.isoformat()}")
            elif rule.block_if_before_expiration and now < ev.scheduled_at <= exp_dt:
                hits.append(f"position would be open through {ev.name} at {ev.scheduled_at.isoformat()}")
    if hits:
        return _r("event_blackout", RuleOutcome.FAIL, "; ".join(sorted(set(hits))))
    return _r("event_blackout", RuleOutcome.PASS, "No blackout window applies.")


def calendar_coverage(c: RuleContext) -> RuleResult:
    """Blackouts can only be enforced for event types a calendar source actually covers,
    through the position's expiration, refreshed recently. Missing or stale coverage means
    the calendar is UNKNOWN; it is never treated as "no events"."""
    cp = c.policy.calendar
    needed = c.policy.blackout_event_types()
    if not needed:
        return _r("calendar_coverage", RuleOutcome.SKIPPED, "No blackout event types configured.")
    expiration = c.proposal.structure.expiration
    max_age = timedelta(hours=cp.max_coverage_age_hours)
    ok: set[str] = set()
    stale: set[str] = set()
    for cov in c.market.calendar_coverage:
        if cov.event_type not in needed or cov.covered_through < expiration:
            continue
        if c.market.now - cov.refreshed_at > max_age:
            stale.add(cov.event_type.value)
        else:
            ok.add(cov.event_type.value)
    missing = sorted({t.value for t in needed} - ok)
    if missing:
        outcome = RuleOutcome.FAIL if cp.require_coverage else RuleOutcome.WARN
        detail = []
        stale_only = sorted(set(missing) & stale)
        absent = sorted(set(missing) - stale)
        if absent:
            detail.append("no calendar source covers " + ", ".join(absent) + f" through {expiration}")
        if stale_only:
            detail.append(
                "coverage older than " + f"{cp.max_coverage_age_hours}h for " + ", ".join(stale_only)
            )
        return _r(
            "calendar_coverage",
            outcome,
            "Economic calendar unknown ("
            + "; ".join(detail)
            + "). Event blackouts cannot be verified"
            + ("; failing safe." if outcome == RuleOutcome.FAIL else "."),
            ",".join(missing),
        )
    return _r("calendar_coverage", RuleOutcome.PASS, f"Blackout event types covered through {expiration}.")


def account_data_fresh(c: RuleContext) -> RuleResult:
    a = c.account
    ap = c.policy.account
    if a.environment == AccountEnvironment.DEVELOPMENT:
        if not ap.allow_development_profile:
            return _r(
                "account_data_fresh", RuleOutcome.FAIL, "Development profiles are not allowed by policy."
            )
        return _r(
            "account_data_fresh",
            RuleOutcome.WARN,
            f"Evaluated against DEVELOPMENT profile '{a.profile_id}' ({a.source}), not a live account.",
        )
    if a.snapshot_as_of is None:
        return _r("account_data_fresh", RuleOutcome.FAIL, "Broker account snapshot time unknown.", UNKNOWN)
    age = (c.market.now - a.snapshot_as_of).total_seconds()
    if age > ap.max_snapshot_age_seconds:
        return _r(
            "account_data_fresh",
            RuleOutcome.FAIL,
            f"{a.environment.value} account snapshot is {int(age)}s old; "
            f"limit {ap.max_snapshot_age_seconds}s. "
            "Sync the account before evaluating.",
            int(age),
            ap.max_snapshot_age_seconds,
        )
    return _r(
        "account_data_fresh",
        RuleOutcome.PASS,
        f"{a.environment.value.upper()} account '{a.profile_id}' snapshot {int(age)}s old.",
    )


def market_data_fresh(c: RuleContext) -> RuleResult:
    mp = c.policy.market_data
    if c.market.snapshot_as_of is None or c.market.snapshot_quality is None:
        return _r("market_data_fresh", RuleOutcome.FAIL, "Proposal is not tied to a known market snapshot.")
    age = (c.market.now - c.market.snapshot_as_of).total_seconds()
    if age > mp.max_snapshot_age_seconds:
        return _r(
            "market_data_fresh",
            RuleOutcome.FAIL,
            f"Market snapshot is {int(age)}s old; limit {mp.max_snapshot_age_seconds}s.",
            int(age),
            mp.max_snapshot_age_seconds,
        )
    if c.market.snapshot_quality == DataQuality.DELAYED:
        if not mp.allow_delayed_data:
            return _r(
                "market_data_fresh", RuleOutcome.FAIL, "Priced off delayed data; policy requires real-time."
            )
        return _r(
            "market_data_fresh",
            RuleOutcome.WARN,
            "Priced off DELAYED data (typically 15 min). Re-price on a real-time quote before acting.",
        )
    return _r(
        "market_data_fresh", RuleOutcome.PASS, f"Snapshot {int(age)}s old ({c.market.snapshot_quality})."
    )


RULES: tuple[Rule, ...] = (
    kill_switch,
    account_sane,
    underlying_allowed,
    strategy_allowed,
    structure_valid,
    expiration_valid,
    max_risk_per_trade,
    max_daily_loss,
    max_open_positions,
    no_averaging_down,
    revenge_trading,
    event_blackout,
    calendar_coverage,
    market_data_fresh,
    account_data_fresh,
)


def sizing_guidance(c: RuleContext) -> tuple[Decimal, Decimal, int] | None:
    """Return (per-trade budget, remaining daily budget, max units) or None if unknown."""
    if c.metrics is None or c.metrics.max_loss_per_unit <= 0:
        return None
    remaining = max(Decimal(0), c.daily_loss_limit - c.current_daily_loss)
    cap = (
        min(c.per_trade_budget, remaining) if c.policy.daily_budget_includes_new_trade else c.per_trade_budget
    )
    units = int((cap / c.metrics.max_loss_per_unit).to_integral_value(rounding=ROUND_DOWN))
    return c.per_trade_budget, money(remaining), max(0, units)
