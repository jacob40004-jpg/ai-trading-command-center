#!/usr/bin/env node
import { appendMarketObservation, historySummary } from "../src/history.js";

const [dir, symbol, price, observedAt] = process.argv.slice(2);
if (!dir || !symbol || price == null || !observedAt) {
  console.error("usage: node bin/market-observation.mjs <history-dir> <symbol> <price> <observed-at>");
  process.exit(2);
}
const result = appendMarketObservation(dir, { symbol, price: Number(price), observed_at: observedAt });
process.stdout.write(JSON.stringify({ ok: true, appended: result.appended, entry_hash: result.entry.entry_hash, history: historySummary(dir) }, null, 2) + "\n");
