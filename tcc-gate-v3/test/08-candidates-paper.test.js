// Candidate generation filters for eligibility, but the gate enforces the hard rules independently. Production-policy
// paper trades open only on a full hard-rule pass; existing positions / paper trades are never modified.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { loadApp } from '../lib/app.mjs';
import { readCurrent, regions } from '../lib/source.mjs';
const E = loadEngine();
const J = x => JSON.parse(JSON.stringify(x));
const today = () => E.etDateOf(Date.now());
const addD = (d, k) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
const callRows = (sh = 0.40, lg = 0.12) => [{ k: 770, call: { id: 'a', bid: sh, ask: sh + 0.02, delta: 0.22, iv: 0.18 } }, { k: 771, call: { id: 'b', bid: lg - 0.02, ask: lg, delta: 0.15, iv: 0.18 } }];

function app({ chainExp, rows = callRows(), spreads = [], loose = [], trades = {}, equity = 10000 } = {}) {
  const recorded = [];
  const S = { demo: false, db: true, mcp: true, cn: { thesis: 'BEARISH', strength: 60 }, m: { price: 761.64, vix: 17, vixChgPct: 0, res: [{ p: 763.25 }], em: 6 },
    rg: { base: 'RANGE', name: 'RANGE' }, ag: { watcher: { totalMaxLoss: 0 }, skeptic: { attack: 10, target: 'BEARISH' } }, revenge: null, style: null,
    acct: { value: equity, bp: 9000, fetchedAt: Date.now(), cycle: 'C1' }, posCycle: 'C1', spreads, loose, paper: { trades } };
  const g = { S, todayET: today, sessionInfo: () => ({ open: true, min: 600 }), PAPER_AG: ['council', 'scout', 'options'], PAPER_DAY_CAP: 8, PAPER_COOLDOWN_MIN: 15,
    paperBias: () => 'BEARISH', effRules: () => ({ delta: 0.22, tp: 0.5, sl: 2 }), loadEligibleChain: async () => ({ exp: chainExp ?? addD(today(), 7), t: Date.now(), rows }),
    drRecordPaper: (tr, em, gr) => recorded.push({ tr: J(tr), em: J(em), gate: J(gr) }), savePaper: () => {}, Bus: { emit: () => {} }, F: { p: x => String(x) },
    shortDate: x => x, hoursToExpiry: () => 120, allEvents: () => [], diag: () => {} };
  const { X } = loadApp(['pickVertical', 'addDays', 'dow', 'eligibleExps', 'PAPER_START_EQUITY', 'demoStamp', 'hardAcctState', 'paperAcctState', 'drGateCtx', 'drGateTrade', 'openPaper'], g);
  return { X, S, recorded };
}

test('pickVertical: explicit natural-credit floor; legacy default (0.05) only when no floor is passed', () => {
  const { X } = app();
  assert.equal(X.pickVertical(callRows(0.36, 0.12), 'call', 0.22, 761.64, 0.25), null, 'natural credit 0.24 < 0.25: no candidate');
  assert.equal(X.pickVertical(callRows(0.36, 0.12), 'call', 0.22, 761.64).credit, 0.24, 'without a floor the old 0.05 minimum applies');
  assert.equal(X.pickVertical(callRows(0.37, 0.12), 'call', 0.22, 761.64, 0.25).credit, 0.25);
});

test('eligibleExps: weekdays only, every one at or beyond the minimum calendar DTE', () => {
  const { X } = app(); const t = today();
  const ex = J(X.eligibleExps());
  assert.equal(ex.length, 3);
  for (const d of ex) { assert.ok(E.calendarDte(d, t) >= 5, d); assert.ok(![0, 6].includes(new Date(d + 'T12:00:00Z').getUTCDay()), d); }
});

test('the candidate path cannot produce a gate PASS for an ineligible proposal (0DTE, low credit, qty 4, existing book > 10%)', () => {
  const { X, S } = app();
  const legs = (sh, lg) => [{ side: 'short', type: 'call', strike: 770, fill: sh, delta: 0.22 }, { side: 'long', type: 'call', strike: 771, fill: lg }];
  const em = { value: 12, basis: 'ATM_STRADDLE_MID', expiration: addD(today(), 7) };
  assert.equal(X.drGateTrade(legs(0.40, 0.12), addD(today(), 7), 1, em).hard.passed, true, 'control: eligible candidate');
  for (const [why, r] of [['0DTE', X.drGateTrade(legs(0.40, 0.12), today(), 1, em)], ['credit 0.05', X.drGateTrade(legs(0.17, 0.12), addD(today(), 7), 1, em)],
    ['qty 4', X.drGateTrade(legs(0.40, 0.12), addD(today(), 7), 4, em)], ['qty missing', X.drGateTrade(legs(0.40, 0.12), addD(today(), 7), undefined, em)]]) {
    assert.equal(r.decision, 'REJECT', why); assert.equal(r.hard.passed, false, why);
  }
  S.spreads = [{ sym: 'SPY', kind: 'put', exp: addD(today(), 9), short: 750, long: 740, qty: 2, credit: 0 }];   // $2,000 = 20% of $10,000
  assert.equal(X.drGateTrade(legs(0.40, 0.12), addD(today(), 7), 1, em).hard.failed.includes('HR-BOOK-RISK'), true);
});

