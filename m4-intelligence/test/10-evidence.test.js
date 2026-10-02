import test from "node:test";
import assert from "node:assert/strict";
import { normalizeEvidence } from "../src/evidence.js";

test("external evidence is advisory and cannot override gate", () => {
  const e = normalizeEvidence({ provider: "GROK", observed_at: "2026-10-02T20:00:00Z", kind: "SOCIAL", summary: "Narrative acceleration", confidence: 0.7 });
  assert.equal(e.advisory_only, true);
  assert.equal(e.can_override_trade_gate, false);
  assert.equal(e.provider, "GROK");
});
