// v30 correction pass: ONE canonical book-risk object everywhere; PAPER book for paper trading; LIVE/PAPER tagging;
// demo exercises the same evaluator; neutral export header.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { loadApp } from '../lib/app.mjs';
import { readCurrent, regions } from '../lib/source.mjs';
import { NOW } from '../lib/fixtures.mjs';
const E = loadEngine();
const J = x => JSON.parse(JSON.stringify(x));
const R = regions(readCurrent()), src = n => R.get(`s1:${n}#0`).text;
const sp = (kind, short, long, credit, o = {}) => ({ sym: 'SPY', kind, exp: '2026-10-09', short, long, qty: 2, credit, ...o });
const CONDOR = [sp('put', 750, 749, 20), sp('call', 770, 771, 25)];               // canonical max loss (10000-4500)*2 = 11,000 cents
const liveBook = (spreads = CONDOR, loose = []) => E.canonicalBookRisk({ spreads, loose, equity: 1000, asOf: NOW - 5000, accountCycle: 'C9', positionsCycle: 'C9', context: 'LIVE' });
const M = { price: 761.64, vix: 17, vixChgPct: 0, res: [{ p: 763.25 }], em: 6 };
const ctxFor = (book, o = {}) => ({ m: M, rg: { base: 'RANGE' }, ag: { watcher: {}, skeptic: { attack: 10, target: 'BEARISH' } }, cn: { thesis: 'BEARISH', strength: 60 },
  acct: { value: 1000, bp: 900 }, events: [], now: NOW, acctState: { context: book.account_context, book }, ...o });
const em = { method_version: 'canonical-em-1', expiration: '2026-10-06', basis: 'ATM_STRADDLE_MID', value: 12 };
const prV = (o = {}) => ({ structure: 'VERTICAL', kind: 'call', exp: '2026-10-06', short: 780, long: 781, qty: 1, naturalCredit: 0.25, credit: 25, hoursLeft: 120, em, ...o });

test('CANONICAL: canonicalBookRisk fields, statuses and exact basis points', () => {
  const b = J(liveBook());
  assert.deepEqual([b.status, b.max_loss_cents, b.equity_cents, b.risk_basis_points, b.risk_pct, b.as_of, b.cycle_id, b.structures_recognized, b.loose_long_count, b.unpaired_short_count, b.account_context],
    ['VALID', 11000, 100000, 1100, 11, NOW - 5000, 'C9', 1, 0, 0, 'LIVE']);
  assert.equal(J(E.canonicalBookRisk({ spreads: [], loose: [], equity: 1000, asOf: NOW, accountCycle: 'a', positionsCycle: 'b', context: 'LIVE' })).status, 'INVALID');
  assert.equal(J(E.canonicalBookRisk({ spreads: [], loose: [], equity: 0, asOf: NOW, accountCycle: 'a', positionsCycle: 'a', context: 'LIVE' })).status, 'INVALID');
  const u = J(liveBook(CONDOR, [{ sym: 'SPY', side: 'short', kind: 'call', strike: 790, exp: '2026-10-09', qty: 1 }]));
  assert.deepEqual([u.status, u.max_loss_cents, u.risk_basis_points, u.risk_pct, u.unpaired_short_count], ['UNKNOWN', null, null, null, 1]);
  // basis points round UP, so the displayed bp never understates and bp <= 1000 <=> the exact cents rule passes
  assert.equal(J(E.canonicalBookRisk({ spreads: [sp('put', 750, 749, 99.99, { qty: 1 })], loose: [], equity: 1000, asOf: NOW, accountCycle: 'a', positionsCycle: 'a', context: 'LIVE' })).risk_basis_points, 1);
});

