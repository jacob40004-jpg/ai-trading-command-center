#!/usr/bin/env node
import { buildCalibrationFeedback } from "../src/calibration-feedback.js";

const [dir, asOf] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node bin/calibration-feedback.mjs <history-dir> [as-of]");
  process.exit(2);
}

const result = buildCalibrationFeedback(dir, { ...(asOf ? { as_of: asOf } : {}) });
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
