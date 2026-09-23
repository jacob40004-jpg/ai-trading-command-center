import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, useTrades, useViolations } from "../api/client";
import type { JournalTrade } from "../api/types";
import { ErrorBox, Loading } from "../components/common";
import { ProfilePicker } from "../components/ProfilePicker";
import { etDateTime, label, usd } from "../lib/format";
import { useJournalProfile } from "../state/profile";

function legs(t: JournalTrade) {
  return t.legs.map((l) => `${l.side === "sell" ? "-" : "+"}${Number(l.strike)}${l.right[0]!.toUpperCase()}`).join(" ");
}

function CloseForm({ t, done }: { t: JournalTrade; done: () => void }) {
  const qc = useQueryClient();
  const [price, setPrice] = useState("");
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () =>
      api.closeTrade(t.trade_id, { exit_price: price, closed_at: new Date().toISOString(), exit_reason: reason }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["trades"] });
      void qc.invalidateQueries({ queryKey: ["analytics"] });
      done();
    },
  });
  return (
    <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
      <input type="number" step={0.05} placeholder={t.price_effect === "credit" ? "debit to close" : "credit received"}
        value={price} onChange={(e) => setPrice(e.target.value)} style={{ width: 120 }} />
      <input type="text" placeholder="exit reason" value={reason} onChange={(e) => setReason(e.target.value)} />
      <button className="btn" disabled={!price || m.isPending} onClick={() => m.mutate()}>RECORD CLOSE</button>
      {m.error && <span className="down">{(m.error as Error).message}</span>}
    </div>
  );
}

export function Journal() {
  const profile = useJournalProfile();
  const trades = useTrades(profile);
  const violations = useViolations(profile);
  const [closing, setClosing] = useState<string | null>(null);
  const byTrade = new Map<string, number>();
  for (const v of violations.data ?? []) {
    if (v.kind !== "unverifiable") byTrade.set(v.trade_id, (byTrade.get(v.trade_id) ?? 0) + 1);
  }
  return (
    <div className="panel">
      <div className="panel-toolbar">
        <ProfilePicker />
        <span style={{ flex: 1 }} />
        <span className="faint" style={{ fontSize: 11 }}>
          live trades arrive via the read-only bridge; dev trades are logged from the risk console
        </span>
      </div>
      <div className="panel-body flush">
        {trades.isLoading && <Loading what="journal" />}
        {trades.error && <ErrorBox error={trades.error} what="journal" />}
        {trades.data && !trades.data.length && <div className="empty">No trades for this profile yet.</div>}
        <ul className="list">
          {(trades.data ?? []).map((t) => (
            <li key={t.trade_id} style={{ display: "block" }}>
              <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
                <span className={`tag ${t.status === "closed" ? (t.outcome === "win" ? "pass" : t.outcome === "loss" ? "fail" : "skipped") : t.status === "needs_review" ? "warn" : "skipped"}`}>
                  {t.status === "closed" ? t.outcome : t.status.replace("_", " ")}
                </span>
                <span className="grow">
                  <b>{t.underlying}</b> {t.strategy_type ? label(t.strategy_type) : "unclassified"}{" "}
                  <span className="mono dim">{legs(t)}</span> ×{t.quantity} @ {t.entry_price}
                  {t.status === "open" && t.open_quantity !== null && t.open_quantity !== t.quantity && (
                    <span className="muted"> · {t.open_quantity} open</span>
                  )}
                  {(t.fills?.length ?? 0) > 1 && (
                    <span className="muted" title={t.fills.map((f) => `${f.kind} ${f.quantity} @ ${f.price}${f.realized_pnl ? ` (${f.realized_pnl})` : ""}`).join("\n")}>
                      {" "}· {t.fills.length} fills
                    </span>
                  )}
                  {t.exit_price && <span className="mono dim"> → {t.exit_price}</span>}
                </span>
                <span className="mono" style={{ textAlign: "right", minWidth: 90 }}>
                  {t.realized_pnl ? (
                    <span className={Number(t.realized_pnl) >= 0 ? "up" : "down"}>{usd(t.realized_pnl, 2)}</span>
                  ) : (
                    <span className="faint">max loss {usd(t.max_loss, 0)}</span>
                  )}
                </span>
              </div>
              <div className="faint" style={{ fontSize: 11, marginTop: 3, display: "flex", gap: 10, flexWrap: "wrap" }}>
                <span>{etDateTime(t.opened_at)} ET</span>
                <span>{t.origin.replace("_", " ")}</span>
                {byTrade.get(t.trade_id) ? <span className="down">{byTrade.get(t.trade_id)} rule finding(s)</span> : null}
                {t.review_reason && <span className="warn">review: {t.review_reason}</span>}
                {t.entry_reason && <span>“{t.entry_reason}”</span>}
                {t.status === "open" && t.origin === "manual" && closing !== t.trade_id && (
                  <a style={{ color: "var(--accent)", cursor: "pointer" }} onClick={() => setClosing(t.trade_id)}>close…</a>
                )}
              </div>
              {closing === t.trade_id && <CloseForm t={t} done={() => setClosing(null)} />}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
