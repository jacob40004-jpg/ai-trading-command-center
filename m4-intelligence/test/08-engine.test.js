import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { runResearchCycle } from "../src/engine.js";

test("combined research cycle remains non-executing", () => {
  const input = JSON.parse(fs.readFileSync(new URL("../fixtures/sample-input.json", import.meta.url), "utf8"));
  const out = runResearchCycle(input);
  assert.equal(out.mode, "SHADOW_RESEARCH_ONLY");
  assert.equal(out.authority.can_place_orders, false);
  assert.equal(out.authority.can_override_trade_gate, false);
  assert.ok(out.regime);
  assert.ok(out.disagreement);
  assert.ok(out.sentinel);
});