test('CANONICAL: hard rule, LUNA, advisory Risk utilization, Gate result and Decision Record all carry the SAME book risk (condor netted everywhere)', () => {
  const book = liveBook();
  const W = E.watcher([], { value: 1000 }, M, { book });                                // LUNA
  assert.deepEqual([W.totalMaxLoss, W.util, W.riskStatus], [110, 0.11, 'VALID']); assert.deepEqual(J(W.book), J(book));
  const acctGate = E.gate(null, ctxFor(book));                                             // account-level gate (advisory + hard)
  assert.match(acctGate.checks.ACCOUNT.find(c => c.t === 'Risk utilization').d, /^11\.00% of equity already at risk \(LIVE book\)/);
  assert.equal(acctGate.hard.results[0].observed.existing_max_loss_cents, 11000);
  assert.deepEqual(J(acctGate.book), J(book));
  const g = E.gate(prV(), ctxFor(book));                                                  // proposal gate
  assert.match(g.checks.ACCOUNT.find(c => c.t === 'Risk utilization').d, /^18\.50% of equity at risk after this trade \(LIVE book\)/);   // (11,000 + 7,500) / 100,000
  assert.equal(g.hard.results[0].observed.total_max_loss_cents, 18500);
  const S = { ag: { watcher: W }, revenge: null };
  const { X } = loadApp(['drGate', 'drLuna'], { S });
  const rec = J(X.drGate(g)), L = J(X.drLuna({ maxLoss: 75, qty: 1 }, g));
  assert.deepEqual(rec.bookRisk, J(book)); assert.deepEqual(rec.hardRules.inputs.book, J(book)); assert.deepEqual(L.bookRisk, J(book));
  assert.deepEqual([L.openMaxLoss, L.accountRiskPct, L.positionRisk.accountRiskAfterPct, L.accountContext], [110, 11, 18.5, 'LIVE']);
});

test('CANONICAL: UNKNOWN book risk shows UNKNOWN everywhere and hard-fails', () => {
  const book = liveBook(CONDOR, [{ sym: 'SPY', side: 'short', kind: 'call', strike: 790, exp: '2026-10-09', qty: 1 }]);
  const W = E.watcher([], { value: 1000 }, M, { book });
  assert.deepEqual([W.util, W.totalMaxLoss, W.riskStatus, W.acctLevel], [null, null, 'UNKNOWN', 'UNKNOWN']);
  assert.ok(W.evidence.some(e => /Book risk UNKNOWN: could not be safely calculated/.test(e.t || e.text || JSON.stringify(e))));
  const g = E.gate(prV(), ctxFor(book));
  assert.equal(g.decision, 'REJECT'); assert.equal(g.status, 'NO TRADE — HARD RULE FAILED');
  assert.equal(g.hard.results[0].result, 'INVALID_INPUT'); assert.match(g.hard.results[0].reason, /book risk UNKNOWN: unpaired short/);
  assert.match(g.checks.ACCOUNT.find(c => c.t === 'Risk utilization').d, /^UNKNOWN: book risk could not be safely calculated/);
  const { X } = loadApp(['drLuna'], { S: { ag: { watcher: W }, revenge: null } });
  const L = J(X.drLuna({ maxLoss: 75, qty: 1 }, g));
  assert.deepEqual([L.bookRiskStatus, L.accountRiskPct, L.openMaxLoss, L.positionRisk.accountRiskAfterPct, L.veto], ['UNKNOWN', null, null, null, 'YES']);
  assert.match(src('accountRiskBlock'), /BOOK RISK \$\{w\.riskStatus\}: could not be safely calculated/);
  assert.match(src('gateView'), /BOOK RISK \$\{res\.book\.status\}: could not be safely calculated/);
});

test('CANONICAL: no second (legacy) book-risk calculation remains in LUNA, advisory checks or the record', () => {
  assert.ok(!/\btml\b/.test(src('watcher')));
  for (const n of ['advisoryChecks', 'drLuna']) assert.ok(!/W\.(util|totalMaxLoss|callML|putML)\b/.test(src(n)), n);
  assert.match(src('watcher'), /ctx\.book/);
});

