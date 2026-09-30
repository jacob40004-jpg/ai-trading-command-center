#!/usr/bin/env node
// STATIC ISOLATION INSPECTOR for tcc-snapshot (M3A). Proves, from the source text alone, that:
//   - src/ is a pure synchronous transformation: imports only node:crypto and local files; no I/O, network, env, timers, eval;
//   - bin/ only reads one file (node:fs readFileSync, node:path, node:url) and prints; it writes nothing;
//   - nothing references Muse/Meta endpoints, the muse-adapter package, Robinhood tooling or any broker write verb;
//   - there is no URL, host name or IP literal anywhere.
// Exit 0 = PASS, 1 = FAIL. `--self-test` proves the inspector catches every violation class.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ALLOWED_IMPORTS = new Set(['node:crypto']);
const BIN_ALLOWED_IMPORTS = new Set(['node:fs', 'node:path', 'node:url']);
const FS_WRITE = /\b(writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|unlink|unlinkSync|rm|rmSync|rmdir|mkdir|mkdirSync|rename|renameSync|copyFile|copyFileSync|truncate|symlink|chmod|chown|open|openSync)\b/;
const COMMON_FORBIDDEN = [
  ['network API', /\b(fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|navigator\.sendBeacon)\s*\(|\bglobalThis\.fetch\b|\bnew\s+(WebSocket|EventSource)\b/],
  ['network module', /node:(http|https|http2|net|dns|tls|dgram|child_process|worker_threads|cluster|vm|inspector|repl|readline|os|v8)\b|from\s+['"](http|https|net|dns|tls|dgram|child_process|worker_threads|cluster|vm)['"]/],
  ['URL/host literal', /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[a-z0-9-]+\.(?:com|net|org|io|ai|dev|app|co|us|gov)\b/i],
  ['dynamic code', /\beval\s*\(|new\s+Function\s*\(|\bFunction\s*\(|\bimport\s*\(|\brequire\s*\(|\bprocess\.binding\b/],
  ['environment access', /\bprocess\.env\b/],
  ['Muse/Meta endpoint or package', /api\.meta\.ai|dev\.meta\.ai|meta\.ai\b|muse-adapter|META_MODEL_API_KEY|createMuseAdapter|\banalyze\s*\(/i],
  ['broker tool or write verb', /place_(equity|option|crypto)_order|cancel_(equity|option|crypto)_order|exercise_option|review_(equity|option)_order|preview_crypto_order|agent\.robinhood|\bplaceOrder\b|\bsubmitOrder\b|\bcancelOrder\b|\bexecuteTrade\b|\bsendOrder\b/i],
];
// Vocabulary lists legitimately NAME these words as things to block. They are data, not capability.
const VOCAB_FILES = new Set(['detect.js', 'text.js']);
const VOCAB_ONLY = [['Robinhood/broker reference', /robinhood|brokerage/i]];
const SRC_EXTRA_FORBIDDEN = [
  ['async/timer code (src must be synchronous)', /\basync\b|\bawait\b|\bPromise\b|\bsetTimeout\b|\bsetInterval\b|\bsetImmediate\b|\bqueueMicrotask\b|\bprocess\.nextTick\b/],
  ['process access (src is pure)', /\bprocess\.(argv|exit|cwd|stdin|stdout|stderr|on|kill|chdir|umask)\b/],
  ['clock or randomness (src must be deterministic)', /\bDate\.now\s*\(|\bnew\s+Date\s*\(\s*\)|\bMath\.random\b|\bperformance\.now\b|\bcrypto\.random\w*\b|\brandomBytes\b|\brandomUUID\b/],
];
const importsOf = text => [...text.matchAll(/(?:^|\n)\s*(?:import\s+(?:[^'"]*?\s+from\s+)?|export\s+[^'"\n]*?\s+from\s+)['"]([^'"]+)['"]/g)].map(m => m[1]);
const stripComments = t => t.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1');

// files: [{ path, kind: 'src' | 'bin' | 'script', text }]
export function scan(files) {
  const v = [];
  for (const f of files) {
    const name = f.path.split('/').pop(), code = stripComments(f.text);
    const add = (rule, detail) => v.push({ file: f.path, rule, detail });
    // imports
    for (const spec of importsOf(code)) {
      const local = spec.startsWith('./') || spec.startsWith('../');
      if (f.kind === 'src') {
        if (local ? !/^\.\/[A-Za-z0-9_-]+\.js$/.test(spec) : !SRC_ALLOWED_IMPORTS.has(spec)) add('disallowed import in src', spec);
      } else if (f.kind === 'bin') {
        if (local ? !/^\.\.\/src\/index\.js$/.test(spec) : !BIN_ALLOWED_IMPORTS.has(spec)) add('disallowed import in bin', spec);
      } else if (f.kind === 'script') {
        if (!local && !BIN_ALLOWED_IMPORTS.has(spec)) add('disallowed import in script', spec);
      }
    }
    if (f.kind === 'script') continue;                       // the inspector's own rule tables are data; its imports were checked above
    for (const [rule, re] of COMMON_FORBIDDEN) { const m = re.exec(code); if (m) add(rule, m[0].slice(0, 60)); }
    if (!VOCAB_FILES.has(name)) for (const [rule, re] of VOCAB_ONLY) { const m = re.exec(code); if (m) add(rule, m[0]); }
    if (f.kind === 'src') for (const [rule, re] of SRC_EXTRA_FORBIDDEN) { const m = re.exec(code); if (m) add(rule, m[0].slice(0, 60)); }
    if (f.kind === 'bin' && FS_WRITE.test(code.replace(/readFileSync/g, ''))) add('filesystem write in bin', FS_WRITE.exec(code.replace(/readFileSync/g, ''))[0]);
    if (f.kind === 'src' && /\bfrom\s+['"]node:fs/.test(code)) add('filesystem access in src', 'node:fs');
  }
  return v;
}

const walk = (dir, exts) => readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? walk(p, exts) : exts.some(e => n.endsWith(e)) ? [p] : []; });
export function collect(root) {
  const rel = p => relative(root, p).split('\\').join('/');
  return [...walk(join(root, 'src'), ['.js']).map(p => ({ path: rel(p), kind: 'src', text: readFileSync(p, 'utf8') })),
    ...walk(join(root, 'bin'), ['.mjs', '.js']).map(p => ({ path: rel(p), kind: 'bin', text: readFileSync(p, 'utf8') })),
    ...walk(join(root, 'scripts'), ['.mjs', '.js']).map(p => ({ path: rel(p), kind: 'script', text: readFileSync(p, 'utf8') }))];
}

// Each sample MUST be flagged; the clean sample MUST NOT be.
export const SELF_TEST_CASES = [
  ['network fetch in src', { path: 'src/a.js', kind: 'src', text: "export const x = () => fetch('x');" }, 'network API'],
  ['https literal', { path: 'src/a.js', kind: 'src', text: "export const u = 'https://example.org/x';" }, 'URL/host literal'],
  ['bare host literal', { path: 'src/a.js', kind: 'src', text: "export const u = 'api.example.com';" }, 'URL/host literal'],
  ['ip literal', { path: 'src/a.js', kind: 'src', text: "export const u = '10.0.0.1';" }, 'URL/host literal'],
  ['node:http import', { path: 'src/a.js', kind: 'src', text: "import http from 'node:http';" }, 'disallowed import in src'],
  ['node:net module use', { path: 'src/a.js', kind: 'src', text: "import net from 'node:net'; export default net;" }, 'network module'],
  ['node:fs in src', { path: 'src/a.js', kind: 'src', text: "import { readFileSync } from 'node:fs';" }, 'disallowed import in src'],
  ['child_process', { path: 'src/a.js', kind: 'src', text: "import cp from 'node:child_process';" }, 'network module'],
  ['third-party import', { path: 'src/a.js', kind: 'src', text: "import x from 'left-pad';" }, 'disallowed import in src'],
  ['import of the muse adapter', { path: 'src/a.js', kind: 'src', text: "import { createMuseAdapter } from '../../muse-adapter/src/index.js';" }, 'disallowed import in src'],
  ['muse-adapter mention', { path: 'src/a.js', kind: 'src', text: "export const p = 'muse-adapter';" }, 'Muse/Meta endpoint or package'],
  ['meta endpoint', { path: 'src/a.js', kind: 'src', text: "export const p = 'api.meta.ai';" }, 'URL/host literal'],
  ['dynamic import', { path: 'src/a.js', kind: 'src', text: "export const m = () => import('x');" }, 'dynamic code'],
  ['eval', { path: 'src/a.js', kind: 'src', text: 'export const e = s => eval(s);' }, 'dynamic code'],
  ['env access', { path: 'src/a.js', kind: 'src', text: 'export const k = process.env.KEY;' }, 'environment access'],
  ['async code in src', { path: 'src/a.js', kind: 'src', text: 'export async function f() { await 1; }' }, 'async/timer code (src must be synchronous)'],
  ['timer in src', { path: 'src/a.js', kind: 'src', text: 'export const t = () => setTimeout(() => 1, 5);' }, 'async/timer code (src must be synchronous)'],
  ['clock in src', { path: 'src/a.js', kind: 'src', text: 'export const n = () => Date.now();' }, 'clock or randomness (src must be deterministic)'],
  ['randomness in src', { path: 'src/a.js', kind: 'src', text: 'export const n = () => Math.random();' }, 'clock or randomness (src must be deterministic)'],
  ['broker write tool name', { path: 'src/a.js', kind: 'src', text: "export const t = 'place_equity_order';" }, 'broker tool or write verb'],
  ['broker write verb', { path: 'src/a.js', kind: 'src', text: 'export function submitOrder() {}' }, 'broker tool or write verb'],
  ['robinhood outside the vocabulary files', { path: 'src/a.js', kind: 'src', text: "export const b = 'robinhood';" }, 'Robinhood/broker reference'],
  ['fs write in bin', { path: 'bin/g.mjs', kind: 'bin', text: "import { writeFileSync } from 'node:fs'; writeFileSync('x', 'y');" }, 'filesystem write in bin'],
  ['network import in bin', { path: 'bin/g.mjs', kind: 'bin', text: "import https from 'node:https';" }, 'disallowed import in bin'],
  ['bin importing something other than ../src/index.js', { path: 'bin/g.mjs', kind: 'bin', text: "import x from '../src/generate.js';" }, 'disallowed import in bin'],
  ['script importing a network module', { path: 'scripts/s.mjs', kind: 'script', text: "import net from 'node:net';" }, 'disallowed import in script'],
];
export const CLEAN_SAMPLES = [
  { path: 'src/ok.js', kind: 'src', text: "import { createHash } from 'node:crypto';\nimport { a } from './a.js';\nexport const h = s => createHash('sha256').update(s).digest('hex'); // no network\n" },
  { path: 'bin/ok.mjs', kind: 'bin', text: "import { readFileSync } from 'node:fs';\nimport { generateSnapshot } from '../src/index.js';\nconsole.log(readFileSync(process.argv[2]));\n" },
];
export function selfTest() {
  const missed = SELF_TEST_CASES.filter(([, file, rule]) => !scan([file]).some(x => x.rule === rule)).map(([n]) => n);
  const falsePositives = CLEAN_SAMPLES.flatMap(f => scan([f]));
  return { cases: SELF_TEST_CASES.length, missed, falsePositives };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const st = selfTest();
  const files = collect(root), v = scan(files);
  console.log(`inspector self-test: ${st.cases - st.missed.length}/${st.cases} violation classes caught, ${st.falsePositives.length} false positives on clean samples`);
  console.log(`scanned ${files.filter(f => f.kind === 'src').length} src + ${files.filter(f => f.kind === 'bin').length} bin + ${files.filter(f => f.kind === 'script').length} script file(s)`);
  v.forEach(x => console.log(`  VIOLATION ${x.file}: ${x.rule} (${x.detail})`));
  const fail = v.length || st.missed.length || st.falsePositives.length;
  console.log(fail ? 'ISOLATION INSPECTION: FAIL' : 'ISOLATION INSPECTION: PASS — src imports only node:crypto; no network, filesystem, env, clock, timer, eval, Muse/Meta or broker reference');
  process.exit(fail ? 1 : 0);
}
