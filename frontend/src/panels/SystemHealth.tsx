import { useStatus } from "../api/client";
import { ErrorBox, Loading, useNow } from "../components/common";
import { ageSeconds, humanAge, label } from "../lib/format";

export function SystemHealth() {
  const { data, error, isLoading } = useStatus();
  const now = useNow(5000);
  if (isLoading) return <Loading what="system status" />;
  if (error || !data) return <ErrorBox error={error} what="system status" />;
  const br = data.broker;
  return (
    <div className="panel">
      <div className="panel-body">
        <div className="section-title">Ingestion jobs</div>
        <ul className="list" style={{ margin: "0 -10px" }}>
          {data.ingestion.map((j) => (
            <li key={j.name}>
              <span className={`tag ${j.last_error ? "fail" : j.healthy ? "pass" : "skipped"}`}>{j.last_error ? "error" : j.healthy ? "ok" : "idle"}</span>
              <span className="grow">
                <div>{label(j.name)} <span className="faint mono" style={{ fontSize: 11 }}>{j.source}</span></div>
                <div className="faint" style={{ fontSize: 11 }}>{j.last_error ?? j.last_detail ?? "not run yet"}</div>
              </span>
              <span className="mono faint" style={{ fontSize: 11, textAlign: "right" }}>
                every {humanAge(j.interval_seconds)}
                <br />
                {j.last_success_at ? `ok ${humanAge(ageSeconds(j.last_success_at, now))} ago` : "—"}
              </span>
            </li>
          ))}
        </ul>
        <div className="section-title">Broker gateway</div>
        <div className="limit-row"><span>Mode</span><span className="v" style={{ color: "var(--up)" }}>READ-ONLY</span></div>
        <div className="limit-row"><span>Execution</span><span className="v" style={{ color: "var(--text-dim)" }}>{br.execution}</span></div>
        <div className="limit-row">
          <span>Robinhood MCP</span>
          <span className="v" style={{ color: br.connected ? "var(--up)" : "var(--text-dim)" }}>
            {br.connected ? "connected" : br.configured ? `unavailable: ${br.error}` : "not configured (no backend URL/token yet)"}
          </span>
        </div>
        <div className="note">
          Allowlisted read tools ({br.allowed_tools.length}): <span className="mono">{br.allowed_tools.join(", ")}</span>
        </div>
        {br.blocked_tools.length > 0 && <div className="note">Blocked on server: {br.blocked_tools.length} write/unknown tools</div>}
        <div className="section-title">Data sources</div>
        {data.data_sources.map((s) => (
          <div className="limit-row" key={s.id}>
            <span className="mono">{s.id}</span>
            <span className="v" style={{ color: "var(--text-dim)" }}>
              {s.provides}
              {s.quality ? ` · ${s.quality}` : ""}
              {s.key_required ? (s.configured ? " · configured" : " · key not set") : ""}
            </span>
          </div>
        ))}
        <div className="note">
          API bound to {data.bind.host}:{data.bind.port} · backend v{data.version}
        </div>
      </div>
    </div>
  );
}
