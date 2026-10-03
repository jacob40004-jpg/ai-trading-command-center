import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractAgentProbabilitySignals, calibrateAgentProbability } from "../src/agent-probability.js";
import {
  appendLedgerEntry,
  appendMarketObservation,
  captureAgentProbabilitySignals,
  historySummary,
  issueCalibratedAgentForecasts,
  resolveDueAgentSignals,
  runResearchCycleFromDecisionRecordV3WithHistory
} from "../src/history.js";

const fixtureUrl = new URL("../../tcc-snapshot/test/fixtures/v3-live-reject.redacted.json", import.meta.url);
const load = () => JSON.parse(fs.readFileSync(fixtureUrl, "utf8"));
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "m4-agent-prob-"));
const resolveAt = "2026-10-02T20:00:00.000Z";

test("agent probability contract extracts only directional forecasters without fabricating probability", () => {
  const x = extractAgentProbabilitySignals(load(), { resolve_at: resolveAt });
  assert.deepEqual(x.signals.map((s) => s.agent), ["ASTRA", "LYRA", "ATLAS", "SOL"]);
  assert.equal(x.abstentions.length, 0);
  assert.equal(x.signals[0].reference_price, 764.96);
  for (const signal of x.signals) {
    assert.equal(Object.hasOwn(signal, "probability"), false);
    assert.match(signal.strength_bucket, /^0\./);
  }
});

test("cold-start agents abstain instead of converting confidence to probability", () => {
  const dir = temp();
  const record = load();
  runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir: dir });
  const captured = captureAgentProbabilitySignals(dir, record, { resolve_at: resolveAt });
  const issued = issueCalibratedAgentForecasts(dir, { record_id: record.id });
  assert.equal(captured.appended, 4);
  assert.equal(issued.issued.length, 0);
  assert.equal(issued.abstentions.length, 4);
  assert.equal(issued.abstentions.every((x) => x.reason === "INSUFFICIENT_AGENT_HISTORY"), true);
  assert.equal(historySummary(dir)["agent-signals"], 4);
  assert.equal(historySummary(dir).forecasts, 0);
});

test("agent signals resolve only from due timestamped SPY observations", () => {
  const dir = temp();
  const record = load();
  runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir: dir });
  captureAgentProbabilitySignals(dir, record, { resolve_at: resolveAt });
  appendMarketObservation(dir, { symbol: "SPY", price: 766, observed_at: "2026-10-02T20:01:00.000Z" });
  const out = resolveDueAgentSignals(dir, { as_of: "2026-10-02T20:02:00.000Z", max_observation_lag_minutes: 5 });
  assert.equal(out.resolved.length, 4);
  assert.equal(out.resolved.every((x) => x.outcome === 1), true);
  assert.equal(historySummary(dir)["agent-signal-outcomes"], 4);
});

test("empirical bucket calibration produces a probability only after minimum history", () => {
  const record = load();
  const signal = extractAgentProbabilitySignals(record, { resolve_at: resolveAt }).signals.find((x) => x.agent === "ATLAS");
  const history = Array.from({ length: 30 }, (_, i) => ({ signal: { ...signal, source_record_id: `old-${i}` }, outcome: i < 18 ? 1 : 0 }));
  const result = calibrateAgentProbability(signal, history, { minAgentSamples: 30, minBucketSamples: 12 });
  assert.equal(result.status, "FORECAST");
  assert.equal(result.probability, 0.59375);
  assert.equal(result.calibration.n_bucket, 30);
});

test("calibrated history can issue an explicit forecast while untrained agents still abstain", () => {
  const dir = temp();
  const record = load();
  runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir: dir });
  const current = captureAgentProbabilitySignals(dir, record, { resolve_at: resolveAt });
  const atlas = current.signals.find((x) => x.signal.agent === "ATLAS").signal;
  for (let i = 0; i < 30; i += 1) {
    const id = `atlas-hist-${i}`;
    appendLedgerEntry(dir, "agent-signals", {
      dedupe_key: id,
      recorded_at: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T15:00:00.000Z`,
      payload: { signal_id: id, record_id: `old-${i}`, signal: { ...atlas, source_record_id: `old-${i}`, issued_at: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T15:00:00.000Z` }, mode: "SHADOW_RESEARCH_ONLY" }
    });
    appendLedgerEntry(dir, "agent-signal-outcomes", {
      dedupe_key: id,
      recorded_at: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T20:00:00.000Z`,
      payload: { signal_id: id, record_id: `old-${i}`, agent: "ATLAS", outcome: i < 18 ? 1 : 0, resolved_at: `2026-09-${String((i % 28) + 1).padStart(2, "0")}T20:00:00.000Z`, observed_price: 765 }
    });
  }
  const issued = issueCalibratedAgentForecasts(dir, { record_id: record.id });
  assert.equal(issued.issued.length, 1);
  assert.equal(issued.issued[0].probability, 0.59375);
  assert.equal(issued.abstentions.length, 3);
  assert.equal(historySummary(dir).forecasts, 1);
});
