#!/usr/bin/env node
import fs from "node:fs";
import { runResearchCycleFromDecisionRecordV3 } from "../src/tcc-v3-adapter.js";

const file = process.argv[2];
const idx = Number(process.argv[3] ?? 0);
if (!file) {
  console.error("usage: node bin/analyze-record.mjs <decision-record-or-export.json> [record-index]");
  process.exit(2);
}
if (!Number.isInteger(idx) || idx < 0) {
  console.error("record-index must be a non-negative integer");
  process.exit(2);
}

const raw = JSON.parse(fs.readFileSync(file, "utf8"));
const record = Array.isArray(raw?.records) ? raw.records[idx] : raw;
if (!record) {
  console.error(`record index ${idx} not found`);
  process.exit(2);
}
const out = runResearchCycleFromDecisionRecordV3(record);
process.stdout.write(JSON.stringify(out, null, 2) + "\n");
