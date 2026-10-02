import test from "node:test";
import assert from "node:assert/strict";
import { sentinelCheck } from "../src/sentinel.js";

test("halts on stale critical feed", () => {
  const r = sentinelCheck({ data_integrity_ok: true, critical_feed_age_sec: 121 });
  assert.equal(r.action, "HALT_NEW_TRADES");
  assert.equal(r.broker_write_permitted, false);
});

test("data integrity failure escalates to kill-switch review", () => {
  const r = sentinelCheck({ data_integrity_ok: false });
  assert.equal(r.action, "KILL_SWITCH_REVIEW");
});
