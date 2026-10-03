#!/usr/bin/env node
import { appendExplicitForecast, historySummary } from "../src/history.js";

const [dir, recordId, agent, probability, referencePrice, resolveAt, target = "SPY_PRICE_ABOVE_REFERENCE_AT", horizon = "1D"] = process.argv.slice(2);
if (!dir || !recordId || !agent || probability == null || referencePrice == null || !resolveAt) {
  console.error("usage: node bin/forecast-issue.mjs <history-dir> <record-id> <agent> <probability> <reference-price> <resolve-at> [target] [horizon]");
  process.exit(2);
}
const result = appendExplicitForecast(dir, {
  record_id: recordId,
  agent,
  probability: Number(probability),
  reference_price: Number(referencePrice),
  issued_at: new Date().toISOString(),
  resolve_at: resolveAt,
  target,
  horizon,
  symbol: "SPY",
  provenance: "EXPLICIT_AGENT_FORECAST"
});
process.stdout.write(JSON.stringify({ ok: true, appended: result.appended, forecast_id: result.forecast_id, entry_hash: result.entry.entry_hash, history: historySummary(dir) }, null, 2) + "\n");
