import test from "node:test";
import assert from "node:assert/strict";
import { evaluateMicrostructure } from "../src/microstructure.js";

test("marks stale quotes poor", () => {
  const r = evaluateMicrostructure({ bid: 0.3, ask: 0.35, quote_age_ms: 7000, bid_size: 10, ask_size: 10, order_size: 1 });
  assert.equal(r.liquidity_state, "POOR");
  assert.equal(r.stale, true);
});
