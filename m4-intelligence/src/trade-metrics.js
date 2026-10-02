import { mean, round } from "./util.js";

export function tradeMetrics(trades) {
  if (!Array.isArray(trades)) throw new TypeError("trades must be an array");
  const ps = trades.map((t) => {
    if (typeof t.pnl !== "number" || !Number.isFinite(t.pnl)) throw new TypeError("trade.pnl must be finite");
    return t.pnl;
  });
  let equity = 0, peak = 0, maxDd = 0;
  for (const p of ps) {
    equity += p;
    peak = Math.max(peak, equity);
    maxDd = Math.min(maxDd, equity - peak);
  }
  const wins = ps.filter((x) => x > 0);
  const losses = ps.filter((x) => x < 0);
  const grossWin = wins.reduce((a, b) => a + b, 0);
  const grossLoss = -losses.reduce((a, b) => a + b, 0);
  return {
    n: ps.length,
    net_pnl: round(ps.reduce((a, b) => a + b, 0), 2),
    win_rate: ps.length ? round(wins.length / ps.length, 6) : null,
    expectancy: ps.length ? round(mean(ps), 4) : null,
    avg_win: wins.length ? round(mean(wins), 4) : null,
    avg_loss: losses.length ? round(mean(losses), 4) : null,
    profit_factor: grossLoss > 0 ? round(grossWin / grossLoss, 4) : (grossWin > 0 ? Infinity : null),
    max_drawdown_dollars: round(maxDd, 2)
  };
}

export function researchReadiness(trades, { minTrades = 100, minTradesPerRegime = 30, minProfitFactor = 1.1, requirePositiveExpectancy = true } = {}) {
  const metrics = tradeMetrics(trades);
  const byRegime = {};
  for (const t of trades) {
    const r = t.regime ?? "UNKNOWN";
    byRegime[r] = (byRegime[r] ?? 0) + 1;
  }
  const regimeSufficient = Object.keys(byRegime).length > 0 && Object.values(byRegime).every((n) => n >= minTradesPerRegime);
  const checks = {
    sample_size: metrics.n >= minTrades,
    regime_coverage: regimeSufficient,
    positive_expectancy: !requirePositiveExpectancy || (metrics.expectancy ?? -Infinity) > 0,
    profit_factor: (metrics.profit_factor ?? -Infinity) >= minProfitFactor
  };
  return {
    ready_for_next_research_stage: Object.values(checks).every(Boolean),
    live_execution_authorized: false,
    checks,
    metrics,
    regime_counts: byRegime
  };
}
