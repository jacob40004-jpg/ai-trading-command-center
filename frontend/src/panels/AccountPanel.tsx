import { useAccount, useBridgeStatus, useBrokerAccount, useBrokerPositions, useProfiles, useReconciliation } from "../api/client";
import { ErrorBox, Loading, useNow } from "../components/common";
import { EnvBadge } from "../components/ProfilePicker";
import { ageSeconds, etDateTime, humanAge, label, usd } from "../lib/format";

export function AccountPanel() {
  const profiles = useProfiles();
  const account = useAccount();
  const bridge = useBridgeStatus();
  const now = useNow(10_000);
  const broker = profiles.data?.profiles.find((p) => p.kind === "broker_snapshot");
  const bid = broker?.profile_id ?? "robinhood_live";
  const snap = useBrokerAccount(bid, !!broker);
  const pos = useBrokerPositions(bid, !!broker);
  const rec = useReconciliation(bid, !!broker);
  const active = profiles.data?.profiles.find((p) => p.profile_id === profiles.data?.active_risk_profile);
  return (
    <div className="panel">
      <div className="panel-body">
        <div className="section-title">Risk engine evaluates against</div>
        {active && (
          <div className="limit-row">
            <span>{active.display_name}</span>
            <span className="v"><EnvBadge env={active.environment} /></span>
          </div>
        )}
        {account.error && <ErrorBox error={account.error} what="active account" />}
        {account.data && (
          <div className="note" style={{ marginTop: 2 }}>
            equity basis {usd(account.data.account.equity, 2)} · {account.data.note}
          </div>
        )}

        {broker && (
          <>
            <div className="section-title">{broker.display_name} (read-only snapshot)</div>
            {snap.isLoading && <Loading what="broker snapshot" />}
            {snap.data && !snap.data.snapshot && <div className="note warn">{snap.data.message}</div>}
            {snap.data?.snapshot && (
              <>
                <div className="kv" style={{ marginTop: 0 }}>
                  <div><div className="k">Account</div><div className="v">{snap.data.snapshot.account_label}</div></div>
                  <div><div className="k">Equity</div><div className="v">{usd(snap.data.snapshot.equity, 2)}</div></div>
                  {snap.data.today?.known ? (
                    <>
                      <div><div className="k">Today P/L</div><div className={`v ${Number(snap.data.today.day_pnl) >= 0 ? "up" : "down"}`}>{usd(snap.data.today.day_pnl, 2)}</div></div>
                      <div>
                        <div className="k">Start-of-day equity</div>
                        <div className="v" title={snap.data.today.basis === "components" ? "Computed: broker realized P/L today + open legs' change since the official prior close" : "Broker-reported prior close"}>
                          {usd(snap.data.today.start_of_day_equity, 2)} <span className="muted">{snap.data.today.basis === "components" ? "(computed)" : "(broker)"}</span>
                        </div>
                      </div>
                    </>
                  ) : (
                    <div><div className="k">Today P/L</div><div className="v down" title={snap.data.today?.reason}>UNKNOWN · live evaluation refused</div></div>
                  )}
                  <div><div className="k">Buying power</div><div className="v">{usd(snap.data.snapshot.buying_power, 2)}</div></div>
                  <div>
                    <div className="k">Snapshot age</div>
                    <div className={`v ${snap.data.fresh ? "up" : "down"}`}>
                      {humanAge(ageSeconds(snap.data.snapshot.as_of, now))} {snap.data.fresh ? "" : "· STALE"}
                    </div>
                  </div>
                </div>
              </>
            )}
            <div className="section-title">Positions</div>
            {pos.data && !pos.data.positions.length && <div className="note">No positions in the latest snapshot.</div>}
            <ul className="list" style={{ margin: "0 -10px" }}>
              {(pos.data?.positions ?? []).map((p) => (
                <li key={p.position_id}>
                  <span className={`tag ${p.defined_risk ? "skipped" : "fail"}`}>{p.defined_risk ? p.bias : "UNDEFINED"}</span>
                  <span className="grow">
                    <b>{p.underlying}</b> {label(p.label)}{" "}
                    <span className="mono dim">
                      {p.legs.map((l) => `${l.side === "short" ? "-" : "+"}${Number(l.strike)}${(l.right ?? "e")[0]!.toUpperCase()}`).join(" ")}
                    </span>
                  </span>
                  <span className="mono" style={{ textAlign: "right" }}>
                    max loss {p.max_loss ? usd(p.max_loss, 0) : "∞"}
                    <br />
                    <span className={p.unrealized_pnl === null ? "faint" : Number(p.unrealized_pnl) >= 0 ? "up" : "down"}>
                      {p.unrealized_pnl === null ? "P/L unknown" : usd(p.unrealized_pnl, 2)}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            {rec.data && (
              <div className="note">
                reconciliation: {rec.data.matched.length} matched · {rec.data.positions_without_journal_trade.length} position(s) not in journal ·{" "}
                {rec.data.journal_trades_without_position.length} open journal trade(s) without a position
              </div>
            )}
          </>
        )}

        <div className="section-title">Connector bridge (inbound, data-only)</div>
        {bridge.data && (
          <>
            <div className="limit-row">
              <span>Status</span>
              <span className="v" style={{ color: bridge.data.enabled ? "var(--up)" : "var(--warn)" }}>
                {bridge.data.enabled ? "enabled (token required)" : "disabled (set TCC_BRIDGE_TOKEN + TCC_ACCOUNT_HASH_SALT)"}
              </span>
            </div>
            <div className="note">{bridge.data.direction}</div>
            <ul className="list" style={{ margin: "0 -10px" }}>
              {bridge.data.recent.slice(0, 6).map((r) => (
                <li key={r.import_id}>
                  <span className="tag pass">{r.kind.replace("_", " ")}</span>
                  <span className="grow faint" style={{ fontSize: 11 }}>
                    {r.source} · {r.profile_id} · {r.record_count} record(s){r.warnings.length ? ` · ${r.warnings[0]}` : ""}
                  </span>
                  <span className="mono faint" style={{ fontSize: 11 }}>{etDateTime(r.received_at)} ET</span>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
