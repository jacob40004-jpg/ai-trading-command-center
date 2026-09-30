#!/usr/bin/env node
// Local CLI: read ONE Decision Record JSON file, print the sanitized snapshot. Reads a file, writes to stdout/stderr only.
// No network, no environment access, no file writes (redirect stdout yourself if you want a file).
import { readFileSync } from 'node:fs';
import { generateSnapshot } from '../src/index.js';

const args = process.argv.slice(2);
const pretty = args.includes('--pretty');
const path = args.find(a => !a.startsWith('--'));
if (!path) { console.error('usage: node bin/generate.mjs <decision-record.json> [--pretty]'); process.exit(2); }
let record;
try { record = JSON.parse(readFileSync(path, 'utf8')); } catch { console.error('could not read or parse the input file'); process.exit(2); }
const r = generateSnapshot(record);
if (!r.ok) { console.error('GENERATION FAILED CLOSED:'); r.errors.forEach(e => console.error(`  - ${e}`)); process.exit(1); }
console.error(`ok | bytes=${r.bytes} | sha256=${r.sha256} | nodes=${r.metrics.nodes} | withheld=${r.report.text_withheld} nulled=${r.report.values_nulled} capped=${r.report.items_capped}`);
console.log(pretty ? JSON.stringify(JSON.parse(r.canonical), null, 2) : r.canonical);
