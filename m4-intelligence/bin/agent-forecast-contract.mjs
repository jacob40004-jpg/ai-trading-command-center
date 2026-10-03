#!/usr/bin/env node
import fs from "node:fs";
import { captureAgentProbabilitySignals, historySummary, issueCalibratedAgentForecasts } from "../src/history.js";

const [file, idxRaw = "0", historyDir, resolveAt] = process.argv.slice(2);
const idx = Number(idxRaw);
if (!file || !historyDir || !resolveAt) {
  console.error("usage: node bin/agent-forecast-contract.mjs <decision-record-or-export.json> <record-index> <history-dir> <resolve-at>");
  process.exit(2);
}
if (!Number.isInteger(idx) || idx < 0) {
  console.error("record-index must be a non-negative integer");
  process.exit(2);
}
const raw = JSON.parse(fs.readFileSync(file, "utf8"));
const record = Array.isArray(raw.records) ? raw.records[idx] : raw;
if (!record) {
  console.error(`record index ${idx} not found`);
  process.exit(2);
}
const capture = captureAgentProbabilitySignals(historyDir, record, { resolve_at: resolveAt });
const forecasts = issueCalibratedAgentForecasts(historyDir, { record_id: record.id });
process.stdout.write(JSON.stringify({ ok: true, record_id: record.id, capture, forecasts, history: historySummary(historyDir) }, null, 2) + "\n");
