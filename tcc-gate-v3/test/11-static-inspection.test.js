// Audit static inspection A–J, DEMO non-persistence, and chain-loader fail-closed behaviour, against the exact shipped file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { loadEngine } from '../lib/engine.mjs';
import { loadApp } from '../lib/app.mjs';
import { readCurrent, readBaseline, regions, REPO } from '../lib/source.mjs';
const E = loadEngine(), html = readCurrent(), C = regions(html), B = regions(readBaseline());
const src = n => C.get(`s1:${n}#0`).text;
const script = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/g).join('\n');
// region-attributed scan of script 1 (column-0 comments excluded, as in the splitter)
const scan = re => { const out = {}; for (const [k, v] of C) { const m = v.text.match(re); if (m) out[k] = m.length; } return out; };

test('A. one authoritative HARD_RULES configuration', () => {
  assert.equal((html.match(/const HARD_RULES = hrFreeze\(\{/g) || []).length, 1);
  for (const id of ['HR-BOOK-RISK', 'HR-MIN-DTE', 'HR-MIN-CREDIT', 'HR-MAX-QTY']) assert.equal((html.match(new RegExp(`id:"${id}"`, 'g')) || []).length, 1, id);
  assert.ok(Object.isFrozen(E.HARD_RULES) && E.HARD_RULES.rules.every(Object.isFrozen));
  for (const n of ['openPaper', 'drCaptureScheduled', 'eligibleExps', 'paperAcctState']) assert.match(src(n), /En\.HARD_RULES/, `${n} reads limits from HARD_RULES`);
});

test('B. finalizeGate is the only normal path that assigns the final decision', () => {
  const pass = {}; for (const [k, v] of C) for (const m of v.text.matchAll(/(.{0,3})"PASS"/g)) if (!/[=!]==?\s*$/.test(m[1])) pass[k] = (pass[k] || 0) + 1;
  assert.deepEqual(Object.keys(pass).sort(), ['s1:drGate#0', 's1:evaluateHardRules#0', 's1:finalizeGate#0']);
  assert.match(src('drGate'), /const pass = res\.decision==="PASS" && !!H && H\.passed===true && H\.results\.length===En\.HARD_RULES\.rules\.length && H\.results\.every/);
  for (const s of ['"NO TRADE — HARD RULE FAILED"', '"CLEAR — ALL CHECKS PASS"', '"REVIEW REQUIRED"']) {
    const where = Object.keys(scan(new RegExp(s.replace(/[—]/g, '.'), 'g'))).filter(k => !/drGate|gateView|drDetail/.test(k));
    assert.deepEqual(where, ['s1:finalizeGate#0'], s);
  }
  assert.match(src('gate'), /return finalizeGate\(hard, checks\);/); assert.match(src('gateCondor'), /return finalizeGate\(hard, checks\);/);
});

test('C. no LUNA / SOL / council / Muse / UI / advisory path can turn a hard failure into PASS', () => {
  assert.deepEqual(scan(/\.(decision|passed|hard)\s*=(?!=)/g), {}, 'nothing assigns a gate decision / hard result after the fact');
  const codeOnly = html.replace(/(^|[^:"'`\\])\/\/[^\n]*/g, '$1');   // drop // comments (one documentation comment names Muse as excluded)
  assert.ok(!/muse|meta\.ai|llama/i.test(codeOnly), 'no Muse / Meta code path anywhere in the product file');
  assert.equal((html.match(/muse/gi) || []).length, 1, 'the only mention is the evaluator comment stating Muse has no input');
  for (const n of ['council', 'prelim', 'skeptic', 'scout', 'optionsAgent', 'macroAgent', 'gateView', 'drLuna', 'advisoryChecks']) assert.ok(!/finalizeGate|evaluateHardRules|\.decision\s*=/.test(src(n)), n);
  assert.match(src('drLuna'), /veto: gateRes \? \(\(hardBad\.length\|\|bad\.length\)\?"YES":"NO"\)/, 'LUNA can only add a veto');
  assert.match(src('finalizeGate'), /!hardOk \? \["REJECT","NO TRADE — HARD RULE FAILED","bad"\]/, 'hard failure is checked first and is terminal');
});

test('D. no second active book-risk calculation', () => {
  assert.ok(!/\btml\b|callML\+=|putML\+=/.test(src('watcher')));
  for (const n of ['advisoryChecks', 'drLuna', 'accountRiskBlock', 'renderBreach', 'gateView']) assert.ok(!/(totalMaxLoss|maxLoss)\s*\+=|reduce\([^)]*maxLoss/.test(src(n)), n);
  assert.match(src('watcher'), /totalMaxLoss:bookML, book:BK/);
  // every remaining maxLoss use is a single position / proposal (verified list)
  const uses = Object.keys(scan(/maxLoss|max_loss/g)).sort();
  assert.deepEqual(uses, ['s1:advisoryChecks#0', 's1:bookRisk#0', 's1:buildSpreads#0', 's1:canonicalBookRisk#0', 's1:demoData#0', 's1:drDetail#0', 's1:drGateCtx#0', 's1:drLuna#0', 's1:drTrade#0', 's1:evaluateHardRules#0', 's1:gateView#0', 's1:hardInputFrom#0', 's1:openPaper#0', 's1:theater#0', 's1:watcher#0']);
});

test('E. missing / stale / malformed safety-critical inputs fail closed (static evidence; behaviour in 03/04/05/09)', () => {
  const ev = src('evaluateHardRules');
  for (const re of [/quantity missing \(never defaulted\)/, /natural credit unavailable/, /expiration or evaluation date missing or invalid/, /account state timestamp missing/, /s old \(limit/, /not from the same refresh cycle/, /book risk \$\{b\.status\|\|"UNKNOWN"\}/, /input was not produced for this hard-rule set/]) assert.match(ev, re);
  assert.match(src('gate'), /try\{ hard=evaluateHardRules\(hardInputFrom\(pr, ctx\)\); \}catch\(x\)\{ hard=null; \}/);
  assert.equal(E.finalizeGate(null, {}).decision, 'REJECT');
});

test('F/G. no gate code acts on existing positions; no new broker-write tool', () => {
  const tools = h => new Set([...h.matchAll(/(?:rh|call\(RH,)\s*\(?\s*"([a-z_]+)"/g)].map(m => m[1]));
  const before = tools(readBaseline()), after = tools(html);
  const added = [...after].filter(t => !before.has(t)).sort();
  assert.ok(added.every(t => /^get_/.test(t)), `new tools are read-only: ${added}`);
  assert.ok(![...after].some(t => /place|cancel|exercise|replace|modify|close|submit/.test(t)) || [...after].filter(t => /place|cancel|exercise|replace|modify|close|submit/.test(t)).every(t => before.has(t)), 'no new write tools');
  for (const n of ['gate', 'gateCondor', 'advisoryChecks', 'evaluateHardRules', 'hardInputFrom', 'bookRisk', 'canonicalBookRisk', 'finalizeGate', 'hardAcctState', 'paperAcctState', 'drGateCtx', 'drGateTrade'])
    assert.ok(!/\brh\(|call\(RH|S\.(spreads|loose|acct)\s*=[^=]/.test(src(n)), n);
});

test('H. no migration / backfill / rewrite of v2 Decision Records', () => {
  for (const n of ['drCreate', 'drSaveOutcome', 'loadDecisions', 'drHash', 'drFreeze', 'drVerify']) assert.equal(C.get(`s1:${n}#0`).sha, B.get(`s1:${n}#0`).sha, n);
  const writes = h => (h.match(/\.doc\([^)]*\)\.(set|update|delete)\(/g) || []).length;
  assert.equal(writes(html), writes(readBaseline()), 'no new database write call sites');
  assert.match(src('drResolve'), /\(rec\.schema\|\|0\)>=3 \?[\s\S]*: \{\}\);/, 'v2 grades keep the v29 shape');
});

test('I. PAPER and LIVE contexts are isolated', () => {
  assert.ok(!/S\.(spreads|loose|acct|posCycle)\b/.test(src('paperAcctState')), 'paper book never reads live state');
  assert.ok(!/S\.paper\b/.test(src('hardAcctState')), 'live book never reads paper state');
  assert.match(src('drGateCtx'), /const P=context==="PAPER", AS=P\?paperAcctState\(\):hardAcctState\(\)/);
  assert.match(src('evaluateHardRules'), /book risk belongs to a different account context/);
});

test('J. M3A and M3B are unchanged from their accepted compatibility baselines', () => {
  const m3a = execFileSync('git', ['-C', REPO, 'diff', '--stat', '626a77791889462fb81504df1a09660b086c662c', '--', 'tcc-snapshot', ':(exclude)tcc-snapshot/test/09-schema-v3.test.js']).toString();
  const m3b = execFileSync('git', ['-C', REPO, 'diff', '--stat', '9a9d66c8bbd2f7dc7a1dfb34a16ab652b3f32ab3', '--', 'muse-adapter']).toString();
  assert.equal(m3a, ''); assert.equal(m3b, '');
  const st = execFileSync('git', ['-C', REPO, 'status', '--porcelain', '--', 'muse-adapter', 'tcc-snapshot', ':(exclude)tcc-snapshot/test/09-schema-v3.test.js']).toString(); assert.equal(st, '');
});

test('DEMO non-persistence: DEMO records are never stored, never outcome-written, never create paper trades', async () => {
  assert.match(src('drCreate'), /if\(mode!=="DEMO"\)\{ const col=drCol\(\)/); assert.match(src('drSaveOutcome'), /if\(rec\.mode==="DEMO"\) return/);
  assert.match(src('drRecordGate'), /mode:S\.demo\?"DEMO":"LIVE"/); assert.match(src('drCaptureScheduled'), /if\(S\.demo\)\{[^}]*drCreate\(\{mode:"DEMO"/);
  assert.match(src('drRecordPaper'), /if\(!tr\|\|S\.demo\) return;/);
  const S = { demo: true, db: true, mcp: true, cn: {}, m: { price: 760 }, paper: { trades: {} } };
  const { X } = loadApp(['openPaper'], { S, sessionInfo: () => ({ open: true, min: 600 }), loadEligibleChain: async () => { throw new Error('must not load'); } });
  await X.openPaper(); assert.deepEqual(Object.keys(S.paper.trades), []);
});

test('CHAIN LOADER fails closed: broker errors / rate limiting yield no chain (no candidate), never a partial PASS', async () => {
  const P = 761.64, calls = { n: 0 };
  const g = { S: { m: { price: P } }, rh: async () => { calls.n++; throw Object.assign(new Error('429'), { code: 429 }); }, todayET: () => E.etDateOf(Date.now()), diag: () => {} };
  const { X } = loadApp(['SPY_CHAIN', 'n', 'nextCursor', 'addDays', 'dow', 'loadChainFor', 'eligibleExps', 'loadEligibleChain'], g);
  assert.equal(await X.loadEligibleChain(), null); assert.ok(calls.n <= 6);
});
