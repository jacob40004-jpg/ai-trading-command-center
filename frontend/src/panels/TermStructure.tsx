import { useTermStructure } from "../api/client";
import { ErrorBox, Loading, ProvenanceBadge } from "../components/common";
import { num, pct } from "../lib/format";
import { useBuilder } from "../state/builder";

export function TermStructure() {
  const { underlying } = useBuilder();
  const { data, error, isLoading } = useTermStructure(underlying);
  if (isLoading) return <Loading what="term structure" />;
  if (error || !data) return <ErrorBox error={error} what="term structure" />;
  const ex = data.expiries.filter((e) => e.atm_iv !== null);
  const W = 520;
  const H = 150;
  const ivs = ex.map((e) => e.atm_iv!);
  const lo = Math.min(...ivs) * 0.95;
  const hi = Math.max(...ivs) * 1.05;
  const maxD = Math.max(...ex.map((e) => e.days_to_expiry), 1);
  const sx = (d: number) => 30 + (d / maxD) * (W - 40);
  const sy = (v: number) => H - 20 - ((v - lo) / (hi - lo || 1)) * (H - 34);
  return (
    <div className="panel">
      <div className="panel-body">
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H}>
          {[lo, (lo + hi) / 2, hi].map((v) => (
            <g key={v}>
              <line x1={30} x2={W - 10} y1={sy(v)} y2={sy(v)} stroke="#1a2636" />
              <text x={0} y={sy(v) + 3} fill="#56677d" fontSize={9} fontFamily="JetBrains Mono">{pct(v)}</text>
            </g>
          ))}
          <polyline fill="none" stroke="#38d9f0" strokeWidth={1.8} points={ex.map((e) => `${sx(e.days_to_expiry)},${sy(e.atm_iv!)}`).join(" ")} />
          {ex.map((e) => (
            <g key={e.expiration}>
              <circle cx={sx(e.days_to_expiry)} cy={sy(e.atm_iv!)} r={3} fill="#05080e" stroke="#38d9f0" />
              <text x={sx(e.days_to_expiry)} y={H - 6} fill="#56677d" fontSize={8.5} textAnchor="middle" fontFamily="JetBrains Mono">{e.expiration.slice(5)}</text>
            </g>
          ))}
        </svg>
        <table className="chain" style={{ marginTop: 6 }}>
          <thead>
            <tr><th style={{ textAlign: "left" }}>EXPIRY</th><th>DTE</th><th>ATM IV</th><th>EM (straddle)</th><th>EM %</th><th>25Δ SKEW</th><th>P/C OI</th></tr>
          </thead>
          <tbody>
            {data.expiries.map((e) => (
              <tr key={e.expiration}>
                <td style={{ textAlign: "left" }}>{e.expiration}</td>
                <td>{num(e.days_to_expiry, 2)}</td>
                <td>{pct(e.atm_iv)}</td>
                <td>±{num(e.expected_move_straddle)}</td>
                <td>{e.expected_move_straddle ? pct(e.expected_move_straddle / data.underlying_price, 2) : "—"}</td>
                <td>{e.skew_25d === null ? "—" : `${num(e.skew_25d * 100, 1)} v`}</td>
                <td>{num(e.put_call_oi_ratio, 2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="panel-foot">
        <ProvenanceBadge p={data.provenance} />
        <span>{underlying} · ATM IV by days to expiry (calendar time to 16:00 ET)</span>
      </div>
    </div>
  );
}
