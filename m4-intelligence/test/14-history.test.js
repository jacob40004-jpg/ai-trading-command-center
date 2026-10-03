import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  appendForecastOutcome,
  appendLedgerEntry,
  appendSourceOutcome,
  appendTradeOutcome,
  historySummary,
  loadForecastHistory,
  loadSourceHistory,
  loadTradeHistory,
  persistResearchCycle,
  readLedger,
  runResearchCycleFromDecisionRecordV3WithHistory
} from "../src/history.js";
import { adaptDecisionRecordV3, runResearchCycleFromDecisionRecordV3 } from "../src/tcc-v3-adapter.js";

const fixtureUrl = new URL("../../tcc-snapshot/test/fixtures/v3-live-reject.redacted.json", import.meta.url);
const load = () => JSON.parse(fs.readFileSync(fixtureUrl, "utf8"));
const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "m4-history-"));

test("append-only ledger is hash chained and idempotent", () => {
  const dir = temp();
  const a = appendLedgerEntry(dir, "cycles", { dedupe_key: "r1", recorded_at: "2026-01-01T00:00:00Z", payload: { x: 1 } });
  const b = appendLedgerEntry(dir, "cycles", { dedupe_key: "r2", recorded_at: "2026-01-01T00:01:00Z", payload: { x: 2 } });
  const again = appendLedgerEntry(dir, "cycles", { dedupe_key: "r1", recorded_at: "2026-01-01T00:02:00Z", payload: { x: 1 } });
  assert.equal(a.appended, true);
  assert.equal(b.entry.prev_hash, a.entry.entry_hash);
  assert.equal(again.appended, false);
  assert.equal(readLedger(dir, "cycles").length, 2);
});

test("same dedupe key with different payload fails closed", () => {
  const dir = temp();
  appendLedgerEntry(dir, "cycles", { dedupe_key: "r1", recorded_at: "2026-01-01T00:00:00Z", payload: { x: 1 } });
  assert.throws(() => appendLedgerEntry(dir, "cycles", { dedupe_key: "r1", recorded_at: "2026-01-01T00:01:00Z", payload: { x: 2 } }), /M4_HISTORY_CONFLICT/);
});

test("tampered ledger fails closed", () => {
  const dir = temp();
  appendLedgerEntry(dir, "cycles", { dedupe_key: "r1", recorded_at: "2026-01-01T00:00:00Z", payload: { x: 1 } });
  const file = path.join(dir, "cycles.jsonl");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"x":1', '"x":9'));
  assert.throws(() => readLedger(dir, "cycles"), /M4_HISTORY_INTEGRITY_ERROR/);
});

test("real v3 cycle persists only normalized research fields", () => {
  const dir = temp();
  const record = load();
  const adapted = adaptDecisionRecordV3(record);
  const cycle = runResearchCycleFromDecisionRecordV3(record);
  const p = persistResearchCycle(dir, { record, adapted, cycle });
  assert.equal(p.cycle_appended, true);
  const text = fs.readFileSync(path.join(dir, "cycles.jsonl"), "utf8");
  for (const forbidden of ["equity_cents", "max_loss_cents", "cycle_id", "natural_credit_cents", "qty_present"]) {
    assert.equal(text.includes(forbidden), false, `must not persist ${forbidden}`);
  }
  assert.equal(JSON.parse(text).payload.gate_decision, "REJECT");
});

test("replaying the same real record is idempotent", () => {
  const dir = temp();
  const record = load();
  const a = runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir: dir });
  const b = runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir: dir });
  assert.equal(a.persistence.cycle_appended, true);
  assert.equal(b.persistence.cycle_appended, false);
  assert.equal(historySummary(dir).cycles, 1);
});

test("resolved forecast history is loadable for calibration", () => {
  const dir = temp();
  appendLedgerEntry(dir, "forecasts", {
    dedupe_key: "f1", recorded_at: "2026-01-01T00:00:00Z",
    payload: { forecast_id: "f1", record_id: "r1", issued_at: "2026-01-01T00:00:00Z", forecast: { agent: "ASTRA", target: "UP", horizon: "1D", probability: 0.6 }, mode: "SHADOW_RESEARCH_ONLY" }
  });
  appendForecastOutcome(dir, { forecast_id: "f1", outcome: 1, resolved_at: "2026-01-02T00:00:00Z" });
  assert.deepEqual(loadForecastHistory(dir), [{ forecast: { agent: "ASTRA", target: "UP", horizon: "1D", probability: 0.6 }, outcome: 1 }]);
});

test("source and trade outcomes feed only resolved histories", () => {
  const dir = temp();
  appendLedgerEntry(dir, "source-signals", {
    dedupe_key: "s1", recorded_at: "2026-01-01T00:00:00Z",
    payload: { signal_id: "s1", record_id: "r1", source: "GROK", observed_at: "2026-01-01T00:00:00Z", type: "SOCIAL", title: "x", advisory_only: true }
  });
  appendSourceOutcome(dir, { signal_id: "s1", success: 1, resolved_at: "2026-01-02T00:00:00Z" });
  appendTradeOutcome(dir, { record_id: "r1", pnl: 12.5, regime: "TREND_UP", closed_at: "2026-01-02T00:00:00Z", mode: "SHADOW" });
  assert.deepEqual(loadSourceHistory(dir), [{ source: "GROK", success: 1 }]);
  assert.deepEqual(loadTradeHistory(dir), [{ pnl: 12.5, regime: "TREND_UP", record_id: "r1", mode: "SHADOW" }]);
});

test("live execution outcomes are refused from M4 research history", () => {
  const dir = temp();
  assert.throws(() => appendTradeOutcome(dir, { record_id: "r1", pnl: 1, regime: "X", closed_at: "2026-01-02T00:00:00Z", mode: "LIVE" }), /PAPER or SHADOW/);
});
