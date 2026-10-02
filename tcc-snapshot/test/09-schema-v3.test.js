// Decision Record schema v3 (TCC BUILD v30): explicit compatibility path. Uses ONLY the redacted fixture derived from
// DR-20261001-203259-b4l (account dollars replaced by sentinels, ids synthetic, hash recomputed) and synthetic mutations.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { generateSnapshot, decisionHash, OUTBOUND_SCHEMA_V3, validate } from '../src/index.js';
import { makeRecord, mutated } from './helpers/record.js';

const HERE = dirname(fileURLToPath(import.meta.url)), PKG = join(HERE, '..'), REPO = join(PKG, '..');
const FIX = readFileSync(join(HERE, 'fixtures', 'v3-live-reject.redacted.json'), 'utf8');
const fresh = () => JSON.parse(FIX);
const rehash = r => { r.hash = decisionHash(r.decision); return r; };
const v3 = (fn, keepHash = false) => { const r = fresh(); fn(r, r.decision, r.decision.tradeGate, r.decision.tradeGate.hardRules); return keepHash ? r : rehash(r); };
const ok = r => { const g = generateSnapshot(r); assert.ok(g.ok, JSON.stringify(g.errors)); return g; };
const refused = (r, re) => { const g = generateSnapshot(r); assert.equal(g.ok, false, 'must fail closed'); assert.equal(g.snapshot, undefined, 'no partial output'); if (re) assert.match(g.errors.join(' | '), re); return g; };
// sentinels written into the fixture in place of every account-dollar value
const SENT = [918273645, 827364519, 736451928, 645192837, 551928374, 9182736.45, 8273645.19, -736451.92, 645192.83, 64519.28, 41928374, 31928374];
const keysOf = (v, out = []) => { if (Array.isArray(v)) v.forEach(x => keysOf(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keysOf(x, out); } return out; };

test('A. a valid schema-v3 LIVE record is accepted on the explicit v3 path', () => {
  const g = ok(fresh());
  assert.deepEqual([g.snapshot.schema_version, g.snapshot.sanitization.policy, g.snapshot.trade_gate.context], [3, 'tcc-muse-sanitization-2', 'LIVE']);
  assert.deepEqual(validate(g.snapshot, OUTBOUND_SCHEMA_V3), []);
});

test('B. the structure of DR-20261001-203259-b4l sanitizes successfully (redacted fixture)', () => {
  const r = fresh(); assert.equal(r.schema, 3); assert.equal(decisionHash(r.decision), r.hash);
  const H = ok(r).snapshot.trade_gate.hard_rules;
  assert.deepEqual(H.results.map(x => [x.rule, x.result]), [['HR-BOOK-RISK', 'FAIL'], ['HR-MIN-DTE', 'FAIL'], ['HR-MIN-CREDIT', 'FAIL'], ['HR-MAX-QTY', 'PASS']]);
  assert.deepEqual([H.rules_id, H.rules_version, H.rules_hash, H.passed], ['tcc-new-proposal-hard-rules', 1, 'hr1-faf7b17c8eb5788d', false]);
});

test('C. Gate REJECT and every hard-rule failure survive sanitization', () => {
  const T = ok(fresh()).snapshot.trade_gate;
  assert.deepEqual([T.decision, T.status], ['REJECT', 'NO TRADE — HARD RULE FAILED']);
  const by = Object.fromEntries(T.hard_rules.results.map(x => [x.rule, x]));
  assert.deepEqual([by['HR-BOOK-RISK'].reason_code, by['HR-MIN-DTE'].reason_code, by['HR-MIN-CREDIT'].reason_code], ['ABOVE_LIMIT', 'BELOW_MINIMUM', 'BELOW_MINIMUM']);
  assert.deepEqual([by['HR-MIN-DTE'].observed, by['HR-MIN-DTE'].threshold, by['HR-MIN-DTE'].unit], [1, 5, 'CALENDAR_DAYS']);
  assert.deepEqual([by['HR-MIN-CREDIT'].threshold, by['HR-MIN-CREDIT'].unit, Number.isInteger(by['HR-MIN-CREDIT'].observed)], [25, 'CENTS_PER_SHARE', true]);
});

test('C2. negative natural credit is a legitimate exact integer FAIL and survives sanitization', () => {
  const g = ok(v3((r, d, gate, H) => { H.results[2].observed = -1; H.results[2].result = 'FAIL'; }));
  const c = g.snapshot.trade_gate.hard_rules.results[2];
  assert.deepEqual(c, { rule: 'HR-MIN-CREDIT', result: 'FAIL', operator: '>=', threshold: 25, unit: 'CENTS_PER_SHARE', observed: -1, reason_code: 'BELOW_MINIMUM' });
  assert.deepEqual(validate(g.snapshot, OUTBOUND_SCHEMA_V3), []);
});

test('C3. integer hard-rule outcomes are re-derived; negative credit cannot be forged as PASS', () => {
  refused(v3((r, d, gate, H) => { H.results[2].observed = -1; H.results[2].result = 'PASS'; H.failed = ['HR-BOOK-RISK', 'HR-MIN-DTE']; }), /HR-MIN-CREDIT result inconsistent/);
  // v30 calendarDte can legitimately be negative for an already-past expiration; that remains an exact FAIL.
  const dte = ok(v3((r, d, gate, H) => { H.results[1].observed = -1; H.results[1].result = 'FAIL'; }));
  assert.equal(dte.snapshot.trade_gate.hard_rules.results[1].observed, -1);
  refused(v3((r, d, gate, H) => { H.results[3].observed = -1; H.results[3].result = 'FAIL'; H.failed.push('HR-MAX-QTY'); }), /HR-MAX-QTY observed value malformed/);
});

test('D. HR-MAX-QTY PASS survives; the quantity itself is never exported (existing policy)', () => {
  const q = ok(fresh()).snapshot.trade_gate.hard_rules.results[3];
  assert.deepEqual(q, { rule: 'HR-MAX-QTY', result: 'PASS', operator: '<=', threshold: 3, unit: 'CONTRACTS', observed: null, reason_code: 'WITHIN_LIMIT' });
});

test('E. HR-BOOK-RISK keeps only normalized percentages; no account-dollar value, key or field survives', () => {
  const g = ok(fresh()), T = g.snapshot.trade_gate, b = T.hard_rules.results[0];
  assert.deepEqual([b.unit, b.threshold, typeof b.observed, b.reason_code], ['PERCENT_OF_EQUITY', 10, 'number', 'ABOVE_LIMIT']);
  assert.deepEqual(Object.keys(T.book_risk), ['status', 'risk_pct', 'risk_basis_points']);
  for (const v of SENT) for (const f of [String(v), v.toFixed(2), (v / 100).toFixed(2)]) assert.ok(!new RegExp(`(?<![0-9.])${f.replace('.', '\\.')}(?![0-9])`).test(g.canonical), `sentinel ${f} leaked`);
  const keys = keysOf(g.snapshot).map(k => k.toLowerCase());
  for (const bad of ['equity_cents', 'max_loss_cents', 'existing_max_loss_cents', 'proposed_max_loss_cents', 'total_max_loss_cents', 'side_exposure_cents', 'equity', 'max_loss', 'buying_power', 'balance', 'open_pl', 'cash', 'qty', 'quantity', 'strike', 'collateral', 'cycle_id', 'as_of'])
    assert.ok(!keys.some(k => k === bad || k.includes(bad)), `output key containing ${bad}`);
});

test('F. recursive sensitive-field scan refuses injected account fields at top level, known nested, unexpected nested and array paths', () => {
  const cases = [
    ['top level', r => { r.equity_cents = 1; }],
    ['top level camelCase', r => { r.buyingPower = 1; }],
    ['known nested (unapproved spot)', (r, d, g) => { g.max_loss_cents = 1; }],
    ['known nested (hard rules)', (r, d, g, H) => { H.equity = 1; }],
    ['unexpected nested object', (r, d) => { d.market.extra = { inner: { openPL: -5 } }; }],
    ['array member', (r, d) => { d.astra.evidence[0].balance = 5; }],
    ['array of objects inside results', (r, d, g, H) => { H.results[1].observed_detail = { cash: 1 }; }],
    ['broker identity', (r, d) => { d.meta.accountNumber = 'x'; }],
    ['proposed size elsewhere', (r, d) => { d.proposedTrade.proposedSize = 2; }],
  ];
  for (const [name, fn] of cases) refused(v3(fn), /sensitive field at an unapproved path/);
});

test('G. the raw Decision Record is never embedded (no raw ids, hashes, cycle ids, reasons, meta or gate detail text)', () => {
  const r = fresh(), g = ok(r);
  const raw = [r.id, r.hash, r.decision.tradeGate.bookRisk.cycle_id, ...r.decision.tradeGate.hardRules.results.map(x => x.reason), ...r.decision.tradeGate.reasons,
    ...Object.values(r.decision.tradeGate.checks).flat().map(c => c.d), JSON.stringify(r.decision.meta), r.decision.luna.vetoBasis].filter(s => typeof s === 'string' && s.length >= 12);
  for (const s of raw) assert.ok(!g.canonical.includes(s), 'raw text embedded');
  // raw v3 gate structures never appear (note: "inputs" alone is the legitimate v2 freshness structure)
  assert.ok(!/"decision":\{|"hardRules"|"bookRisk"|"account_context"|"natural_credit_cents"|"qty_present"|"eval_time_ms"|"method_version"|"percent_of_equity"/.test(g.canonical));
});

test('H. schema 2 produces exactly the pre-change sanitized output (golden hashes recorded before any edit)', () => {
  const G = JSON.parse(readFileSync(join(HERE, 'fixtures', 'v2-golden.json'), 'utf8')).cases;
  const V = { default_adversarial: [() => makeRecord(), {}], general: [() => makeRecord(), { mode: 'GENERAL' }], no_proposal: [() => mutated((r, d) => { delete d.proposedTrade; }), {}],
    tampered_hash_ignored_in_v2: [() => mutated(r => { r.hash = '0000000000000000'; }), {}], gate_null: [() => mutated((r, d) => { d.tradeGate = null; }), {}], luna_missing: [() => mutated((r, d) => { delete d.luna; }), {}] };
  for (const [k, [f, o]] of Object.entries(V)) { const g = generateSnapshot(f(), o); assert.equal(g.sha256, G[k].sha256, k); assert.equal(g.bytes, G[k].bytes, k); assert.equal(g.snapshot.snapshot_id, G[k].snapshot_id, k); }
  const s = generateSnapshot(makeRecord()).snapshot;
  assert.deepEqual([s.schema_version, s.sanitization.policy], [2, 'tcc-muse-sanitization-1']);
  assert.ok(!('hard_rules' in s.trade_gate) && !('book_risk' in s.trade_gate) && !('context' in s.trade_gate));
});

test('I. schema 4, unknown and malformed schema values fail closed', () => {
  for (const bad of [4, 1, 0, -3, '3', '2', null, 3.5, Infinity, [3], { v: 3 }, true]) refused(v3(r => { r.schema = bad; }, true), /unsupported Decision Record schema/);
  refused(v3(r => { delete r.schema; }, true), /unsupported Decision Record schema/);
});

test('J. missing or malformed schema-v3 hardRules fail closed', () => {
  const T = [
    ['missing', (r, d, g) => { delete g.hardRules; }, /hardRules missing/],
    ['null while a decision exists', (r, d, g) => { g.hardRules = null; }, /hardRules is null but a gate decision exists/],
    ['not an object', (r, d, g) => { g.hardRules = []; }, /hardRules malformed/],
    ['other rule set id', (r, d, g, H) => { H.rules_id = 'x'; }, /unsupported hard-rule set/],
    ['other rule version', (r, d, g, H) => { H.rules_version = 2; }, /unsupported hard-rule set/],
    ['other rule hash', (r, d, g, H) => { H.rules_hash = 'hr1-0000000000000000'; }, /unsupported hard-rule set/],
    ['passed not boolean', (r, d, g, H) => { H.passed = 'false'; }, /passed malformed/],
    ['three results', (r, d, g, H) => { H.results.pop(); }, /results malformed/],
    ['wrong order', (r, d, g, H) => { [H.results[1], H.results[2]] = [H.results[2], H.results[1]]; }, /result 1 malformed/],
    ['threshold changed', (r, d, g, H) => { H.results[1].threshold = 0; }, /result 1 malformed/],
    ['operator changed', (r, d, g, H) => { H.results[0].operator = '<'; }, /result 0 malformed/],
    ['unknown outcome', (r, d, g, H) => { H.results[2].result = 'MAYBE'; }, /invalid outcome/],
    ['book NOT_APPLICABLE', (r, d, g, H) => { H.results[0].result = 'NOT_APPLICABLE'; }, /invalid outcome/],
    ['book observed without a percentage', (r, d, g, H) => { delete H.results[0].observed.percent_of_equity; }, /observed percentage malformed/],
    ['DTE observed not an integer', (r, d, g, H) => { H.results[1].observed = 1.5; }, /observed value malformed/],
    ['failed list inconsistent', (r, d, g, H) => { H.failed = ['HR-MIN-DTE']; }, /failed inconsistent/],
    ['passed contradicts results', (r, d, g, H) => { H.passed = true; H.failed = ['HR-BOOK-RISK', 'HR-MIN-DTE', 'HR-MIN-CREDIT']; }, /passed inconsistent/],
    ['hard failure shown as PASS', (r, d, g) => { g.decision = 'PASS'; }, /not reflected in the gate decision/],
    ['hard failure with an advisory status', (r, d, g) => { g.status = 'NO TRADE — CONDITIONS CONFLICT'; }, /not reflected in the gate decision/],
  ];
  for (const [name, fn, re] of T) refused(v3(fn), re);
});

test('K. missing or malformed canonical book-risk safety fields fail closed', () => {
  const T = [
    ['bookRisk missing', (r, d, g) => { delete g.bookRisk; }, /canonical book risk missing/],
    ['inputs.book missing', (r, d, g, H) => { delete H.inputs.book; }, /canonical book risk missing/],
    ['unknown method', (r, d, g) => { g.bookRisk.method_version = 'x'; }, /canonical book risk malformed/],
    ['unknown status', (r, d, g) => { g.bookRisk.status = 'OK'; }, /canonical book risk malformed/],
    ['unknown context', (r, d, g) => { g.bookRisk.account_context = 'DEMO'; }, /canonical book risk malformed/],
    ['context mismatch', (r, d, g) => { g.accountContext = 'PAPER'; }, /account context inconsistent/],
    ['VALID without a percentage', (r, d, g) => { g.bookRisk.risk_pct = null; }, /inconsistent with its status/],
    ['UNKNOWN with a percentage', (r, d, g) => { g.bookRisk.status = 'UNKNOWN'; }, /inconsistent with its status/],
    ['gate book differs from the evaluated book', (r, d, g) => { g.bookRisk.risk_pct += 1; }, /differs from the book the hard rule evaluated/],
  ];
  for (const [name, fn, re] of T) refused(v3(fn), re);
});

test('integrity: a v3 record whose hash does not verify (or is missing / of another version) fails closed', () => {
  refused(v3((r, d) => { d.market.spy += 1; }, true), /integrity hash does not verify/);
  refused(v3(r => { r.hash = 'ABC'; }, true), /missing or malformed integrity hash/);
  refused(v3(r => { r.hash_version = 'v9'; }, true), /unsupported integrity hash version/);
});

test('other legitimate v3 outcomes sanitize correctly (all-PASS, INVALID book, account-only NOT_APPLICABLE)', () => {
  const pass = ok(v3((r, d, g, H) => { H.results.forEach(x => { x.result = 'PASS'; }); H.results[0].observed.percent_of_equity = 7.5; H.results[1].observed = 6; H.results[2].observed = 30; H.failed = []; H.passed = true; g.decision = 'PASS'; g.status = 'REVIEW REQUIRED'; }));
  assert.deepEqual(pass.snapshot.trade_gate.hard_rules.results.map(x => x.reason_code), ['WITHIN_LIMIT', 'MEETS_MINIMUM', 'MEETS_MINIMUM', 'WITHIN_LIMIT']);
  const inv = ok(v3((r, d, g, H) => { for (const b of [g.bookRisk, H.inputs.book]) { b.status = 'UNKNOWN'; b.risk_pct = null; b.risk_basis_points = null; } H.results[0].result = 'INVALID_INPUT'; }));
  assert.deepEqual([inv.snapshot.trade_gate.book_risk, inv.snapshot.trade_gate.hard_rules.results[0].observed, inv.snapshot.trade_gate.hard_rules.results[0].reason_code], [{ status: 'UNKNOWN', risk_pct: null, risk_basis_points: null }, null, 'INVALID_INPUT']);
  const acct = ok(v3((r, d, g, H) => { for (const i of [1, 2, 3]) { H.results[i].result = 'NOT_APPLICABLE'; H.results[i].observed = null; } H.failed = ['HR-BOOK-RISK']; }));
  assert.deepEqual(acct.snapshot.trade_gate.hard_rules.results.slice(1).map(x => [x.result, x.observed, x.reason_code]), [['NOT_APPLICABLE', null, 'NOT_APPLICABLE'], ['NOT_APPLICABLE', null, 'NOT_APPLICABLE'], ['NOT_APPLICABLE', null, 'NOT_APPLICABLE']]);
});

test('L/M. output and canonical snapshot hash are deterministic (repeat runs, shuffled key order)', () => {
  const a = ok(fresh()), b = ok(fresh());
  assert.equal(a.canonical, b.canonical); assert.equal(a.sha256, b.sha256); assert.deepEqual(a.snapshot, b.snapshot);
  assert.equal(a.sha256, createHash('sha256').update(a.canonical).digest('hex'));
  const shuffle = v => Array.isArray(v) ? v.map(shuffle) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map(k => [k, shuffle(v[k])])) : v;
  assert.equal(ok(shuffle(fresh())).sha256, a.sha256);
  assert.equal(a.sha256, 'e50267655ce91483e67e43205c7c0076bfce146255fb3d9567315af3d20df0f3', 'pinned canonical hash of the redacted fixture snapshot');
});

test('N/O. the v3 path has no network, filesystem, clock, broker, order, Gate-write or account-write capability', () => {
  const src = readFileSync(join(PKG, 'src', 'v3.js'), 'utf8');
  assert.deepEqual([...src.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]).sort(), ['./coerce.js', './constants.js', './detect.js']);
  assert.ok(!/\b(fetch|XMLHttpRequest|WebSocket|require|process|Date\.now|setTimeout|eval|Function)\b|node:(http|https|net|fs|child_process)/.test(src));
  assert.ok(!/place_|cancel_|exercise|order|\.set\(|\.update\(|\.delete\(|writeFile/i.test(src.replace(/\/\/.*$/gm, '')));
  const out = execFileSync(process.execPath, [join(PKG, 'scripts', 'inspect.mjs')]).toString();
  assert.match(out, /ISOLATION INSPECTION: PASS/);
});

test('P/Q. approved M3B baseline and the published production index.html are unchanged', () => {
  const diff = execFileSync('git', ['-C', REPO, 'diff', '--stat', '9a9d66c8bbd2f7dc7a1dfb34a16ab652b3f32ab3', '--', 'muse-adapter']).toString();
  assert.equal(diff, ''); assert.equal(execFileSync('git', ['-C', REPO, 'status', '--porcelain', '--', 'muse-adapter', 'index.html']).toString(), '');
  assert.equal(createHash('sha256').update(readFileSync(join(REPO, 'index.html'))).digest('hex'), 'dfd6ad2b91da3c47a9bec35816b35a80e6eb1b5a5a0a988efd112e4c0680da82');
});
