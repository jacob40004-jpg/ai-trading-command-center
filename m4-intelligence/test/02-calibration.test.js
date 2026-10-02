import test from "node:test";
import assert from "node:assert/strict";
import { calibrationReport } from "../src/calibration.js";
import { proposeAgentWeights } from "../src/learning.js";

test("scores probabilistic forecasts", () => {
  const records = [
    { forecast: { agent: "A", target: "X", horizon: "1D", probability: 0.8 }, outcome: 1 },
    { forecast: { agent: "A", target: "X", horizon: "1D", probability: 0.2 }, outcome: 0 }
  ];
  const r = calibrationReport(records);
  assert.equal(r.mean_brier, 0.04);
  assert.equal(r.directional_accuracy, 1);
});

test("weight changes are bounded and never auto-applied", () => {
  const w = proposeAgentWeights({ A: { n: 100, mean_brier: 0.1 } }, { currentWeights: { A: 1 }, maxStepPct: 5 });
  assert.ok(w.A.proposed_weight <= 1.05);
  assert.equal(w.A.auto_apply, false);
});
