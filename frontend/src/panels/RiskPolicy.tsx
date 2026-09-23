import { useAccount, usePolicy } from "../api/client";
import { ErrorBox, Loading } from "../components/common";
import { label, usd } from "../lib/format";

export function RiskPolicyPanel() {
  const { data, error, isLoading } = usePolicy();
  const account = useAccount();
  if (isLoading) return <Loading what="risk policy" />;
  if (error || !data) return <ErrorBox error={error} what="risk policy" />;
  const p = data.policy;
  const equity = Number(account.data?.account.equity ?? NaN);
  const realized = Number(account.data?.account.realized_pnl_today ?? 0);
  const unrealized = Number(account.data?.account.unrealized_pnl_today ?? 0);
  const perTrade = (equity * Number(p.max_risk_per_trade_pct)) / 100;
  const daily = (equity * Number(p.max_daily_loss_pct)) / 100;
  const lossToday = Math.max(0, -(realized + unrealized));
  const open = account.data?.account.open_positions.length ?? 0;
  return (
    <div className="panel">
      <div className="panel-body">
        <div className="section-title">Limits · {p.policy_id} v{p.version}</div>
        <div className="limit-row"><span>Proposals</span><span className="v" style={{ color: p.proposals_enabled ? "var(--up)" : "var(--down)" }}>{p.proposals_enabled ? "ENABLED" : "KILL SWITCH ON"}</span></div>
        <div className="limit-row"><span>Max risk / trade</span><span className="v">{p.max_risk_per_trade_pct}% = {usd(perTrade, 2)}</span></div>
        <div>
          <div className="limit-row" style={{ borderBottom: 0 }}><span>Max daily loss</span><span className="v">{p.max_daily_loss_pct}% = {usd(daily, 2)}</span></div>
          <div className="bar-track"><div className="bar-fill" style={{ width: `${Math.min(100, (lossToday / daily) * 100 || 0)}%` }} /></div>
          <div className="note">used today: {usd(lossToday, 2)} of {usd(daily, 2)}</div>
        </div>
        <div className="limit-row"><span>Open positions</span><span className="v">{open} / {p.max_open_positions}</span></div>
        <div className="limit-row"><span>No averaging down</span><span className="v">{p.no_averaging_down ? "ON" : "off"} · groups {p.underlying_groups.map((g) => g.join("/")).join(", ")}</span></div>
        <div className="limit-row"><span>Loss cooldown</span><span className="v">{p.revenge_trading.enabled ? `${p.revenge_trading.cooldown_minutes_after_loss} min · stop after ${p.revenge_trading.max_consecutive_losses_per_day} losses` : "off"}</span></div>
        <div className="limit-row"><span>Market data</span><span className="v">≤{p.market_data.max_snapshot_age_seconds}s old · delayed {p.market_data.allow_delayed_data ? "warn" : "reject"}</span></div>
        <div className="section-title">Event blackouts</div>
        {p.event_blackouts.map((r, i) => (
          <div className="limit-row" key={i}>
            <span>{r.event_types.map(label).join(", ").toUpperCase()}</span>
            <span className="v">−{r.minutes_before}m / +{r.minutes_after}m{r.block_if_before_expiration ? " · no holding through" : ""}</span>
          </div>
        ))}
        <div className="section-title">Allowed</div>
        <div className="note" style={{ marginTop: 0 }}>{p.allowed_underlyings.join(", ")} · {p.allowed_strategies.map(label).join(", ")}</div>
        <div className="note">
          fingerprint <span className="mono">{data.fingerprint.slice(0, 16)}…</span> · edit by creating a new version file; loaded versions are immutable.
        </div>
      </div>
    </div>
  );
}