// ---------- PAPER ----------
const today = () => E.etDateOf(Date.now());
const addD = (d, k) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
function paperApp({ trades = {}, spreads = [], loose = [] } = {}) {
  const S = { demo: false, m: M, rg: { base: 'RANGE' }, ag: { watcher: {}, skeptic: { attack: 10, target: 'BEARISH' } }, cn: { thesis: 'BEARISH', strength: 60 }, revenge: null, style: null,
    acct: { value: 1000, bp: 900, fetchedAt: Date.now(), cycle: 'C1' }, posCycle: 'C1', spreads, loose, paper: { trades } };
  const { X } = loadApp(['PAPER_START_EQUITY', 'demoStamp', 'hardAcctState', 'paperAcctState', 'drGateCtx', 'drGateTrade', 'drGate'], { S, allEvents: () => [], hoursToExpiry: () => 120 });
  return { X, S };
}
const POL = 'tcc-new-proposal-hard-rules@v1';
const openPaperTrade = (fills, o = {}) => ({ id: 'p1', agent: 'scout', status: 'open', policy: POL, exp: addD(today(), 9), qty: 1, credit: fills[0] - fills[1], width: 10,
  legs: [{ side: 'short', type: 'put', strike: 700, fill: fills[0] }, { side: 'long', type: 'put', strike: 690, fill: fills[1] }], ...o });
const legs = (sh = 0.40, lg = 0.12) => [{ side: 'short', type: 'call', strike: 770, fill: sh, delta: 0.22 }, { side: 'long', type: 'call', strike: 771, fill: lg }];

test('PAPER: explicit paper equity ($10,000 + realized policy P/L) and a paper book built only from open policy paper trades', () => {
  const { X } = paperApp({ trades: { a: openPaperTrade([0.72, 0]), b: { agent: 'x', status: 'closed', policy: POL, pl: 250, legs: [] }, legacy: { agent: 'y', status: 'closed', pl: -900, legs: [] },
    legacyOpen: { agent: 'z', status: 'open', exp: today(), qty: 1, legs: [{ side: 'short', type: 'call', strike: 760, fill: 0.1 }] } }, spreads: CONDOR });
  const P = J(X.paperAcctState());
  assert.deepEqual([P.context, P.startingEquity, P.realizedPL, P.book.equity_cents, P.book.max_loss_cents, P.book.status, P.book.account_context], ['PAPER', 10000, 250, 1025000, 92800, 'VALID', 'PAPER']);
});

test('PAPER: the LIVE book over 10% does not block a PAPER candidate (and the same candidate fails in LIVE context)', () => {
  const { X } = paperApp({ spreads: [{ sym: 'SPY', kind: 'put', exp: addD(today(), 9), short: 750, long: 740, qty: 2, credit: 0 }] });   // LIVE: $2,000 on $1,000
  const exp = addD(today(), 7);
  assert.equal(X.drGateTrade(legs(), exp, 1, em, 'PAPER').hard.passed, true);
  const live = X.drGateTrade(legs(), exp, 1, em, 'LIVE');
  assert.equal(live.hard.passed, false); assert.ok(live.hard.failed.includes('HR-BOOK-RISK'));
});

test('PAPER: paper whole-book exactly 10.00% passes; above 10% fails', () => {
  const exp = addD(today(), 7);   // proposal max loss (100 - 28) x 100 = 7,200 cents; equity 1,000,000 cents
  const ok = paperApp({ trades: { a: openPaperTrade([0.72, 0]) } });   // existing 92,800 -> 100,000 total = 10.00%
  const r = ok.X.drGateTrade(legs(), exp, 1, em, 'PAPER');
  assert.equal(r.hard.results[0].result, 'PASS'); assert.equal(r.hard.results[0].observed.total_max_loss_cents, 100000);
  const bad = paperApp({ trades: { a: openPaperTrade([0.71, 0]) } }); // 92,900 -> 10.001%
  assert.equal(bad.X.drGateTrade(legs(), exp, 1, em, 'PAPER').hard.results[0].result, 'FAIL');
});

