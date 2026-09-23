import { useAnalytics, useViolations } from "../api/client";
import type { Stats } from "../api/types";
import { ErrorBox, Loading } from "../components/common";
import { ProfilePicker } from "../components/ProfilePicker";
import { label, num, usd } from "../lib/format";
import { useJournalProfile } from "../state/profile";

function Row({ k, s }: { k: string; s: Stats }) {
  return (
    <tr>
      <td style={{ textAlign: "left" }}>{label(k)}</td>
      <td>{s.trades}</td>
      <td>{s.win_rate === null ? "—" : `${Math.round(Number(s.win_rate) * 100)}%`}</td>
      <td className={Number(s.net_pnl) >= 0 ? "up" : "down"}>{usd(s.net_pnl, 2)}</td>
      <td>{s.expectancy === null ? "—" : usd(s.expectancy, 2)}</td>
      <td>{s.profit_factor ?? "—"}</td>
    </tr>
  );
}

export function JournalAnalyticsPanel() {
  const profile = useJournalProfile();
  const a = useAnalytics(profile);
  const v = useViolations(profile);
  const counts = new Map<string, number>();
  for (const x of v.data ?? []) {
    if (x.kind !== "unverifiable") counts.set(x.rule_id, (counts.get(x.rule_id) ?? 0) + 1);
  }
  return (
    <div className="panel">
      <div className="panel-toolbar">
        <ProfilePicker />
      </div>
      <div className="panel-body">
        {a.isLoading && <Loading what="analytics" />}
        {a.error && <ErrorBox error={a.error} what="analytics" />}
        {a.data && (
          <>
            <div className="kv" style={{ marginTop: 0 }}>
              <div><div className="k">Closed trades</div><div className="v">{a.data.overall.trades}</div></div>
              <div><div className="k">Win rate</div><div className="v">{a.data.overall.win_rate === null ? "—" : `${Math.round(Number(a.data.overall.win_rate) * 100)}%`}</div></div>
              <div><div className="k">Net P/L</div><div className={`v ${Number(a.data.overall.net_pnl) >= 0 ? "up" : "down"}`}>{usd(a.data.overall.net_pnl, 2)}</div></div>
              <div><div className="k">Expectancy</div><div className="v">{a.data.overall.expectancy ? usd(a.data.overall.expectancy, 2) : "—"}</div></div>
              <div><div className="k">Profit factor</div><div className="v">{a.data.overall.profit_factor ?? "—"}</div></div>
              <div><div className="k">Max drawdown</div><div className="v down">{usd(a.data.overall.max_drawdown, 2)}</div></div>
              <div><div className="k">Open trades</div><div className="v">{a.data.open_trades} · {a.data.open_max_loss ? usd(a.data.open_max_loss, 0) : "undefined risk"}</div></div>
              <div><div className="k">Needs review</div><div className="v warn">{a.data.needs_review}</div></div>
            </div>
            <div className="section-title">Rule discipline</div>
            <div className="limit-row"><span>Trades with violations</span><span className="v">{a.data.trades_with_violations}</span></div>
            <div className="limit-row"><span>P/L with violations vs clean</span><span className="v">{usd(a.data.pnl_with_violations, 2)} / {usd(a.data.pnl_without_violations, 2)}</span></div>
            {[...counts.entries()].map(([rule, n]) => (
              <div className="limit-row" key={rule}><span className="mono">{rule}</span><span className="v">{num(n, 0)}</span></div>
            ))}
            {[["By strategy", a.data.by_strategy], ["By DTE", a.data.by_dte_bucket], ["By underlying", a.data.by_underlying]].map(
              ([title, group]) => (
                <div key={title as string}>
                  <div className="section-title">{title as string}</div>
                  <table className="chain">
                    <thead><tr><th style={{ textAlign: "left" }}>GROUP</th><th>N</th><th>WIN%</th><th>NET</th><th>EXP.</th><th>PF</th></tr></thead>
                    <tbody>
                      {Object.entries(group as Record<string, Stats>).map(([k, s]) => <Row key={k} k={k} s={s} />)}
                    </tbody>
                  </table>
                </div>
              ),
            )}
            <div className="note">Computed per profile ({a.data.environment}); development and live trades are never combined.</div>
          </>
        )}
      </div>
    </div>
  );
}