test('PAPER: an eligible chain opens production-policy paper trades with explicit qty 1 and the policy tag', async () => {
  const { X, S, recorded } = app();
  await X.openPaper();
  const opened = Object.values(S.paper.trades);
  assert.equal(opened.length, 3);
  for (const t of opened) { assert.equal(t.qty, 1); assert.equal(t.policy, 'tcc-new-proposal-hard-rules@v1'); assert.ok(E.calendarDte(t.exp, today()) >= 5); assert.ok(t.credit >= 0.25); }
  assert.ok(recorded.every(r => r.gate.hard.passed === true && r.gate.hard.inputs.qty === 1));
});

test('PAPER: no production-policy paper trade opens when a proposal-level hard rule fails', async () => {
  // (the LIVE account's book is irrelevant here: paper trades are evaluated against the PAPER book — see 09-correction-v30)
  for (const [why, o] of [['0DTE chain', { chainExp: today() }], ['credit below $0.25', { rows: callRows(0.36, 0.12) }]]) {
    const { X, S, recorded } = app(o);
    await X.openPaper();
    assert.equal(Object.keys(S.paper.trades).length, 0, why); assert.equal(recorded.length, 0, why);
  }
});

test('PAPER: a LIVE book above 10% or a LIVE unpaired short does NOT block policy-learning paper trades', async () => {
  for (const o of [{ spreads: [{ sym: 'SPY', kind: 'put', exp: addD(today(), 9), short: 750, long: 740, qty: 2, credit: 0 }] }, { loose: [{ sym: 'SPY', side: 'short', kind: 'call', strike: 790, exp: addD(today(), 9), qty: 1 }] }]) {
    const { X, S, recorded } = app(o);
    assert.notEqual(J(X.hardAcctState().book).status === 'VALID' ? J(X.hardAcctState().book).risk_basis_points <= 1000 : false, true, 'the LIVE book itself would fail');
    await X.openPaper();
    assert.equal(Object.keys(S.paper.trades).length, 3); assert.ok(recorded.every(r => r.gate.hard.inputs.account_context === 'PAPER'));
  }
});

test('PAPER: an agent with an open paper trade (from any day) is not given another; existing trades are not modified', async () => {
  const existing = { 'old_council_1': { id: 'old_council_1', agent: 'council', date: '2026-09-25', status: 'open', exp: '2026-10-02', qty: 1, credit: 0.15, legs: [], pl: 0 },
    'old_scout_1': { id: 'old_scout_1', agent: 'scout', date: '2026-09-29', status: 'closed', exp: '2026-09-29', qty: 1, credit: 0.08, legs: [], pl: -20 } };
  const before = JSON.stringify(existing);
  const { X, S } = app({ trades: existing });
  await X.openPaper();
  assert.equal(JSON.stringify({ old_council_1: S.paper.trades.old_council_1, old_scout_1: S.paper.trades.old_scout_1 }), before, 'historical paper trades untouched');
  const fresh = Object.values(S.paper.trades).filter(t => !t.id.startsWith('old_'));
  assert.deepEqual(fresh.map(t => t.agent).sort(), ['options', 'scout']);
});

test('MANUAL GATE: quantity is parsed strictly and never defaulted to 1', () => {
  const t = regions(readCurrent()).get('s1:runGate#0').text;
  const m = t.match(/qty=(\(v=>\/\^\[0-9\]\+\$\/\.test\(v\)\?Number\(v\):\(v===""\?undefined:v\)\))/);
  assert.ok(m, 'strict parser present'); assert.ok(!/parseInt\(\$\("gQty"\)/.test(t) && !/\|\|1\)/.test(t), 'old silent default removed');
  const parse = eval(m[1]);
  assert.deepEqual(['3', '4', '', '0', '1.5', 'abc', '-1'].map(parse), [3, 4, undefined, 0, '1.5', 'abc', '-1']);
  const v = E.evaluateHardRules(E.hardInputFrom({ structure: 'VERTICAL', kind: 'call', exp: '2026-10-06', short: 770, long: 771, qty: parse('') }, { now: Date.parse('2026-10-01T14:00:00Z'), acctState: {} }));
  assert.equal(v.results.find(r => r.rule_id === 'HR-MAX-QTY').result, 'INVALID_INPUT');
});

test('NO RETROACTIVE ACTION: no changed or new code path can place, cancel, close, roll or resize an order or position', () => {
  const R = regions(readCurrent());
  const changed = ['gate', 'advisoryChecks', 'gateCondor', 'evaluateHardRules', 'hardInputFrom', 'bookRisk', 'finalizeGate', 'canonicalEM', 'loadCore', 'buildSpreads', 'runGate', 'gateView',
    'pickVertical', 'openPaper', 'drGate', 'drGateTrade', 'drRecordPaper', 'drCaptureScheduled', 'drLuna', 'drTrade', 'hardAcctState', 'loadChainFor', 'eligibleExps', 'loadEligibleChain'];
  for (const n of changed) assert.ok(!/place_|cancel_|exercise_|replace_order|close_position|"orders?"\s*:/.test(R.get(`s1:${n}#0`).text), n);
  // the gate evaluates frozen copies; it never writes to S.spreads / S.loose
  for (const n of ['gate', 'gateCondor', 'evaluateHardRules', 'hardInputFrom', 'bookRisk', 'hardAcctState', 'drGateTrade']) assert.ok(!/S\.(spreads|loose|acct)\s*=[^=]/.test(R.get(`s1:${n}#0`).text), n);
});
