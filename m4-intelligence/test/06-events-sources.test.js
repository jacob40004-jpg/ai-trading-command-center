import test from "node:test";
import assert from "node:assert/strict";
import { dedupeEvents } from "../src/events.js";
import { sourceReputation } from "../src/sources.js";

test("dedupes identical normalized events", () => {
  const e = { type: "FED", severity: "HIGH", provider: "NEWS", observed_at: "2026-10-02T20:00:00Z", scheduled_at: "2026-10-02T21:00:00Z", title: "Fed remarks", confidence: 1 };
  assert.equal(dedupeEvents([e, e]).length, 1);
});

test("source influence stays zero before minimum sample", () => {
  const r = sourceReputation([{ source: "x", success: 1 }, { source: "x", success: 0 }], { minSamplesForInfluence: 20 });
  assert.equal(r.x.influence_eligible, false);
  assert.equal(r.x.suggested_influence, 0);
});
