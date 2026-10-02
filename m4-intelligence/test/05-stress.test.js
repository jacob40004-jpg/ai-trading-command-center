import test from "node:test";
import assert from "node:assert/strict";
import { stressPortfolio } from "../src/stress.js";

test("stress never exceeds declared max loss floor", () => {
  const out = stressPortfolio({ equity: 10000, positions: [{ id: "x", spy_spot: 700, delta_dollars_per_spy_point: 100, gamma_dollars_per_spy_point2: 0, vega_dollars_per_vol_point: 0, theta_dollars_per_day: 0, max_loss_dollars: 500 }] }, [{ spy_move_pct: -10, iv_move_points: 0, days_elapsed: 0 }]);
  assert.equal(out[0].estimated_pnl, -500);
});
