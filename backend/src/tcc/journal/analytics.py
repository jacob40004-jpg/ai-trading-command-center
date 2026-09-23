"""Journal analytics (pure). Always computed per profile: never mixes environments."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Callable
from decimal import ROUND_HALF_UP, Decimal

from pydantic import BaseModel, ConfigDict

from tcc.journal.models import JournalTrade, Outcome, TradeStatus

ZERO = Decimal(0)


class Stats(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    trades: int
    wins: int
    losses: int
    scratches: int
    win_rate: Decimal | None
    net_pnl: Decimal
    gross_profit: Decimal
    gross_loss: Decimal
    avg_win: Decimal | None
    avg_loss: Decimal | None
    expectancy: Decimal | None
    profit_factor: Decimal | None
    largest_win: Decimal | None
    largest_loss: Decimal | None
    max_drawdown: Decimal


class JournalAnalytics(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    profile_id: str
    environment: str
    overall: Stats
    by_strategy: dict[str, Stats]
    by_underlying: dict[str, Stats]
    by_dte_bucket: dict[str, Stats]
    open_trades: int
    open_max_loss: Decimal | None
    """Sum of defined max losses of open trades (None if any open trade is undefined-risk)."""
    needs_review: int
    trades_with_violations: int
    pnl_with_violations: Decimal
    pnl_without_violations: Decimal


def _q(x: Decimal) -> Decimal:
    return x.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def stats(trades: list[JournalTrade]) -> Stats:
    closed = sorted(
        (t for t in trades if t.status == TradeStatus.CLOSED and t.realized_pnl is not None),
        key=lambda t: t.closed_at or t.opened_at,
    )
    pnls = [t.realized_pnl for t in closed if t.realized_pnl is not None]
    wins = [p for p in pnls if p > 0]
    losses = [p for p in pnls if p < 0]
    gp, gl = sum(wins, ZERO), sum(losses, ZERO)
    n = len(pnls)
    peak = cum = dd = ZERO
    for p in pnls:
        cum += p
        peak = max(peak, cum)
        dd = max(dd, peak - cum)
    return Stats(
        trades=n,
        wins=len(wins),
        losses=len(losses),
        scratches=sum(1 for t in closed if t.outcome == Outcome.SCRATCH),
        win_rate=_q(Decimal(len(wins)) / n) if n else None,
        net_pnl=_q(gp + gl),
        gross_profit=_q(gp),
        gross_loss=_q(gl),
        avg_win=_q(gp / len(wins)) if wins else None,
        avg_loss=_q(gl / len(losses)) if losses else None,
        expectancy=_q((gp + gl) / n) if n else None,
        profit_factor=_q(gp / -gl) if gl < 0 else None,
        largest_win=max(wins) if wins else None,
        largest_loss=min(losses) if losses else None,
        max_drawdown=_q(dd),
    )


def dte_bucket(t: JournalTrade) -> str:
    days = (t.expiration - t.opened_at.date()).days
    if days <= 0:
        return "0DTE"
    if days <= 7:
        return "1-7 DTE"
    if days <= 30:
        return "8-30 DTE"
    return ">30 DTE"


def analyze(
    profile_id: str, environment: str, trades: list[JournalTrade], violating_trade_ids: set[object]
) -> JournalAnalytics:
    if any(t.profile_id != profile_id for t in trades):
        raise ValueError("analytics input mixes profiles")

    def grouped(key: Callable[[JournalTrade], str]) -> dict[str, Stats]:
        g: dict[str, list[JournalTrade]] = defaultdict(list)
        for t in trades:
            g[key(t)].append(t)
        return {k: stats(v) for k, v in sorted(g.items())}

    open_ = [t for t in trades if t.status == TradeStatus.OPEN]
    open_loss = (
        None
        if any(t.max_loss is None for t in open_)
        else _q(sum(((t.max_loss or ZERO) for t in open_), ZERO))
    )
    closed = [t for t in trades if t.status == TradeStatus.CLOSED and t.realized_pnl is not None]
    viol = [t for t in closed if t.trade_id in violating_trade_ids]
    clean = [t for t in closed if t.trade_id not in violating_trade_ids]
    return JournalAnalytics(
        profile_id=profile_id,
        environment=environment,
        overall=stats(trades),
        by_strategy=grouped(lambda t: t.strategy_type.value if t.strategy_type else "unclassified"),
        by_underlying=grouped(lambda t: t.underlying),
        by_dte_bucket=grouped(dte_bucket),
        open_trades=len(open_),
        open_max_loss=open_loss,
        needs_review=sum(1 for t in trades if t.status == TradeStatus.NEEDS_REVIEW),
        trades_with_violations=len({t.trade_id for t in trades} & violating_trade_ids),
        pnl_with_violations=_q(sum(((t.realized_pnl or ZERO) for t in viol), ZERO)),
        pnl_without_violations=_q(sum(((t.realized_pnl or ZERO) for t in clean), ZERO)),
    )
