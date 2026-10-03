#!/usr/bin/env node
import { runAutoResolution } from "../src/auto-resolution.js";

const [historyDir, priceRaw, observedAt, source = "MANUAL_VERIFIED_CLOSE", lagRaw = "240"] = process.argv.slice(2);
if (!historyDir || priceRaw == null || !observedAt) {
  console.error("usage: node bin/auto-resolve.mjs <history-dir> <spy-close-price> <observed-at> [source] [max-lag-minutes]");
  process.exit(2);
}

const result = runAutoResolution(historyDir, {
  symbol: "SPY",
  price: Number(priceRaw),
  observed_at: observedAt,
  source,
  observation_kind: "REGULAR_CLOSE"
}, {
  as_of: observedAt,
  max_observation_lag_minutes: Number(lagRaw)
});

process.stdout.write(JSON.stringify({ ok: true, ...result }, null, 2) + "\n");
