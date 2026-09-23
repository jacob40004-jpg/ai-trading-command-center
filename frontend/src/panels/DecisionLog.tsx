import { useDecisions } from "../api/client";
import { ErrorBox, Loading } from "../components/common";
import { etDateTime, label, usd } from "../lib/format";

export function DecisionLog() {
  const { data, error, isLoading } = useDecisions();
  if (isLoading) return <Loading what="decisions" />;
  if (error || !data) return <ErrorBox error={error} what="decisions" />;
  if (!data.length) return <div className="empty">No proposals evaluated yet. Every evaluation is stored here permanently (append-only).</div>;
  return (
    <div className="panel">
      <div className="panel-body flush">
        <ul className="list">
          {data.map((d) => {
            const failed = d.results.filter((r) => r.outcome === "fail").map((r) => r.rule_id);
            const legs = d.structure.legs.map((l) => `${l.side === "sell" ? "-" : "+"}${l.strike}${l.right[0]!.toUpperCase()}`).join(" ");
            return (
              <li key={d.decision_id}>
                <span className={`tag ${d.verdict === "approved" ? "pass" : "fail"}`}>{d.verdict}</span>
                <span className="grow">
                  <div>
                    <b>{d.underlying}</b> {label(d.strategy_type)} <span className="mono dim">{legs}</span> ×{d.structure.quantity} @ {d.structure.limit_price}
                  </div>
                  <div className="faint" style={{ fontSize: 11 }}>
                    {failed.length ? `failed: ${failed.join(", ")}` : "all hard limits passed"} · {d.origin} · {d.account_source} · policy v{d.policy_version}
                  </div>
                </span>
                <span className="mono faint" style={{ fontSize: 11, textAlign: "right" }}>
                  {etDateTime(d.evaluated_at)} ET
                  <br />
                  max loss {usd(d.metrics?.total_max_loss ?? null, 2)}
                </span>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
