#!/usr/bin/env node
import { resolveDueForecasts, historySummary } from "../src/history.js";

const [dir, asOf, maxLagMinutes] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node bin/forecast-resolve.mjs <history-dir> [as-of] [max-observation-lag-minutes]");
  process.exit(2);
}
const result = resolveDueForecasts(dir, {
  ...(asOf ? { as_of: asOf } : {}),
  ...(maxLagMinutes != null ? { max_observation_lag_minutes: Number(maxLagMinutes) } : {})
});
process.stdout.write(JSON.stringify({ ok: true, ...result, history: historySummary(dir) }, null, 2) + "\n");
