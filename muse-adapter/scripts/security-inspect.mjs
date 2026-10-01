// Static security inspection of the isolated Muse adapter.
// Proves, at code level, that src/ has no import, dependency, network target or execution path to:
// brokers, Robinhood order tools, the Trade Gate, agents/weights, Decision Records, account state,
// or any file/process/network capability beyond the single Meta API client.
//
// Usage: node scripts/security-inspect.mjs          (prints a report; exit code 1 on any finding)
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOWED_BUILTINS = new Set(['node:crypto', 'node:util']);
const NETWORK_FILE = 'client.js';                 // the only module allowed to touch fetch
const VOCAB_EXEMPT = new Set(['detectors.js']);   // pure deny-list data: must have zero imports (verified below)
// M3B: only these modules may import the network client. Validators, templates, prompts, schemas and audit may not.
const CLIENT_IMPORTERS = new Set(['adapter.js', 'index.js']);
const TCC_FLAG = 'MUSE_TCC_SNAPSHOTS_ENABLED';       // the feature flag name may be read in exactly one module
const TCC_FLAG_OWNER = 'config.js';

const BANNED_CODE = [
  ['eval', /\beval\s*\(/], ['Function constructor', /\bnew\s+Function\b|\bFunction\s*\(/],
  ['child_process', /child_process|\bspawn\s*\(|\bexecSync\s*\(|\bexec\s*\(/], ['process.env', /process\.env/],
  ['process.exit/argv', /process\.(exit|argv|binding)/], ['require()', /\brequire\s*\(/], ['dynamic import()', /\bimport\s*\(/],
  ['filesystem access', /\b(writeFile|appendFile|readFile|unlink|rmSync|mkdirSync|createWriteStream|createReadStream)\b/],
  ['raw sockets / http modules', /node:(net|http|https|http2|dgram|tls|dns|worker_threads|vm|cluster)/],
  ['browser storage / DOM', /\b(localStorage|sessionStorage|indexedDB|document\.|window\.)/],
];
const BROKER_VOCAB = /robinhood|\bbroker(age)?\b|place_(equity|option|crypto)_order|cancel_(equity|option|crypto)_order|exercise_option|replace_\w*order|get_accounts|get_portfolio|get_(equity|option|crypto)_(positions|orders)|mcp__|TradeGate|drCreate|drResolve|loadDecisions|agentWeights|setWeights|learningEngine|sentinel/i;

function stripComments(code) {
  const noBlock = code.replace(/\/\*[\s\S]*?\*\//g, '');
  return noBlock.split('\n').map(line => {
    if (/^\s*\/\//.test(line)) return '';
    const i = line.indexOf(' //');
    return i >= 0 ? line.slice(0, i) : line;
  }).join('\n');
}
function importsOf(code) {
  const specs = [];
  for (const m of code.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/g)) specs.push(m[1]);
  for (const m of code.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)) specs.push(m[1]);
  return specs;
}

export function runInspection({ srcDir = join(ROOT, 'src'), pkgPath = join(ROOT, 'package.json') } = {}) {
  const findings = [];
  const graph = {};
  const files = readdirSync(srcDir).filter(f => f.endsWith('.js')).sort();
  const known = new Set(files);
  for (const f of files) {
    const raw = readFileSync(join(srcDir, f), 'utf8');
    const code = stripComments(raw);
    const specs = importsOf(code);
    graph[f] = specs;
    for (const s of specs) {
      if (ALLOWED_BUILTINS.has(s)) continue;
      if (/^\.\/[A-Za-z0-9_-]+\.js$/.test(s) && known.has(s.slice(2))) continue;
      findings.push(`${f}: disallowed import "${s}"`);
    }
    for (const [name, re] of BANNED_CODE) if (re.test(code)) findings.push(`${f}: banned construct: ${name}`);
    if (f !== NETWORK_FILE && (/\bfetch\s*\(/.test(code) || /globalThis\.fetch/.test(code) || /XMLHttpRequest|WebSocket|EventSource|sendBeacon/.test(code))) {
      findings.push(`${f}: network access outside ${NETWORK_FILE}`);
    }
    for (const m of code.matchAll(/https?:\/\/[^\s'"`)\]]+/g)) {
      if (!/^https:\/\/api\.meta\.ai(\/v1)?\b/.test(m[0])) findings.push(`${f}: URL other than api.meta.ai: ${m[0]}`);
    }
    if (!VOCAB_EXEMPT.has(f) && BROKER_VOCAB.test(code)) findings.push(`${f}: broker / order / TCC vocabulary in executable code`);
  }
  for (const f of VOCAB_EXEMPT) {
    if (graph[f] && graph[f].length) findings.push(`${f}: exempt deny-list module must have no imports`);
  }
  // M3B rules
  for (const [f, specs] of Object.entries(graph)) {
    if (!CLIENT_IMPORTERS.has(f) && specs.includes('./client.js')) findings.push(`${f}: only ${[...CLIENT_IMPORTERS].join(' and ')} may import the network client`);
  }
  for (const f of files) {
    const code = stripComments(readFileSync(join(srcDir, f), 'utf8'));
    if (f !== TCC_FLAG_OWNER && code.includes(TCC_FLAG)) findings.push(`${f}: the TCC feature flag may only be read in ${TCC_FLAG_OWNER}`);
  }
  // package manifest: zero dependencies of any kind
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies']) {
      if (pkg[k] && Object.keys(pkg[k]).length) findings.push(`package.json: ${k} must be empty`);
    }
    for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) if (/curl|wget|npm (i|install)|npx/.test(cmd)) findings.push(`package.json: script "${name}" fetches or installs code`);
  } else findings.push('package.json missing');
  const externalImports = [...new Set(Object.values(graph).flat().filter(s => !s.startsWith('./')))].sort();
  return { findings, report: { modules: files.length, externalImports, graph, networkFile: NETWORK_FILE, vocabExempt: [...VOCAB_EXEMPT] } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { findings, report } = runInspection();
  console.log(`Modules inspected:   ${report.modules}`);
  console.log(`External imports:    ${report.externalImports.join(', ') || '(none)'}`);
  console.log(`Only network module: ${report.networkFile} -> https://api.meta.ai/v1/chat/completions`);
  console.log(`Dependencies:        none`);
  if (findings.length) { console.log(`\nFINDINGS (${findings.length}):`); findings.forEach(f => console.log(` - ${f}`)); process.exit(1); }
  console.log('\nRESULT: no path to any broker, order tool, Trade Gate, agent, Decision Record, learning engine, Sentinel, or account state.');
}
