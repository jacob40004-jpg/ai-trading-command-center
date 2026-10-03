#!/usr/bin/env node
import fs from "node:fs";
import { runResearchCycleFromDecisionRecordV3WithHistory, historySummary } from "../src/history.js";

const file = process.argv[2];
const idx = Number(process.argv[3] ?? 0);
const historyDir = process.argv[4] ?? process.env.M4_HISTORY_DIR;
if (!file || !historyDir) {
  console.error("usage: node bin/record-cycle.mjs <decision-record-or-export.json> [record-index] <history-dir>");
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
const out = runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir: historyDir });
process.stdout.write(JSON.stringify({
  ok: true,
  record_id: out.adapter.source_record.record_id,
  mode: out.mode,
  gate_decision: out.adapter.source_record.gate_decision,
  regime: out.regime,
  research_readiness: out.research_readiness,
  sentinel: out.sentinel,
  persistence: out.persistence,
  history: historySummary(historyDir)
}, null, 2) + "\n");