test('PAPER: DTE 4, natural credit $0.24 and qty 4 each fail in PAPER context', () => {
  const { X } = paperApp();
  const f = (r, id) => r.hard.results.find(x => x.rule_id === id).result;
  assert.equal(f(X.drGateTrade(legs(), addD(today(), 4), 1, em, 'PAPER'), 'HR-MIN-DTE'), 'FAIL');
  assert.equal(f(X.drGateTrade(legs(0.36, 0.12), addD(today(), 7), 1, em, 'PAPER'), 'HR-MIN-CREDIT'), 'FAIL');
  assert.equal(f(X.drGateTrade(legs(), addD(today(), 7), 4, em, 'PAPER'), 'HR-MAX-QTY'), 'FAIL');
});

test('TAGGING: paper records are PAPER, live/manual/scheduled records are LIVE', () => {
  const { X } = paperApp(); const exp = addD(today(), 7);
  assert.equal(J(X.drGate(X.drGateTrade(legs(), exp, 1, em, 'PAPER'))).accountContext, 'PAPER');
  assert.equal(J(X.drGate(X.drGateTrade(legs(), exp, 1, em, 'LIVE'))).accountContext, 'LIVE');
  assert.match(src('drRecordPaper'), /meta:\{account_context:"PAPER"/); assert.match(src('drRecordPaper'), /drGateTrade\(legs, tr\.exp, tr\.qty, em\|\|null, "PAPER"\)/);
  assert.match(src('openPaper'), /drGateTrade\(legs, ch\.exp, qty, em, "PAPER"\)/);
  assert.match(src('drRecordGate'), /meta:\{account_context:"LIVE"/);
  assert.equal((src('drCaptureScheduled').match(/meta:\{account_context:"LIVE"/g) || []).length, 2);
});

test('LEARNING: PAPER and LIVE book state never mix', () => {
  const a = paperApp({ trades: { a: openPaperTrade([0.72, 0]) } }), b = paperApp({ trades: { a: openPaperTrade([0.72, 0]) }, spreads: CONDOR, loose: [{ sym: 'SPY', side: 'short', kind: 'call', strike: 9, exp: '2026-10-09', qty: 1 }] });
  const strip = x => { const o = J(x); delete o.book.as_of; delete o.book.cycle_id; return o; };
  assert.deepEqual(strip(a.X.paperAcctState()), strip(b.X.paperAcctState()), 'live positions do not affect the paper book');
  const c = paperApp({ spreads: CONDOR }), d = paperApp({ spreads: CONDOR, trades: { a: openPaperTrade([0.72, 0]) } });
  assert.deepEqual(J(c.X.hardAcctState().book).max_loss_cents, J(d.X.hardAcctState().book).max_loss_cents, 'paper trades do not affect the live book');
  assert.match(src('paperEvidence'), /t\.policy===En\.HARD_RULES_POLICY/); assert.match(src('adaptRules'), /t\.policy===En\.HARD_RULES_POLICY/);
  assert.match(src('drResolve'), /accountContext:D\.tradeGate\.accountContext\|\|null/);
});

// ---------- DEMO ----------
function demoApp() {
  let seed = 7; const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  const S = { demo: true, bars: {}, events: [], quotes: {}, orders: [], pnl: [], intra: {}, macro: {}, fund: {}, vixBars: [], paper: { trades: {} } };
  const { X } = loadApp(['CROSS', 'demoData', 'demoStamp', 'hardAcctState'], { S, rnd, todayET: () => today(), nextFriday: () => addD(today(), 8), hoursToExpiry: () => 150 });
  X.demoData(); return { X, S };
}

test('DEMO: account/positions stay valid after more than 180 s of wall-clock runtime (re-stamped, same cycle)', () => {
  const { X, S } = demoApp();
  S.acct = Object.assign({}, S.acct, { fetchedAt: Date.now() - 600_000, cycle: 'OLD' }); S.posCycle = 'OLDER';   // 10 minutes later, mismatched
  const AS = J(X.hardAcctState());
  assert.equal(AS.book.status, 'VALID'); assert.ok(Date.now() - AS.book.as_of < 1000); assert.match(AS.book.cycle_id, /^DEMO-/);
  const h = E.evaluateHardRules(E.hardInputFrom(null, { now: Date.now(), acctState: AS }));
  assert.equal(h.results[0].result, 'PASS');
  assert.equal(AS.book.equity_cents, 500000, 'deterministic demo equity');
});

test('DEMO: the synthetic chain supplies bid/ask, so natural credit is computable and evaluated by the same rule; malformed inputs still fail', () => {
  const { X, S } = demoApp();
  const rows = S.chain.rows, P = S.chain.atmK ?? rows[Math.floor(rows.length / 2)].k;
  const sk = rows.find(r => r.k >= P + 5), lk = rows.find(r => r.k === sk.k + 1);
  assert.ok(Number.isFinite(sk.call.bid) && Number.isFinite(lk.call.ask));
  const nat = sk.call.bid - lk.call.ask; assert.ok(Number.isFinite(nat));
  const ctx = { now: Date.now(), acctState: X.hardAcctState() };
  const pr = { structure: 'VERTICAL', kind: 'call', exp: S.chain.exp, short: sk.k, long: lk.k, qty: 1, naturalCredit: nat };
  const h = J(E.evaluateHardRules(E.hardInputFrom(pr, ctx)));
  assert.notEqual(h.results.find(r => r.rule_id === 'HR-MIN-CREDIT').result, 'INVALID_INPUT');
  assert.equal(h.results[0].result === 'INVALID_INPUT', false, 'demo book is valid');
  const bad = J(E.evaluateHardRules(E.hardInputFrom({ ...pr, qty: 'abc', exp: today() }, { now: Date.now(), acctState: X.hardAcctState() })));
  assert.deepEqual([bad.results.find(r => r.rule_id === 'HR-MAX-QTY').result, bad.results.find(r => r.rule_id === 'HR-MIN-DTE').result, bad.passed], ['INVALID_INPUT', 'FAIL', false]);
  assert.ok(!/S\.demo/.test(src('evaluateHardRules') + src('gate') + src('finalizeGate') + src('canonicalBookRisk')), 'no demo branch in the evaluator, gate or risk engine');
});

// ---------- EXPORT ----------
test('EXPORT: a mixed v2 + v3 export uses a neutral container header and keeps each record\'s own schema', () => {
  let text = null; const grab = x => { if (typeof x === 'string' && /^\s*\{/.test(x) && x.includes('"export_schema"')) text = x; else if (x && typeof x === 'object') Object.values(x).forEach(grab); };
  const node = o => new Proxy(o, { get: (t, p) => (p in t ? t[p] : () => {}), set: (t, p, v) => { grab(v); t[p] = v; return true; } });   // inert DOM node
  const h = (tag, attrs, ...kids) => { grab(attrs); kids.forEach(grab); return node({ tag }); };
  const { X } = loadApp(['drExport'], { h, openSheet: (...a) => a.forEach(grab), drVerify: () => true, document: { createElement: () => ({}) }, navigator: {} });
  const recs = [{ id: 'a', schema: 2, mode: 'LIVE', decision: {}, outcome: {} }, { id: 'b', schema: 3, mode: 'PAPER', decision: {}, outcome: {} }];
  X.drExport(recs);
  assert.ok(text, 'export JSON captured');
  const j = JSON.parse(text);
  assert.deepEqual([j.export_schema, j.export_version, j.count, j.record_schema_versions], ['TCC_DECISION_RECORD_EXPORT', 1, 2, [2, 3]]);
  assert.ok(!('schema' in j), 'no global record-schema label');
  assert.deepEqual(j.records.map(r => r.schema), [2, 3]);
});
