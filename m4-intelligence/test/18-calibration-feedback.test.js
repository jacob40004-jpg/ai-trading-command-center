import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCalibrationFeedback, loadAgentCalibrationSamples } from "../src/calibration-feedback.js";
import { appendExplicitForecast, appendForecastOutcome, appendLedgerEntry, historySummary } from "../src/history.js";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "m4-calibration-feedback-"));

function cycle(dir, recordId, regime = { trend: "RANGE", volatility: "NORMAL", event_risk: "LOW" }) {
  appendLedgerEntry(dir, "cycles", {
    dedupe_key: recordId,
    recorded_at: "2026-10-01T19:00:00.000Z",
    payload: { record_id: recordId, regime, mode: "SHADOW_RESEARCH_ONLY" }
  });
}

function sample(dir, { id, recordId, agent = "ASTRA", direction = "BULLISH", strengthBucket = "0.50-0.75", outcome = 1, resolvedAt = "2026-10-02T20:00:00.000Z", target = "SPY_PRICE_ABOVE_REFERENCE_AT" }) {
  cycle(dir, recordId);
  appendLedgerEntry(dir, "agent-signals", {
    dedupe_key: id,
    recorded_at: "2026-10-01T19:00:00.000Z",
    payload: {
      signal_id: id,
      record_id: recordId,
      signal: {
        agent, target, horizon: "NEXT_REGULAR_CLOSE", symbol: "SPY", direction,
        strength: 0.6, strength_bucket: strengthBucket, reference_price: 765,
        issued_at: "2026-10-01T19:00:00.000Z", resolve_at: resolvedAt,
        source_record_id: recordId, provenance: "TCC_V3_AGENT_SIGNAL", abstain: false
      },
      mode: "SHADOW_RESEARCH_ONLY"
    }
  });
  appendLedgerEntry(dir, "agent-signal-outcomes", {
    dedupe_key: id,
    recorded_at: resolvedAt,
    payload: { signal_id: id, record_id: recordId, agent, outcome, resolved_at: resolvedAt, observed_price: 770 }
  });
}

test("resolved agent samples join back to cycle regime through source_record_id", () => {
  const dir = temp();
  sample(dir, { id: "s1", recordId: "r1" });
  const rows = loadAgentCalibrationSamples(dir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].record_id, "r1");
  assert.deepEqual(rows[0].regime, { trend: "RANGE", volatility: "NORMAL", event_risk: "LOW" });
});

test("directional accuracy treats bullish and bearish as directional claims while neutral remains descriptive", () => {
  const dir = temp();
  sample(dir, { id: "s1", recordId: "r1", direction: "BULLISH", outcome: 1 });
  sample(dir, { id: "s2", recordId: "r2", direction: "BEARISH", outcome: 0 });
  sample(dir, { id: "s3", recordId: "r3", direction: "NEUTRAL", outcome: 1 });
  const out = buildCalibrationFeedback(dir, { as_of: "2026-10-03T00:00:00.000Z", minAgentSamples: 1, minContextSamples: 1 });
  assert.equal(out.agents.ASTRA.overall.n, 3);
  assert.equal(out.agents.ASTRA.overall.directional_n, 2);
  assert.equal(out.agents.ASTRA.overall.directional_accuracy, 1);
  assert.equal(out.agents.ASTRA.overall.event_rate, 0.666667);
});

test("minimum sample guards abstain without fabricating measured skill", () => {
  const dir = temp();
  sample(dir, { id: "s1", recordId: "r1" });
  const out = buildCalibrationFeedback(dir, { as_of: "2026-10-03T00:00:00.000Z", minAgentSamples: 30, minContextSamples: 12 });
  assert.equal(out.agents.ASTRA.status, "ABSTAIN");
  assert.equal(out.agents.ASTRA.reason, "INSUFFICIENT_AGENT_HISTORY");
  assert.equal(out.agents.ASTRA.by_context["BULLISH|0.50-0.75|RANGE|NORMAL|LOW"].status, "ABSTAIN");
});

