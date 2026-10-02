import { assertFiniteNumber, round } from "./util.js";

export function stressPortfolio(portfolio, scenarios) {
  if (!portfolio || typeof portfolio !== "object") throw new TypeError("portfolio is required");
  const equity = assertFiniteNumber(portfolio.equity, "equity");
  if (equity <= 0) throw new RangeError("equity must be > 0");
  const positions = Array.isArray(portfolio.positions) ? portfolio.positions : [];
  if (!Array.isArray(scenarios) || !scenarios.length) throw new TypeError("scenarios must be a non-empty array");
  return scenarios.map((s) => {
    const spyMovePct = assertFiniteNumber(s.spy_move_pct ?? 0, "spy_move_pct");
    const ivMovePoints = assertFiniteNumber(s.iv_move_points ?? 0, "iv_move_points");
    const days = assertFiniteNumber(s.days_elapsed ?? 0, "days_elapsed");
    let total = 0;
    const details = [];
    for (const p of positions) {
      const spot = assertFiniteNumber(p.spy_spot, "position.spy_spot");
      const dS = spot * spyMovePct / 100;
      const delta = assertFiniteNumber(p.delta_dollars_per_spy_point ?? 0, "delta_dollars_per_spy_point");
      const gamma = assertFiniteNumber(p.gamma_dollars_per_spy_point2 ?? 0, "gamma_dollars_per_spy_point2");
      const vega = assertFiniteNumber(p.vega_dollars_per_vol_point ?? 0, "vega_dollars_per_vol_point");
      const theta = assertFiniteNumber(p.theta_dollars_per_day ?? 0, "theta_dollars_per_day");
      const maxLoss = p.max_loss_dollars == null ? null : Math.abs(assertFiniteNumber(p.max_loss_dollars, "max_loss_dollars"));
      let pnl = delta * dS + 0.5 * gamma * dS * dS + vega * ivMovePoints + theta * days;
      if (maxLoss != null) pnl = Math.max(-maxLoss, pnl);
      total += pnl;
      details.push({ id: p.id ?? null, estimated_pnl: round(pnl, 2) });
    }
    return {
      name: s.name ?? `${spyMovePct}% SPY / ${ivMovePoints} vol`,
      spy_move_pct: spyMovePct,
      iv_move_points: ivMovePoints,
      days_elapsed: days,
      estimated_pnl: round(total, 2),
      estimated_equity_impact_pct: round((total / equity) * 100, 4),
      positions: details,
      approximation: "second_order_greeks_with_max_loss_floor"
    };
  });
}
