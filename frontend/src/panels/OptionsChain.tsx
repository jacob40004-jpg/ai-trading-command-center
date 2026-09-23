import { useEffect, useMemo, useRef } from "react";
import { useChain } from "../api/client";
import type { ChainRow, OptionSide } from "../api/types";
import { ErrorBox, Loading, ProvenanceBadge, Seg } from "../components/common";
import { compact, num, pct } from "../lib/format";
import { builder, useBuilder, type Underlying } from "../state/builder";

const WINDOW = 22; // strikes shown each side of ATM

function Cells({ s, side, onPick }: { s: OptionSide | null; side: "c" | "p"; onPick: () => void }) {
  if (!s) return <>{Array.from({ length: 5 }, (_, i) => <td key={i} className={side}>—</td>)}</>;
  const delta = <td key="d" className={side}>{s.delta === null ? "—" : num(s.delta, 2)}</td>;
  const iv = <td key="iv" className={side}>{pct(s.iv)}</td>;
  const oi = <td key="oi" className={side}>{compact(s.open_interest)}</td>;
  const bid = (
    <td key="b" className={`${side} pick`} onClick={onPick} title="Use this strike in the risk console">
      {num(s.bid)}
    </td>
  );
  const ask = <td key="a" className={side}>{num(s.ask)}</td>;
  // Calls: Δ IV OI BID ASK | strike | Puts: BID ASK OI IV Δ (mirrors the header)
  return <>{side === "c" ? [delta, iv, oi, bid, ask] : [bid, ask, oi, iv, delta]}</>;
}

export function OptionsChain() {
  const b = useBuilder();
  const { data, error, isLoading } = useChain(b.underlying, b.expiration ?? undefined);
  const atmRef = useRef<HTMLTableRowElement>(null);

  useEffect(() => {
    if (data && !b.expiration) builder.set({ expiration: data.expiration });
  }, [data, b.expiration]);

  const view = useMemo(() => {
    if (!data) return null;
    const rows = data.rows;
    const spot = data.underlying_price;
    let atmIdx = 0;
    rows.forEach((r, i) => {
      if (Math.abs(Number(r.strike) - spot) < Math.abs(Number(rows[atmIdx]!.strike) - spot)) atmIdx = i;
    });
    const slice = rows.slice(Math.max(0, atmIdx - WINDOW), atmIdx + WINDOW + 1);
    const em = data.metrics?.expected_move_straddle ?? null;
    return { slice, spot, atm: rows[atmIdx]?.strike, em };
  }, [data]);

  useEffect(() => {
    atmRef.current?.scrollIntoView({ block: "center" });
  }, [view?.atm]);

  const pick = (r: ChainRow, right: "call" | "put") => {
    const k = Number(r.strike);
    const s = b.strategy;
    if (right === "put") {
      const strategy = s === "call_credit_spread" ? "put_credit_spread" : s === "call_debit_spread" ? "put_debit_spread" : s;
      builder.set({ putStrike: k, strategy, priceOverride: "" });
    } else {
      const strategy = s === "put_credit_spread" ? "call_credit_spread" : s === "put_debit_spread" ? "call_debit_spread" : s;
      builder.set({ callStrike: k, strategy, priceOverride: "" });
    }
  };

  const m = data?.metrics;
  return (
    <div className="panel">
      <div className="panel-toolbar">
        <Seg value={b.underlying} options={["SPX", "SPY"] as const} onChange={(u: Underlying) => builder.set({ underlying: u })} />
        <select value={b.expiration ?? ""} onChange={(e) => builder.set({ expiration: e.target.value, priceOverride: "" })}>
          {(data?.expirations ?? []).map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
        <span style={{ flex: 1 }} />
        {data && <span className="mono">spot {num(data.underlying_price)}</span>}
      </div>
      {m && (
        <div className="metrics">
          <div className="metric"><div className="k">DTE</div><div className="v">{num(m.days_to_expiry, 2)}</div></div>
          <div className="metric"><div className="k">ATM IV</div><div className="v">{pct(m.atm_iv)}</div><div className="s">K {num(m.atm_strike, 0)}</div></div>
          <div className="metric"><div className="k">EM straddle</div><div className="v">±{num(m.expected_move_straddle)}</div><div className="s">{data && m.expected_move_straddle ? pct(m.expected_move_straddle / data.underlying_price, 2) : ""}</div></div>
          <div className="metric"><div className="k">EM 1σ (IV)</div><div className="v">±{num(m.expected_move_iv_1sd)}</div></div>
          <div className="metric"><div className="k">25Δ skew</div><div className="v">{m.skew_25d === null ? "—" : `${num(m.skew_25d * 100, 1)} v`}</div><div className="s">put − call IV</div></div>
          <div className="metric"><div className="k">P/C OI</div><div className="v">{num(m.put_call_oi_ratio, 2)}</div><div className="s">vol {num(m.put_call_volume_ratio, 2)}</div></div>
        </div>
      )}
      <div className="panel-body flush">
        {isLoading && <Loading what="option chain" />}
        {error && <ErrorBox error={error} what="option chain" />}
        {view && (
          <table className="chain">
            <thead>
              <tr>
                <th className="grp" colSpan={5}>CALLS</th>
                <th className="grp">STRIKE</th>
                <th className="grp" colSpan={5}>PUTS</th>
              </tr>
              <tr>
                <th>Δ</th><th>IV</th><th>OI</th><th>BID</th><th>ASK</th>
                <th style={{ textAlign: "center" }}>K</th>
                <th>BID</th><th>ASK</th><th>OI</th><th>IV</th><th>Δ</th>
              </tr>
            </thead>
            <tbody>
              {view.slice.map((r) => {
                const k = Number(r.strike);
                const cls = [
                  k < view.spot ? "itm-call" : "itm-put",
                  r.strike === view.atm ? "atm" : "",
                  view.em && Math.abs(Math.abs(k - view.spot) - view.em) < (b.underlying === "SPX" ? 2.5 : 0.5) ? "em-edge" : "",
                  k === b.putStrike || k === b.callStrike ? "sel" : "",
                ].join(" ");
                return (
                  <tr key={r.strike} className={cls} ref={r.strike === view.atm ? atmRef : undefined}>
                    <Cells s={r.call} side="c" onPick={() => pick(r, "call")} />
                    <td className="strike">{num(k, k % 1 ? 1 : 0)}</td>
                    <Cells s={r.put} side="p" onPick={() => pick(r, "put")} />
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="panel-foot">
        <ProvenanceBadge p={data?.provenance} />
        <span>vendor IV/Δ · metrics computed by tcc.analytics · click a bid to load the strike into the risk console · amber strikes ≈ expected-move edge</span>
      </div>
    </div>
  );
}
