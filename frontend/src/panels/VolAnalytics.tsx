import { useOptionsAnalytics } from "../api/client";
import type { Metric, OptionsAnalyticsV2 } from "../api/types";
import { ErrorBox, Loading } from "../components/common";
import { compact, humanAge, num } from "../lib/format";
import { useBuilder } from "../state/builder";

const KIND_LABEL: Record<Metric["kind"], string> = { vendor: "V", internal: "I", estimate: "E", proxy: "P" };
const KIND_TITLE: Record<Metric["kind"], string> = {
  vendor: "vendor-provided value",
  internal: "calculated by TCC from vendor inputs",
  estimate: "estimate under stated, unverifiable assumptions",
  proxy: "a related instrument standing in (labeled)",
};

function tip(m: Metric): string {
  return [
    `${m.kind.toUpperCase()} · ${m.status.replace("_", " ")}`,
    `method: ${m.method}`,
    `source: ${m.source}`,
    m.as_of ? `as of: ${m.as_of}` : null,
    m.note ? `note: ${m.note}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function fmt(m: Metric, digits = 2): string {
  if (m.value === null) return m.status === "insufficient_history" ? "INSUFF. HISTORY" : "N/A";
  const v = m.value;
  switch (m.unit) {
    case "vol":
      return `${num(v * 100, digits === 2 ? 1 : digits)}%`;
    case "%":
      return `${num(v, 1)}%`;
    case "%frac":
      return `${num(v * 100, 2)}%`;
    case "$/1%":
      return `$${compact(v)}`;
    default:
      return num(v, digits);
  }
}

/** A value with its kind badge; stale/unavailable values are visibly marked, never blank-filled. */
export function M({ m, digits = 2, prefix = "" }: { m: Metric; digits?: number; prefix?: string }) {
  const cls = m.status === "ok" ? "" : m.status === "stale" ? "stale" : "na";
  return (
    <span className={`metric ${cls}`} title={tip(m)}>
      {m.value !== null ? prefix : ""}
      {fmt(m, digits)}
      <sup className={`kind ${m.kind}`} title={KIND_TITLE[m.kind]}>{KIND_LABEL[m.kind]}</sup>
    </span>
  );
}

function GexChart({ data }: { data: OptionsAnalyticsV2 }) {
  const pts = data.gex_by_strike;
  if (!pts.length) return <div className="note">No GEX estimate available.</div>;
  const W = 520;
  const H = 110;
  const max = Math.max(...pts.map(([, v]) => Math.abs(v)), 1);
  const k0 = pts[0]?.[0] ?? 0;
  const k1 = pts[pts.length - 1]?.[0] ?? 0;
  const sx = (k: number) => 10 + ((k - k0) / (k1 - k0 || 1)) * (W - 20);
  const mid = H / 2;
  const bw = Math.max(1, (W - 20) / pts.length - 1);
  const spot = data.spot.value;
  const zero = data.gex_zero_gamma.value;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H}>
      <line x1={10} x2={W - 10} y1={mid} y2={mid} stroke="#1a2636" />
      {pts.map(([k, v]) => (
        <rect key={k} x={sx(k) - bw / 2} width={bw} y={v >= 0 ? mid - (v / max) * (mid - 6) : mid} height={(Math.abs(v) / max) * (mid - 6)} fill={v >= 0 ? "#2fd08a" : "#ff5c7a"} opacity={0.8} />
      ))}
      {spot !== null && spot >= k0 && spot <= k1 && <line x1={sx(spot)} x2={sx(spot)} y1={4} y2={H - 4} stroke="#38d9f0" strokeDasharray="3 3" />}
      {zero !== null && zero >= k0 && zero <= k1 && <line x1={sx(zero)} x2={sx(zero)} y1={4} y2={H - 4} stroke="#f5b83d" strokeDasharray="2 4" />}
      <text x={10} y={H - 2} fill="#56677d" fontSize={8.5} fontFamily="JetBrains Mono">{k0}</text>
      <text x={W - 10} y={H - 2} fill="#56677d" fontSize={8.5} textAnchor="end" fontFamily="JetBrains Mono">{k1}</text>
    </svg>
  );
}

export function VolAnalytics() {
  const { underlying } = useBuilder();
  const { data, error, isLoading } = useOptionsAnalytics(underlying);
  if (isLoading) return <Loading what="options analytics" />;
  if (error || !data) return <ErrorBox error={error} what="options analytics" />;
  const hvRow = (key: string, label: string) => {
    const m = data.hv[key];
    return m ? <div key={key}><div className="k">{label}</div><div className="v"><M m={m} /></div></div> : null;
  };
  return (
    <div className="panel">
      <div className="panel-body">
        <div className="row" style={{ gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
          <span className={`chip ${data.stale ? "warn" : "ok"}`}>{data.stale ? "STALE" : "FRESH"} · chain {humanAge(data.chain_age_seconds)} old</span>
          <span className="muted">spot <M m={data.spot} /></span>
          <span className="legend muted">
            <sup className="kind vendor">V</sup> vendor <sup className="kind internal">I</sup> internal <sup className="kind estimate">E</sup> estimate <sup className="kind proxy">P</sup> proxy
          </span>
        </div>
        {data.notes.map((n) => (
          <div key={n} className="note warn">{n}</div>
        ))}

        <div className="section-title">Implied volatility</div>
        <div className="kv">
          <div><div className="k">IV30 (Cboe feed)</div><div className="v"><M m={data.iv30_vendor} /></div></div>
          <div><div className="k">IV30 CM (internal)</div><div className="v"><M m={data.iv30_internal} /></div></div>
          <div><div className="k">IV30 CM (vendor IVs)</div><div className="v"><M m={data.iv30_vendor_interpolated} /></div></div>
          <div><div className="k">Term slope 30d−front</div><div className="v"><M m={data.term_structure_slope} /></div></div>
          <div><div className="k">IV − HV20</div><div className="v"><M m={data.iv_hv_spread} /></div></div>
        </div>
        <table className="chain" style={{ marginTop: 6 }}>
          <thead>
            <tr><th style={{ textAlign: "left" }}>IV SERIES</th><th>CURRENT</th><th>IV RANK</th><th>IV PCTL</th><th>HISTORY</th></tr>
          </thead>
          <tbody>
            {data.iv_rank.map((b) => (
              <tr key={b.series}>
                <td style={{ textAlign: "left" }} title={b.stands_in_for ? `proxy for ${b.stands_in_for}` : undefined}>
                  {b.series}
                  {b.stands_in_for && <span className="muted"> → {b.stands_in_for}</span>}
                </td>
                <td><M m={b.current} /></td>
                <td><M m={b.iv_rank} /></td>
                <td><M m={b.iv_percentile} /></td>
                <td className={b.observations >= b.required ? "" : "down"}>{b.observations}/{b.required}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row" style={{ gap: 10, flexWrap: "wrap", marginTop: 4 }}>
          {data.vendor_term_structure.map((m) => (
            <span key={m.method} className="muted">{m.method.split(" ")[0]} <M m={m} /></span>
          ))}
        </div>

        <div className="section-title">Surface by expiry (forward from put-call parity)</div>
        <table className="chain">
          <thead>
            <tr>
              <th style={{ textAlign: "left" }}>EXPIRY</th><th>DTE</th><th>FWD</th><th>ATM IV V</th><th>ATM IV I</th><th>FWD VOL</th>
              <th>EM STRADDLE</th><th>EM 1σ</th><th>16Δ RANGE</th><th>RR25</th><th>BF25</th><th>|V−I|</th>
            </tr>
          </thead>
          <tbody>
            {data.expiries.map((e) => (
              <tr key={e.expiration}>
                <td style={{ textAlign: "left" }}>{e.expiration}</td>
                <td>{num(e.days, 1)}</td>
                <td><M m={e.forward} /></td>
                <td><M m={e.atm_iv_vendor} /></td>
                <td><M m={e.atm_iv_internal} /></td>
                <td><M m={e.forward_vol_from_previous} /></td>
                <td><M m={e.straddle} prefix="±" /> <span className="muted"><M m={e.expected_move_straddle_pct} /></span></td>
                <td><M m={e.expected_move_1sd} prefix="±" /></td>
                <td><M m={e.range_16d_put_strike} digits={1} />–<M m={e.range_16d_call_strike} digits={1} /></td>
                <td><M m={e.risk_reversal_25d} /></td>
                <td><M m={e.butterfly_25d} /></td>
                <td title={`${e.compare_n} OTM contracts; ${num(e.compare_within_1pt_pct, 0)}% within 1 vol pt`}>
                  <M m={e.vendor_vs_internal_iv} />
                  {e.vendor_time_offset_hours.value !== null && (
                    <span className="muted" title="vendor/internal IV ratio is uniform across strikes: consistent with the vendor measuring time from a different clock">
                      {" "}Δt≈{num(e.vendor_time_offset_hours.value, 1)}h
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.calendar_arbitrage_flags.map((f) => (
          <div key={f} className="note warn">{f}</div>
        ))}

        <div className="section-title">Historical volatility ({underlying} daily bars)</div>
        <div className="kv">
          {hvRow("hv10_cc", "HV10")}
          {hvRow("hv20_cc", "HV20")}
          {hvRow("hv30_cc", "HV30")}
          {hvRow("hv60_cc", "HV60")}
          {hvRow("hv20_parkinson", "Parkinson 20")}
          <div><div className="k">HV20 pctl 1y</div><div className="v"><M m={data.hv20_percentile_1y} /></div></div>
        </div>

        <div className="section-title">Gamma exposure (ESTIMATE)</div>
        <div className="kv">
          <div><div className="k">Net GEX / 1%</div><div className="v"><M m={data.gex_total} /></div></div>
          <div><div className="k">Call wall</div><div className="v"><M m={data.gex_call_wall} /></div></div>
          <div><div className="k">Put wall</div><div className="v"><M m={data.gex_put_wall} /></div></div>
          <div><div className="k">Zero gamma</div><div className="v"><M m={data.gex_zero_gamma} /></div></div>
          <div><div className="k">OI coverage</div><div className="v"><M m={data.gex_coverage_pct} /></div></div>
        </div>
        <GexChart data={data} />
        <div className="note">Assumes: {data.gex_assumptions.join("; ")}.</div>
      </div>
      <div className="panel-foot">
        <span>snapshot {data.chain_snapshot_id.slice(0, 8)} · as of {data.chain_as_of ?? "unknown"}</span>
        <span>{underlying} · hover any value for method, source and as-of</span>
      </div>
    </div>
  );
}
