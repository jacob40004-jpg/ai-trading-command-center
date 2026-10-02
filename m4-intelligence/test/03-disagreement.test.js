import test from "node:test";
import assert from "node:assert/strict";
import { disagreementReport } from "../src/disagreement.js";

test("flags strong model conflict", () => {
  const r = disagreementReport([
    { agent: "ASTRA", target: "X", horizon: "1D", probability: 0.8 },
    { agent: "NYX", target: "X", horizon: "1D", probability: 0.2 },
    { agent: "MUSE", target: "X", horizon: "1D", probability: 0.5 }
  ]);
  assert.equal(r.level, "HIGH");
  assert.equal(r.conflict, true);
});
