import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendExplicitForecast,
  appendLedgerEntry,
  appendMarketObservation,
  historySummary,
  loadForecastHistory,
  resolveDueForecasts
} from "../src/history.js";
import { calibrationByAgent } from "../src/calibration.js";
import { resolveExplicitForecast, validateExplicitForecast } from "../src/probabilistic.js";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "m4-probability-"));
const seedCycle = (dir, recordId = "r1") => appendLedgerEntry(dir, "cycles", {
  dedupe_key: recordId,
  recorded_at: "2026-10-01T15:00:00Z",
  payload: { record_id: recordId, mode: "SHADOW_RESEARCH_ONLY" }
});

const base = {
  agent: "ASTRA",
  target: "SPY_PRICE_ABOVE_REFERENCE_AT",
  horizon: "1D",
  probability: 0.62,
  symbol: "SPY",
  reference_price: 770,
  issued_at: "2026-10-01T15:00:00Z",
  resolve_at: "2026-10-02T20:00:00Z",
  provenance: "EXPLICIT_AGENT_FORECAST"
};

test("explicit forecasts require declared probabilities and resolution semantics", () => {
  const f = validateExplicitForecast(base);
  assert.equal(f.probability, 0.62);
  assert.equal(f.symbol, "SPY");
  assert.throws(() => validateExplicitForecast({ ...base, probability: undefined }), /finite/);
  assert.throws(() => validateExplicitForecast({ ...base, resolve_at: base.issued_at }), /must be after/);
});

test("forecast resolution is deterministic from a timestamped SPY observation", () => {
  const resolved = resolveExplicitForecast(base, { symbol: "SPY", price: 772.5, observed_at: "2026-10-02T20:00:00Z" });
  assert.equal(resolved.outcome, 1);
  assert.equal(resolved.observed_price, 772.5);
  assert.throws(() => resolveExplicitForecast(base, { symbol: "SPY", price: 772.5, observed_at: "2026-10-02T19:59:59Z" }), /NOT_DUE/);
});

test("forecast issuance is bound to an existing research cycle and is idempotent", () => {
  const dir = temp();
  seedCycle(dir);
  const a = appendExplicitForecast(dir, { record_id: "r1", ...base });
  const b = appendExplicitForecast(dir, { record_id: "r1", ...base });
  assert.equal(a.appended, true);
  assert.equal(b.appended, false);
  assert.equal(a.forecast_id, b.forecast_id);
  assert.equal(historySummary(dir).forecasts, 1);
  assert.throws(() => appendExplicitForecast(dir, { record_id: "missing", ...base }), /unknown record_id/);
});

test("due forecasts resolve only from observations at or after resolve_at within lag window", () => {
  const dir = temp();
  seedCycle(dir);
  const issued = appendExplicitForecast(dir, { record_id: "r1", ...base });
  appendMarketObservation(dir, { symbol: "SPY", price: 769, observed_at: "2026-10-02T19:59:00Z" });
  let out = resolveDueForecasts(dir, { as_of: "2026-10-02T20:05:00Z", max_observation_lag_minutes: 10 });
  assert.equal(out.resolved.length, 0);
  assert.equal(out.pending[0].status, "AWAITING_OBSERVATION");
  appendMarketObservation(dir, { symbol: "SPY", price: 771, observed_at: "2026-10-02T20:03:00Z" });
  out = resolveDueForecasts(dir, { as_of: "2026-10-02T20:05:00Z", max_observation_lag_minutes: 10 });
  assert.equal(out.resolved.length, 1);
  assert.equal(out.resolved[0].forecast_id, issued.forecast_id);
  assert.equal(out.resolved[0].outcome, 1);
  assert.equal(historySummary(dir)["forecast-outcomes"], 1);
});

test("resolved explicit forecasts feed calibration without converting confidence scores", () => {
  const dir = temp();
  seedCycle(dir);
  appendExplicitForecast(dir, { record_id: "r1", ...base });
  appendMarketObservation(dir, { symbol: "SPY", price: 771, observed_at: "2026-10-02T20:00:00Z" });
  resolveDueForecasts(dir, { as_of: "2026-10-02T20:00:00Z" });
  const hist = loadForecastHistory(dir);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].forecast.probability, 0.62);
  const report = calibrationByAgent(hist);
  assert.equal(report.ASTRA.n, 1);
  assert.equal(report.ASTRA.mean_brier, 0.1444);
});

test("history summary exposes market observations and forecast outcomes", () => {
  const dir = temp();
  seedCycle(dir);
  appendExplicitForecast(dir, { record_id: "r1", ...base });
  appendMarketObservation(dir, { symbol: "SPY", price: 771, observed_at: "2026-10-02T20:00:00Z" });
  resolveDueForecasts(dir, { as_of: "2026-10-02T20:00:00Z" });
  const s = historySummary(dir);
  assert.equal(s.cycles, 1);
  assert.equal(s.forecasts, 1);
  assert.equal(s["market-observations"], 1);
  assert.equal(s["forecast-outcomes"], 1);
});
