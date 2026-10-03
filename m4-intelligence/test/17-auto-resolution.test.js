import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAutoResolution } from "../src/auto-resolution.js";
import {
  appendExplicitForecast,
  appendLedgerEntry,
  captureAgentProbabilitySignals,
  historySummary,
  readLedger,
  runResearchCycleFromDecisionRecordV3WithHistory
} from "../src/history.js";

const fixtureUrl = new URL("../../tcc-snapshot/test/fixtures/v3-live-reject.redacted.json", import.meta.url);
const load = () => JSON.parse(fs.readFileSync(fixtureUrl, "utf8"));
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "m4-auto-resolution-"));
const resolveAt = "2026-10-02T20:00:00.000Z";

function seedRealSignals(dir) {
  const record = load();
  runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir: dir });
  captureAgentProbabilitySignals(dir, record, { resolve_at: resolveAt });
  return record;
}

test("auto resolution appends one trusted close and resolves every due agent signal", () => {
  const dir = temp();
  seedRealSignals(dir);
  const out = runAutoResolution(dir, {
    symbol: "SPY", price: 766, observed_at: resolveAt, source: "MANUAL_VERIFIED_CLOSE", observation_kind: "REGULAR_CLOSE"
  });
  assert.equal(out.observation.appended, true);
  assert.equal(out.agent_signals.resolved.length, 4);
  assert.equal(out.agent_signals.resolved.every((x) => x.outcome === 1), true);
  assert.equal(out.calibration_samples_by_agent.ASTRA, 1);
  assert.equal(out.calibration_samples_by_agent.LYRA, 1);
  assert.equal(out.calibration_samples_by_agent.ATLAS, 1);
  assert.equal(out.calibration_samples_by_agent.SOL, 1);
  assert.equal(out.authority, "RESEARCH_ONLY");
  assert.equal(historySummary(dir)["resolution-runs"], 1);
});

test("auto resolution resolves due explicit forecasts in the same pass", () => {
  const dir = temp();
  const record = seedRealSignals(dir);
  appendExplicitForecast(dir, {
    record_id: record.id,
    agent: "ATLAS",
    target: "SPY_PRICE_ABOVE_REFERENCE_AT",
    horizon: "NEXT_REGULAR_CLOSE",
    probability: 0.6,
    symbol: "SPY",
    reference_price: 764.96,
    issued_at: "2026-10-01T19:00:00.000Z",
    resolve_at: resolveAt,
    provenance: "TEST_EXPLICIT"
  });
  const out = runAutoResolution(dir, {
    symbol: "SPY", price: 766, observed_at: resolveAt, source: "TCC_MARKET_DATA", observation_kind: "REGULAR_CLOSE"
  });
  assert.equal(out.forecasts.resolved.length, 1);
  assert.equal(out.forecasts.resolved[0].outcome, 1);
  assert.equal(historySummary(dir)["forecast-outcomes"], 1);
});

test("replaying the same trusted close is idempotent", () => {
  const dir = temp();
  seedRealSignals(dir);
  const spec = { symbol: "SPY", price: 766, observed_at: resolveAt, source: "MANUAL_VERIFIED_CLOSE", observation_kind: "REGULAR_CLOSE" };
  const a = runAutoResolution(dir, spec);
  const b = runAutoResolution(dir, spec);
  assert.equal(a.observation.appended, true);
  assert.equal(b.observation.appended, false);
  assert.equal(b.resolution_run_appended, false);
  assert.equal(b.agent_signals.resolved.length, 0);
  const summary = historySummary(dir);
  assert.equal(summary["market-observations"], 1);
  assert.equal(summary["agent-signal-outcomes"], 4);
  assert.equal(summary["resolution-runs"], 1);
});

test("untrusted observation source fails closed without mutating history", () => {
  const dir = temp();
  seedRealSignals(dir);
  const before = historySummary(dir);
  assert.throws(() => runAutoResolution(dir, {
    symbol: "SPY", price: 766, observed_at: resolveAt, source: "RANDOM_WEB_TEXT", observation_kind: "REGULAR_CLOSE"
  }), /untrusted observation source/);
  assert.deepEqual(historySummary(dir), before);
});

test("an observation outside the lag window cannot resolve a due signal", () => {
  const dir = temp();
  seedRealSignals(dir);
  const late = "2026-10-02T21:01:00.000Z";
  const out = runAutoResolution(dir, {
    symbol: "SPY", price: 766, observed_at: late, source: "MANUAL_VERIFIED_CLOSE", observation_kind: "REGULAR_CLOSE"
  }, { as_of: late, max_observation_lag_minutes: 60 });
  assert.equal(out.agent_signals.resolved.length, 0);
  assert.equal(out.agent_signals.pending.every((x) => x.status === "AWAITING_OBSERVATION"), true);
  assert.equal(historySummary(dir)["agent-signal-outcomes"], 0);
});

test("invalid due agent signal fails preflight before observation append", () => {
  const dir = temp();
  appendLedgerEntry(dir, "agent-signals", {
    dedupe_key: "bad-signal",
    recorded_at: "2026-10-01T19:00:00.000Z",
    payload: {
      signal_id: "bad-signal",
      record_id: "r-bad",
      signal: {
        agent: "ASTRA", symbol: "SPY", target: "MADE_UP_TARGET", reference_price: 765,
        issued_at: "2026-10-01T19:00:00.000Z", resolve_at: resolveAt
      },
      mode: "SHADOW_RESEARCH_ONLY"
    }
  });
  assert.throws(() => runAutoResolution(dir, {
    symbol: "SPY", price: 766, observed_at: resolveAt, source: "MANUAL_VERIFIED_CLOSE", observation_kind: "REGULAR_CLOSE"
  }), /unsupported target/);
  assert.equal(readLedger(dir, "market-observations").length, 0);
  assert.equal(readLedger(dir, "resolution-runs").length, 0);
});
