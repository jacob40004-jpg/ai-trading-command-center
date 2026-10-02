import test from "node:test";
import assert from "node:assert/strict";
import { detectRegime } from "../src/regime.js";

test("detects elevated bearish regime and event risk", () => {
  const r = detectRegime({ vix: 24, realized_vol_20d_pct: 20, return_5d_pct: -2, breadth_pct: 35 }, {
    now: "2026-10-02T15:00:00-05:00",
    events: [{ scheduled_at: "2026-10-02T16:00:00-05:00", severity: "HIGH" }]
  });
  assert.equal(r.trend, "BEAR_TREND");
  assert.equal(r.volatility, "ELEVATED");
  assert.equal(r.event_risk, "HIGH");
});

test("detects change point", () => {
  const r = detectRegime({ vix: 31, realized_vol_20d_pct: 28, return_5d_pct: -4, breadth_pct: 22 }, {
    previous: { vix: 14, realized_vol_20d_pct: 12, return_5d_pct: 2, breadth_pct: 68 }
  });
  assert.equal(r.change_point_detected, true);
  assert.equal(r.trend, "TRANSITION");
});
