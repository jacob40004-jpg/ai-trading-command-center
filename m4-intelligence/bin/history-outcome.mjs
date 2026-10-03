#!/usr/bin/env node
import { appendForecastOutcome, appendTradeOutcome, appendSourceOutcome, historySummary } from "../src/history.js";

const [kind, dir, id, value, arg5, arg6] = process.argv.slice(2);
if (!kind || !dir || !id || value == null) {
  console.error("usage:\n  forecast <history-dir> <forecast-id> <0|1> <resolved-at>\n  trade <history-dir> <record-id> <pnl> <regime> <closed-at>\n  source <history-dir> <signal-id> <0|1> <resolved-at>");
  process.exit(2);
}
let result;
if (kind === "forecast") result = appendForecastOutcome(dir, { forecast_id: id, outcome: Number(value), resolved_at: arg5 });
else if (kind === "trade") result = appendTradeOutcome(dir, { record_id: id, pnl: Number(value), regime: arg5 ?? "UNKNOWN", closed_at: arg6, mode: "SHADOW" });
else if (kind === "source") result = appendSourceOutcome(dir, { signal_id: id, success: Number(value), resolved_at: arg5 });
else {
  console.error("kind must be forecast, trade, or source");
  process.exit(2);
}
process.stdout.write(JSON.stringify({ ok: true, appended: result.appended, entry_hash: result.entry.entry_hash, history: historySummary(dir) }, null, 2) + "\n");
