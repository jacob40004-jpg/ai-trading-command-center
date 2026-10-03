import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildShadowWeighting, walkForwardShadowWeightEvaluation } from "../src/shadow-weighting.js";
import { appendExplicitForecast, appendForecastOutcome, appendLedgerEntry, historySummary } from "../src/history.js";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "m4-shadow-weighting-"));
const AGENTS = ["ASTRA", "LYRA", "ATLAS", "SOL"];

function cycle(dir, recordId, at) {
  appendLedgerEntry(dir, "cycles", {
    dedupe_key: recordId,
    recorded_at: at,
    payload: { record_id: recordId, regime: { trend: "RANGE", volatility: "NORMAL", event_risk: "LOW" }, mode: "SHADOW_RESEARCH_ONLY" }
  });
}

function event(dir, { recordId, issuedAt, resolveAt, outcome, probabilities }) {
  cycle(dir, recordId, issuedAt);
  for (const agent of AGENTS) {
    const issued = appendExplicitForecast(dir, {
      record_id: recordId,
      agent,
      target: "SPY_PRICE_ABOVE_REFERENCE_AT",
      horizon: "NEXT_REGULAR_CLOSE",
      probability: probabilities[agent],
      symbol: "SPY",
      reference_price: 765,
      issued_at: issuedAt,
      resolve_at: resolveAt,
      provenance: "EMPIRICAL_AGENT_CALIBRATION_V1"
    });
    appendForecastOutcome(dir, { forecast_id: issued.forecast_id, outcome, resolved_at: resolveAt });
  }
}

test("cold-start shadow weighting abstains and cannot modify live weights", () => {
  const dir = temp();
  const before = fs.readdirSync(dir);
  const out = buildShadowWeighting(dir, { as_of: "2026-10-03T20:00:00.000Z" });
  assert.equal(out.proposal.status, "ABSTAIN");
  assert.equal(out.proposal.reason, "INSUFFICIENT_WEIGHT_HISTORY");
  assert.deepEqual(out.proposal.current_shares, { ASTRA: 0.25, LYRA: 0.25, ATLAS: 0.25, SOL: 0.25 });
  assert.equal(out.walk_forward_evaluation.status, "ABSTAIN");
  assert.equal(out.authority.mode, "SHADOW_RESEARCH_ONLY");
  assert.equal(out.authority.can_modify_agent_weights, false);
  assert.equal(out.authority.can_auto_apply_agent_weights, false);
  assert.equal(out.authority.can_override_trade_gate, false);
  assert.equal(out.authority.can_authorize_execution, false);
  assert.equal(out.authority.can_place_orders, false);
  assert.deepEqual(fs.readdirSync(dir), before);
});

test("shadow proposal reuses the existing bounded M4 learning proposal engine", () => {
  const dir = temp();
  event(dir, {
    recordId: "r1", issuedAt: "2026-10-01T19:00:00.000Z", resolveAt: "2026-10-01T20:00:00.000Z", outcome: 1,
    probabilities: { ASTRA: 0.9, LYRA: 0.6, ATLAS: 0.4, SOL: 0.1 }
  });
  const out = buildShadowWeighting(dir, {
    as_of: "2026-10-02T00:00:00.000Z",
    minForecastsForProposal: 1,
    maxStepPct: 5,
    minEvaluationRecords: 1
  });
  assert.equal(out.proposal.status, "SHADOW_PROPOSAL");
  assert.equal(out.proposal.eligible_agents.length, 4);
  for (const agent of AGENTS) {
    const x = out.proposal.by_agent[agent];
    assert.equal(x.auto_apply, false);
    assert.ok(Math.abs(x.proposed_weight - 1) <= 0.05 + 1e-12);
  }
  assert.ok(out.proposal.by_agent.ASTRA.proposed_weight > out.proposal.by_agent.SOL.proposed_weight);
});

