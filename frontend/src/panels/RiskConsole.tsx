import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import { api, useAccount, useChain } from "../api/client";
import type { EvaluationResult, StrategyType } from "../api/types";
import { num, usd } from "../lib/format";
import { buildLegs, estimateNetMid, isCredit, missingStrikes, payoffAt, STRATEGY_LABEL, usesCall, usesPut } from "../lib/spread";
import { builder, useBuilder } from "../state/builder";

function Payoff({ legs, price, strategy, qty, spot }: { legs: ReturnType<typeof buildLegs>; price: number; strategy: StrategyType; qty: number; spot: number }) {
  if (!legs) return null;
  const ks = legs.map((l) => Number(l.strike));
  const lo = Math.min(...ks, spot);
  const hi = Math.max(...ks, spot);
  const pad = Math.max((hi - lo) * 0.6, spot * 0.004);
  const xs = Array.from({ length: 121 }, (_, i) => lo - pad + ((hi - lo + 2 * pad) * i) / 120);
  const ys = xs.map((x) => payoffAt(legs, price, strategy, x) * qty);
  const ymin = Math.min(...ys, 0);
  const ymax = Math.max(...ys, 0);
  const W = 460;
  const H = 120;
  const sx = (x: number) => ((x - xs[0]!) / (xs.at(-1)! - xs[0]!)) * W;
  const sy = (y: number) => H - 6 - ((y - ymin) / (ymax - ymin || 1)) * (H - 12);
  const path = xs.map((x, i) => `${i ? "L" : "M"}${sx(x).toFixed(1)},${sy(ys[i]!).toFixed(1)}`).join("");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} style={{ marginTop: 8, background: "var(--panel-3)", borderRadius: 8, border: "1px solid var(--line)" }}>
      <line x1={0} x2={W} y1={sy(0)} y2={sy(0)} stroke="#243349" />
      <line x1={sx(spot)} x2={sx(spot)} y1={0} y2={H} stroke="#38d9f0" strokeDasharray="3 3" opacity={0.7} />
      <path d={path} fill="none" stroke="#7c8cff" strokeWidth={1.8} />
      <text x={sx(spot) + 4} y={12} fill="#38d9f0" fontSize={10} fontFamily="JetBrains Mono">spot {num(spot)}</text>
      <text x={4} y={H - 4} fill="#56677d" fontSize={10} fontFamily="JetBrains Mono">P/L at expiration (display only)</text>
    </svg>
  );
}

function LogToJournal({ r }: { r: EvaluationResult }) {
  const qc = useQueryClient();
  const s = r.proposal.structure;
  const m = useMutation({
    mutationFn: () =>
      api.logTrade({
        profile_id: "dev",
        underlying: s.underlying,
        strategy_type: s.strategy_type,
        legs: s.legs.map(({ side, right, strike, expiration }) => ({ side, right, strike, expiration })),
        quantity: s.quantity,
        entry_price: s.limit_price,
        opened_at: new Date().toISOString(),
        entry_reason: r.proposal.rationale,
        risk_decision_id: r.decision.decision_id,
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["trades"] });
      void qc.invalidateQueries({ queryKey: ["analytics"] });
      void qc.invalidateQueries({ queryKey: ["violations"] });
    },
  });
  if (r.decision.account_environment !== "development") return null;
  return (
    <div style={{ marginTop: 10, display: "flex", gap: 8, alignItems: "center" }}>
      <button className="btn" disabled={m.isPending || m.isSuccess} onClick={() => m.mutate()}>
        {m.isSuccess ? "LOGGED TO DEV JOURNAL" : "LOG AS DEV-PROFILE TRADE"}
      </button>
      <span className="faint" style={{ fontSize: 11 }}>
        journal only (development profile) · linked to this decision · live trades come from the bridge
      </span>
      {m.error && <span className="down">{(m.error as Error).message}</span>}
    </div>
  );
}

function Verdict({ r }: { r: EvaluationResult }) {
  const d = r.decision;
  return (
    <div className={`verdict ${d.verdict}`}>
      <h3>{d.verdict === "approved" ? "✓ APPROVED BY RISK ENGINE" : "✕ REJECTED BY RISK ENGINE"}</h3>
      <div className="dim" style={{ fontSize: 11 }}>
        policy {d.policy_id} v{d.policy_version} · engine {d.engine_version} · account <b>{d.account_profile_id}</b> (
        {d.account_environment}) · decision{" "}
        <span className="mono">{d.decision_id.slice(0, 8)}</span>
      </div>
      {d.metrics && (
        <div className="kv">
          <div><div className="k">Max loss</div><div className="v down">{usd(d.metrics.total_max_loss, 2)}</div></div>
          <div><div className="k">Max profit</div><div className="v up">{usd(d.metrics.total_max_profit, 2)}</div></div>
          <div><div className="k">Breakeven</div><div className="v">{d.metrics.breakevens.map((b) => num(b)).join(" / ")}</div></div>
          <div><div className="k">Reward : risk</div><div className="v">{num(d.metrics.reward_to_risk, 3)}</div></div>
          {d.sizing && (
            <div><div className="k">Max units allowed</div><div className="v">{d.sizing.max_units_allowed}</div></div>
          )}
          {d.sizing && (
            <div><div className="k">Per-trade budget</div><div className="v">{usd(d.sizing.per_trade_risk_budget, 2)}</div></div>
          )}
        </div>
      )}
      <ul className="rules">
        {d.results.map((x) => (
          <li key={x.rule_id}>
            <span className={`tag ${x.outcome}`}>{x.outcome}</span>
            <span className="mono dim">{x.rule_id}</span>
            <span>{x.message}</span>
          </li>
        ))}
      </ul>
      <LogToJournal r={r} />
      {d.verdict === "approved" && (
        <div className="note">
          Approval means this proposal passed every deterministic limit at evaluation time. Nothing is sent to any
          broker. Execution is not implemented.
        </div>
      )}
    </div>
  );
}

