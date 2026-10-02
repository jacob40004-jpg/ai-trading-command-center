import test from "node:test";
import assert from "node:assert/strict";
import { walkForwardWindows, outOfSampleTradeReport, researchPromotionReport } from "../src/evaluation.js";

function trades(n) {
  return Array.from({ length: n }, (_, i) => ({
    closed_at: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    pnl: i % 5 === 0 ? -20 : 15,
    regime: "RANGE"
  }));
}

test("walk-forward windows preserve chronology and purge gap", () => {
  const w = walkForwardWindows(trades(30), { trainSize: 10, testSize: 5, gapSize: 2 });
  assert.ok(w.length >= 2);
  assert.ok(Date.parse(w[0].train_end) < Date.parse(w[0].test_start));
  assert.equal(w[0].train.length, 10);
  assert.equal(w[0].test.length, 5);
});

test("promotion report is research-only", () => {
  const oos = outOfSampleTradeReport(trades(80), { trainSize: 30, testSize: 10, gapSize: 2 });
  const p = researchPromotionReport(oos, { minWindows: 2, minProfitFactor: 1 });
  assert.equal(p.live_execution_authorized, false);
  assert.equal(typeof p.ready_for_shadow_promotion_review, "boolean");
});
