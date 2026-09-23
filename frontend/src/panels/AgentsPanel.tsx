import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, useAgentRun, useAgentRuns, useAgentStatus } from "../api/client";
import { ErrorBox, Loading } from "../components/common";
import { etDateTime, num } from "../lib/format";
import { useBuilder } from "../state/builder";

function statusClass(s: string): string {
  if (s === "ok" || s === "completed" || s === "decided_approved") return "ok";
  if (s === "skipped" || s === "no_trade" || s.startsWith("decided_")) return "warn";
  return "bad";
}

function RunDetail({ id }: { id: string }) {
  const { data, error, isLoading } = useAgentRun(id);
  if (isLoading) return <Loading what="run" />;
  if (error || !data) return <ErrorBox error={error} what="run" />;
  const { run, steps } = data;
  const strategist = run.summary.strategist as { decision?: string; proposal?: { strategy_type: string; legs: { side: string; strike: string; right: string; expiration: string }[]; limit_price: string } } | undefined;
  const rejections = run.summary.proposal_rejections as string[] | undefined;
  const explanation = run.summary.risk_explanation as { summary?: string; rules?: { rule_id: string; explanation: string }[] } | undefined;
  return (
    <div style={{ marginTop: 6 }}>
      <table className="chain">
        <thead>
          <tr><th style={{ textAlign: "left" }}>AGENT</th><th>STATUS</th><th>MODEL</th><th>PROMPT</th><th>TOKENS</th><th>COST</th><th>MS</th></tr>
        </thead>
        <tbody>
          {steps.map((s) => (
            <tr key={s.step_id} title={s.reasons.join("\n")}>
              <td style={{ textAlign: "left" }}>{s.agent}</td>
              <td><span className={`chip ${statusClass(s.status)}`}>{s.cached_from ? "cache" : s.status}</span></td>
              <td className="mono dim">{s.model_returned ?? s.model_requested ?? "—"}</td>
              <td className="mono dim">{s.prompt_version}</td>
              <td>{Object.values(s.usage ?? {}).reduce((a, b) => a + b, 0) || "—"}</td>
              <td>{s.cost_usd === null ? "n/a" : `$${num(Number(s.cost_usd), 4)}`}</td>
              <td>{s.latency_ms ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {strategist?.proposal && (
        <div className="note">
          Proposal: {strategist.proposal.strategy_type} {strategist.proposal.legs.map((l) => `${l.side} ${l.strike}${l.right[0]} ${l.expiration}`).join(" / ")} @ {strategist.proposal.limit_price}
        </div>
      )}
      {strategist?.decision === "no_trade" && <div className="note">Strategist: no trade.</div>}
      {rejections && <div className="note warn">Proposal rejected before the engine: {rejections.join("; ")}</div>}
      {run.verdict && (
        <div className={`note ${run.verdict === "approved" ? "" : "warn"}`}>
          Risk engine verdict: <b>{run.verdict.toUpperCase()}</b> (decision {run.decision_id?.slice(0, 8)}). A human executes manually; nothing is sent to a broker.
        </div>
      )}
      {explanation?.summary && <div className="note">{explanation.summary}</div>}
      {explanation?.rules?.map((r) => (
        <div key={r.rule_id} className="note">· {r.rule_id}: {r.explanation}</div>
      ))}
      {run.error && <div className="note warn">{run.error}</div>}
    </div>
  );
}

export function AgentsPanel() {
  const { underlying } = useBuilder();
  const status = useAgentStatus();
  const runs = useAgentRuns();
  const qc = useQueryClient();
  const [selected, setSelected] = useState<string | null>(null);
  const start = useMutation({
    mutationFn: (mode: "analysis" | "proposal") => api.startAgentRun(underlying, mode),
    onSuccess: (r) => {
      setSelected(r.run_id);
      void qc.invalidateQueries({ queryKey: ["agent-runs"] });
    },
  });
  if (status.isLoading) return <Loading what="agents" />;
  if (status.error || !status.data) return <ErrorBox error={status.error} what="agents" />;
  const s = status.data;
  return (
    <div className="panel">
      <div className="panel-body">
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <span className="chip accent">STAGE {s.stage.split("_")[0]}</span>
          <span className={`chip ${s.llm_configured ? "ok" : "warn"}`}>{s.llm_configured ? "LLM CONFIGURED" : "LLM OFF"}</span>
          <span className={`chip ${s.proposals_enabled ? "ok" : "warn"}`}>{s.proposals_enabled ? "PROPOSALS ON" : "PROPOSALS OFF"}</span>
          <button className="btn" disabled={!s.analysis_enabled || start.isPending} onClick={() => start.mutate("analysis")}>ANALYZE {underlying}</button>
          <button className="btn primary" disabled={!s.proposals_enabled || start.isPending} onClick={() => start.mutate("proposal")}>PROPOSE (RISK ENGINE DECIDES)</button>
        </div>
        {s.disabled_reason && <div className="note warn">{s.disabled_reason}</div>}
        {!s.proposals_enabled && s.llm_configured && <div className="note warn">Proposal runs need Stage B (ADR 0010). Analysis runs and decision explanations are available.</div>}
        {start.error && <ErrorBox error={start.error} what="agent run" />}
        <div className="note">Execution: {s.execution}</div>
        <div className="section-title">Runs</div>
        {runs.data && !runs.data.length && <div className="note">No runs yet.</div>}
        <ul className="list" style={{ margin: "0 -10px" }}>
          {(runs.data ?? []).map((r) => (
            <li key={r.run_id} onClick={() => setSelected(r.run_id)} style={{ cursor: "pointer" }} className={selected === r.run_id ? "active" : ""}>
              <span className={`tag ${statusClass(r.status)}`}>{r.status}</span>
              <span className="mono">{r.mode} {r.underlying}</span>
              <span className="muted"> · {etDateTime(r.started_at)} · {r.totals.llm_calls} calls · {r.totals.tokens} tok · {r.totals.cost_usd === null ? "cost n/a" : `$${num(Number(r.totals.cost_usd), 4)}`}</span>
            </li>
          ))}
        </ul>
        {selected && <RunDetail id={selected} />}
      </div>
      <div className="panel-foot">
        <span>agents config v{s.config_version} · {Object.entries(s.agents).map(([k, v]) => `${k}:${v.model}`).join(" · ")}</span>
      </div>
    </div>
  );
}