export function RiskConsole() {
  const b = useBuilder();
  const qc = useQueryClient();
  const chain = useChain(b.underlying, b.expiration ?? undefined);
  const account = useAccount();
  const legs = useMemo(
    () =>
      b.expiration
        ? buildLegs({ strategy: b.strategy, expiration: b.expiration, putStrike: b.putStrike, callStrike: b.callStrike, width: b.width })
        : null,
    [b],
  );
  const rows = chain.data?.rows ?? [];
  const missing = legs ? missingStrikes(legs, rows) : [];
  const est = legs && !missing.length ? estimateNetMid(legs, rows, b.strategy) : null;
  const price = b.priceOverride !== "" ? Number(b.priceOverride) : est;

  const evaluate = useMutation({
    mutationFn: () =>
      api.evaluate({
        structure: {
          underlying: b.underlying,
          strategy_type: b.strategy,
          legs: legs!,
          quantity: b.quantity,
          limit_price: String(price),
        },
        rationale: b.rationale,
        chain_snapshot_id: chain.data?.snapshot_id ?? null,
      }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["decisions"] }),
  });

  const canSubmit = !!legs && !missing.length && price !== null && price > 0 && !evaluate.isPending;
  const acct = account.data?.account;

  return (
    <div className="panel">
      <div className="panel-toolbar">
        <b style={{ letterSpacing: "0.1em", fontSize: 11 }}>PROPOSAL BUILDER</b>
        <span style={{ flex: 1 }} />
        {acct && (
          <span className={`chip ${account.data?.is_live_account ? "ok" : "warn"}`} title={account.data?.note}>
            {acct.source === "dev_profile" ? "DEV PROFILE" : acct.source} · equity {usd(acct.equity)}
          </span>
        )}
      </div>
      <div className="panel-body">
        <div className="form-grid">
          <label>Underlying</label>
          <div className="mono">{b.underlying} · exp {b.expiration ?? "—"}</div>
          <label>Strategy</label>
          <select value={b.strategy} onChange={(e) => builder.set({ strategy: e.target.value as StrategyType, priceOverride: "" })}>
            {(Object.keys(STRATEGY_LABEL) as StrategyType[]).map((s) => (
              <option key={s} value={s}>{STRATEGY_LABEL[s]}</option>
            ))}
          </select>
          {usesPut(b.strategy) && (
            <>
              <label>{isCredit(b.strategy) ? "Short put" : "Long put"}</label>
              <input type="number" step={b.underlying === "SPX" ? 5 : 1} value={b.putStrike ?? ""} placeholder="click a put bid in the chain"
                onChange={(e) => builder.set({ putStrike: e.target.value === "" ? null : Number(e.target.value), priceOverride: "" })} />
            </>
          )}
          {usesCall(b.strategy) && (
            <>
              <label>{isCredit(b.strategy) ? "Short call" : "Long call"}</label>
              <input type="number" step={b.underlying === "SPX" ? 5 : 1} value={b.callStrike ?? ""} placeholder="click a call bid in the chain"
                onChange={(e) => builder.set({ callStrike: e.target.value === "" ? null : Number(e.target.value), priceOverride: "" })} />
            </>
          )}
          <label>Width (pts)</label>
          <input type="number" min={b.underlying === "SPX" ? 5 : 1} step={b.underlying === "SPX" ? 5 : 1} value={b.width}
            onChange={(e) => builder.set({ width: Number(e.target.value), priceOverride: "" })} />
          <label>Quantity</label>
          <input type="number" min={1} value={b.quantity} onChange={(e) => builder.set({ quantity: Math.max(1, Number(e.target.value)) })} />
          <label>{isCredit(b.strategy) ? "Credit" : "Debit"} / unit</label>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input type="number" step={0.05} value={b.priceOverride !== "" ? b.priceOverride : est ?? ""} placeholder="—"
              onChange={(e) => builder.set({ priceOverride: e.target.value })} style={{ width: 100 }} />
            <span className="faint" style={{ fontSize: 11 }}>
              {b.priceOverride !== "" ? "manual" : est !== null ? "mid estimate from delayed snapshot" : ""}
            </span>
          </div>
          <label>Rationale</label>
          <textarea rows={2} value={b.rationale} placeholder="Why this trade? (stored with the decision)" onChange={(e) => builder.set({ rationale: e.target.value })} />
        </div>

        {legs && (
          <div className="legs" style={{ marginTop: 10 }}>
            {legs.map((l, i) => (
              <div className="leg" key={i}>
                <span className={`side-${l.side}`}>{l.side.toUpperCase()}</span>
                <span>{b.quantity}× {b.underlying} {l.expiration} {l.strike} {l.right.toUpperCase()}</span>
              </div>
            ))}
          </div>
        )}
        {missing.length > 0 && <div className="note warn">Not in the loaded snapshot: {missing.join(", ")}</div>}
        {legs && price !== null && chain.data && (
          <Payoff legs={legs} price={price} strategy={b.strategy} qty={b.quantity} spot={chain.data.underlying_price} />
        )}

        <div style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 12 }}>
          <button className="btn" disabled={!canSubmit} onClick={() => evaluate.mutate()}>
            {evaluate.isPending ? "EVALUATING…" : "EVALUATE WITH RISK ENGINE"}
          </button>
          <span className="faint" style={{ fontSize: 11 }}>Deterministic check only · no order is created or sent</span>
        </div>
        {evaluate.error && <div className="error-box">{(evaluate.error as Error).message}</div>}
        {evaluate.data && <Verdict r={evaluate.data} />}
      </div>
    </div>
  );
}
