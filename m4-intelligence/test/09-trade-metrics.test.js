import test from "node:test";
import assert from "node:assert/strict";
import { tradeMetrics, researchReadiness } from "../src/trade-metrics.js";

test("trade metrics calculate expectancy and drawdown", () => {
  const r = tradeMetrics([{ pnl: 100 }, { pnl: -40 }, { pnl: 80 }]);
  assert.equal(r.net_pnl, 140);
  assert.ok(r.expectancy > 0);
  assert.equal(r.max_drawdown_dollars, -40);
});

test("readiness cannot authorize live execution", () => {
  const trades = Array.from({ length: 100 }, (_, i) => ({ pnl: i % 4 === 0 ? -20 : 20, regime: "RANGE" }));
  const r = researchReadiness(trades, { minTrades: 100, minTradesPerRegime: 30, minProfitFactor: 1 });
  assert.equal(r.live_execution_authorized, false);
});
