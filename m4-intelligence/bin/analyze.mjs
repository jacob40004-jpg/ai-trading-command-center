#!/usr/bin/env node
import fs from "node:fs";
import { runResearchCycle } from "../src/engine.js";

const file = process.argv[2];
if (!file) {
  console.error("Usage: node bin/analyze.mjs <input.json>");
  process.exit(2);
}
const input = JSON.parse(fs.readFileSync(file, "utf8"));
console.log(JSON.stringify(runResearchCycle(input), null, 2));