test("walk-forward evaluation never uses the event being scored to derive its weights", () => {
  const dir = temp();
  event(dir, {
    recordId: "r1", issuedAt: "2026-10-01T18:00:00.000Z", resolveAt: "2026-10-01T19:00:00.000Z", outcome: 1,
    probabilities: { ASTRA: 0.9, LYRA: 0.7, ATLAS: 0.3, SOL: 0.1 }
  });
  event(dir, {
    recordId: "r2", issuedAt: "2026-10-02T18:00:00.000Z", resolveAt: "2026-10-02T19:00:00.000Z", outcome: 1,
    probabilities: { ASTRA: 0.9, LYRA: 0.7, ATLAS: 0.3, SOL: 0.1 }
  });
  const out = walkForwardShadowWeightEvaluation(dir, {
    as_of: "2026-10-03T00:00:00.000Z",
    minForecastsForProposal: 1,
    maxStepPct: 100,
    minEvaluationRecords: 1
  });
  assert.equal(out.total_resolved_events, 2);
  assert.equal(out.evaluated_events, 1);
  assert.equal(out.skipped.insufficient_prior_weight_history, 1);
  assert.equal(out.status, "MEASURED");
});

test("synthetic walk-forward weighting can beat equal weighting without retroactive fitting", () => {
  const dir = temp();
  const ps = { ASTRA: 0.9, LYRA: 0.7, ATLAS: 0.3, SOL: 0.1 };
  event(dir, { recordId: "r1", issuedAt: "2026-10-01T18:00:00.000Z", resolveAt: "2026-10-01T19:00:00.000Z", outcome: 1, probabilities: ps });
  event(dir, { recordId: "r2", issuedAt: "2026-10-02T18:00:00.000Z", resolveAt: "2026-10-02T19:00:00.000Z", outcome: 1, probabilities: ps });
  event(dir, { recordId: "r3", issuedAt: "2026-10-03T18:00:00.000Z", resolveAt: "2026-10-03T19:00:00.000Z", outcome: 1, probabilities: ps });
  const out = walkForwardShadowWeightEvaluation(dir, {
    as_of: "2026-10-04T00:00:00.000Z",
    minForecastsForProposal: 1,
    maxStepPct: 100,
    minEvaluationRecords: 2
  });
  assert.equal(out.evaluated_events, 2);
  assert.equal(out.status, "MEASURED");
  assert.ok(out.delta_vs_equal.brier_improvement > 0);
  assert.ok(out.delta_vs_equal.log_loss_improvement > 0);
});

test("custom current weights are comparison-only and never auto-applied", () => {
  const dir = temp();
  event(dir, {
    recordId: "r1", issuedAt: "2026-10-01T18:00:00.000Z", resolveAt: "2026-10-01T19:00:00.000Z", outcome: 1,
    probabilities: { ASTRA: 0.9, LYRA: 0.7, ATLAS: 0.3, SOL: 0.1 }
  });
  const out = buildShadowWeighting(dir, {
    as_of: "2026-10-02T00:00:00.000Z",
    currentWeights: { ASTRA: 2, LYRA: 1, ATLAS: 1, SOL: 1 },
    minForecastsForProposal: 1,
    maxStepPct: 5,
    minEvaluationRecords: 1
  });
  assert.deepEqual(out.proposal.current_shares, { ASTRA: 0.4, LYRA: 0.2, ATLAS: 0.2, SOL: 0.2 });
  assert.equal(out.proposal.auto_apply, false);
  assert.equal(out.authority.can_modify_agent_weights, false);
});

test("shadow weighting is read-only over the append-only research history", () => {
  const dir = temp();
  event(dir, {
    recordId: "r1", issuedAt: "2026-10-01T18:00:00.000Z", resolveAt: "2026-10-01T19:00:00.000Z", outcome: 1,
    probabilities: { ASTRA: 0.9, LYRA: 0.7, ATLAS: 0.3, SOL: 0.1 }
  });
  const before = historySummary(dir);
  buildShadowWeighting(dir, { as_of: "2026-10-02T00:00:00.000Z", minForecastsForProposal: 1, minEvaluationRecords: 1 });
  assert.deepEqual(historySummary(dir), before);
});

test("invalid or non-positive live comparison weights fail closed", () => {
  const dir = temp();
  assert.throws(() => buildShadowWeighting(dir, { currentWeights: { ASTRA: 0 } }), /currentWeights\.ASTRA/);
  assert.throws(() => buildShadowWeighting(dir, { maxStepPct: 0 }), /maxStepPct/);
});
