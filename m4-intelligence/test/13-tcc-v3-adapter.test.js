import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { adaptDecisionRecordV3, runResearchCycleFromDecisionRecordV3 } from "../src/tcc-v3-adapter.js";

const fixtureUrl = new URL("../../tcc-snapshot/test/fixtures/v3-live-reject.redacted.json", import.meta.url);
const load = () => JSON.parse(fs.readFileSync(fixtureUrl, "utf8"));

test("real schema-v3 fixture adapts without mutating the source record", () => {
  const record = load();
  const before = JSON.stringify(record);
  const adapted = adaptDecisionRecordV3(record);
  assert.equal(JSON.stringify(record), before);
  assert.equal(adapted.mode, "SHADOW_RESEARCH_ONLY");
  assert.equal(adapted.source_record.integrity_verified, true);
});

test("adapter maps only directly supported regime observations", () => {
  const adapted = adaptDecisionRecordV3(load());
  assert.equal(adapted.input.observation.vix, 16.39);
  assert.equal(adapted.input.observation.return_5d_pct, -0.67);
  assert.equal(adapted.input.observation.realized_vol_20d_pct, null);
  assert.equal(adapted.input.observation.breadth_pct, null);
  assert.equal(adapted.availability.observation.realized_vol_20d_pct, "UNAVAILABLE");
  assert.equal(adapted.availability.observation.breadth_pct, "UNAVAILABLE");
});

test("model confidence scores are never fabricated into probabilities", () => {
  const adapted = adaptDecisionRecordV3(load());
  assert.deepEqual(adapted.input.forecasts, []);
  assert.equal(adapted.availability.calibrated_agent_probabilities, "UNAVAILABLE");
});

test("canonical book-risk percentage is reused without account-dollar fields", () => {
  const adapted = adaptDecisionRecordV3(load());
  assert.equal(adapted.input.health.book_risk_pct, 69.86);
  assert.equal(adapted.source_record.canonical_book_risk_pct, 69.86);
  const s = JSON.stringify(adapted);
  for (const forbidden of ["equity_cents", "max_loss_cents", "cycle_id", "side_exposure_cents", "qty_present", "natural_credit_cents"]) {
    assert.equal(s.includes(forbidden), false, `must not expose ${forbidden}`);
  }
});

test("TCC event calendar maps to research events without external enrichment", () => {
  const adapted = adaptDecisionRecordV3(load());
  assert.ok(adapted.input.events.length >= 1);
  const nfp = adapted.input.events.find((e) => e.type === "NFP");
  assert.ok(nfp);
  assert.equal(nfp.provider, "TCC_INTERNAL");
  assert.equal(nfp.severity, "HIGH");
});

test("tampered decision record fails closed on integrity verification", () => {
  const record = load();
  record.decision.market.spy += 1;
  assert.throws(() => adaptDecisionRecordV3(record), /integrity hash does not verify/);
});

test("wrong schema fails closed", () => {
  const record = load();
  record.schema = 2;
  assert.throws(() => adaptDecisionRecordV3(record), /schema must equal 3/);
});

test("research cycle from a real v3 record remains non-executing", () => {
  const out = runResearchCycleFromDecisionRecordV3(load());
  assert.equal(out.mode, "SHADOW_RESEARCH_ONLY");
  assert.equal(out.authority.can_place_orders, false);
  assert.equal(out.authority.can_modify_orders, false);
  assert.equal(out.authority.can_override_trade_gate, false);
  assert.equal(out.adapter.source_record.gate_decision, "REJECT");
  assert.equal(out.sentinel.action, "HALT_NEW_TRADES");
});