test("regime-conditioned context is deterministic and recent window is separate from long-term history", () => {
  const dir = temp();
  sample(dir, { id: "s1", recordId: "r1", outcome: 0, resolvedAt: "2026-10-01T20:00:00.000Z" });
  sample(dir, { id: "s2", recordId: "r2", outcome: 1, resolvedAt: "2026-10-02T20:00:00.000Z" });
  const out = buildCalibrationFeedback(dir, { as_of: "2026-10-03T00:00:00.000Z", recentWindow: 1, minAgentSamples: 1, minContextSamples: 1 });
  assert.equal(out.agents.ASTRA.overall.event_rate, 0.5);
  assert.equal(out.agents.ASTRA.recent.n, 1);
  assert.equal(out.agents.ASTRA.recent.event_rate, 1);
  assert.equal(out.agents.ASTRA.by_regime["RANGE|NORMAL|LOW"].n, 2);
});

test("resolved empirical forecasts expose Brier and calibration metrics but remain guarded until sample minimum", () => {
  const dir = temp();
  cycle(dir, "r1");
  const issued = appendExplicitForecast(dir, {
    record_id: "r1", agent: "ASTRA", target: "SPY_PRICE_ABOVE_REFERENCE_AT", horizon: "NEXT_REGULAR_CLOSE",
    probability: 0.7, symbol: "SPY", reference_price: 765,
    issued_at: "2026-10-01T19:00:00.000Z", resolve_at: "2026-10-02T20:00:00.000Z",
    provenance: "EMPIRICAL_AGENT_CALIBRATION_V1"
  });
  appendForecastOutcome(dir, { forecast_id: issued.forecast_id, outcome: 1, resolved_at: "2026-10-02T20:00:00.000Z" });
  const out = buildCalibrationFeedback(dir, { as_of: "2026-10-03T00:00:00.000Z", minProbabilitySamples: 20 });
  assert.equal(out.agents.ASTRA.probability_metrics.n, 1);
  assert.equal(out.agents.ASTRA.probability_metrics.mean_brier, 0.09);
  assert.equal(out.agents.ASTRA.probability_metrics.status, "ABSTAIN");
  assert.equal(out.agents.ASTRA.probability_metrics.reason, "INSUFFICIENT_PROBABILITY_HISTORY");
});

test("missing cycle context fails closed instead of silently inventing regime metadata", () => {
  const dir = temp();
  appendLedgerEntry(dir, "agent-signals", {
    dedupe_key: "s1", recorded_at: "2026-10-01T19:00:00.000Z",
    payload: { signal_id: "s1", record_id: "missing", signal: { agent: "ASTRA", target: "SPY_PRICE_ABOVE_REFERENCE_AT", horizon: "NEXT_REGULAR_CLOSE", direction: "BULLISH", strength: 0.6, strength_bucket: "0.50-0.75", issued_at: "2026-10-01T19:00:00.000Z", resolve_at: "2026-10-02T20:00:00.000Z", source_record_id: "missing" } }
  });
  appendLedgerEntry(dir, "agent-signal-outcomes", {
    dedupe_key: "s1", recorded_at: "2026-10-02T20:00:00.000Z",
    payload: { signal_id: "s1", record_id: "missing", agent: "ASTRA", outcome: 1, resolved_at: "2026-10-02T20:00:00.000Z", observed_price: 770 }
  });
  assert.throws(() => buildCalibrationFeedback(dir, { as_of: "2026-10-03T00:00:00.000Z" }), /missing cycle/);
});

test("calibration feedback is read-only and has no execution or Gate authority", () => {
  const dir = temp();
  sample(dir, { id: "s1", recordId: "r1" });
  const before = historySummary(dir);
  const out = buildCalibrationFeedback(dir, { as_of: "2026-10-03T00:00:00.000Z", minAgentSamples: 1, minContextSamples: 1 });
  assert.deepEqual(historySummary(dir), before);
  assert.equal(out.authority.mode, "RESEARCH_ONLY");
  assert.equal(out.authority.can_modify_agent_weights, false);
  assert.equal(out.authority.can_override_trade_gate, false);
  assert.equal(out.authority.can_authorize_execution, false);
});
