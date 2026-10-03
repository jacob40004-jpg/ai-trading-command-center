#!/usr/bin/env node
import { buildShadowWeighting } from "../src/shadow-weighting.js";

const [dir, asOf] = process.argv.slice(2);
if (!dir) {
  console.error("usage: node bin/shadow-weighting.mjs <history-dir> [as-of]");
  process.exit(2);
}

const result = buildShadowWeighting(dir, { ...(asOf ? { as_of: asOf } : {}) });
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
