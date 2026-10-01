// Decision precedence: HARD FAIL -> REJECT / NO TRADE — HARD RULE FAILED; else blocking advisory -> REJECT / CONFLICT;
// else warning -> PASS / REVIEW REQUIRED; else PASS. Nothing (warnings, LUNA, SOL, council, scores, models) can override a hard failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { loadApp } from '../lib/app.mjs';
import { readCurrent, regions } from '../lib/source.mjs';
import { NOW, state, vertical, book } from '../lib/fixtures.mjs';
const E = loadEngine();
const J = x => JSON.parse(JSON.stringify(x));
const em = { method_version: 'canonical-em-1', expiration: '2026-10-06', basis: 'ATM_STRADDLE_MID', value: 12.00 };
const adv = (o = {}) => ({ m: { price: 761.64, vix: 17.02, vixChgPct: 4.16, res: [{ p: 763.25 }], sup: [{ p: 759.48 }], em: 6.06 }, rg: { base: 'RANGE' },
  ag: { watcher: { totalMaxLoss: 0, callML: 0, putML: 0 }, skeptic: { attack: 20, target: 'BEARISH' } }, cn: { thesis: 'BEARISH', strength: 61 },
  acct: { value: 1000, bp: 900 }, style: null, events: [], revenge: null, now: NOW, acctState: state({ book: book(0) }), ...o });
const prOk = (o = {}) => vertical({ credit: 25, shortDelta: 0.2, shortIV: 0.18, hoursLeft: 120, em, ...o });
const fullHard = passed => ({ passed, failed: passed ? [] : ['HR-MIN-DTE'], results: [1, 2, 3, 4].map(i => ({ rule_id: `R${i}`, result: passed ? 'PASS' : i === 2 ? 'FAIL' : 'PASS' })) });
const chk = st => ({ MARKET: st.map((s, i) => ({ st: s, t: `c${i}`, d: '' })), POSITION: [], ACCOUNT: [], CONSENSUS: [] });

test('finalizeGate precedence matrix', () => {
  const cases = [
    [fullHard(false), chk(['ok']), 'REJECT', 'NO TRADE — HARD RULE FAILED'],
    [fullHard(false), chk(['warn', 'warn']), 'REJECT', 'NO TRADE — HARD RULE FAILED'],
    [fullHard(false), chk(['bad']), 'REJECT', 'NO TRADE — HARD RULE FAILED'],
    [fullHard(true), chk(['bad', 'warn']), 'REJECT', 'NO TRADE — CONDITIONS CONFLICT'],
    [fullHard(true), chk(['warn', 'ok']), 'PASS', 'REVIEW REQUIRED'],
    [fullHard(true), chk(['ok']), 'PASS', 'CLEAR — ALL CHECKS PASS'],
    [null, chk(['ok']), 'REJECT', 'NO TRADE — HARD RULE FAILED'],
    [{ passed: true, results: [] }, chk(['ok']), 'REJECT', 'NO TRADE — HARD RULE FAILED'],          // incomplete hard result
    [{ passed: 'yes', results: fullHard(true).results }, chk(['ok']), 'REJECT', 'NO TRADE — HARD RULE FAILED'],
  ];
  for (const [i, [h, c, d, s]] of cases.entries()) { const r = E.finalizeGate(h, c); assert.equal(r.decision, d, `case ${i}`); assert.equal(r.status, s, `case ${i}`); }
  const r = E.finalizeGate(fullHard(true), chk(['warn']));
  assert.equal(r.reviewRequired, true); assert.ok(Object.isFrozen(r) && Object.isFrozen(r.checks));
});

test('end to end: a hard failure plus warnings is REJECT / NO TRADE — HARD RULE FAILED; the same trade with valid inputs reaches the advisory tiers', () => {
  const bad = E.gate(prOk({ exp: '2026-10-01' }), adv());
  assert.equal(bad.decision, 'REJECT'); assert.equal(bad.status, 'NO TRADE — HARD RULE FAILED');
  assert.ok([].concat(...Object.values(bad.checks)).some(c => c.st === 'warn'), 'warnings were present and did not soften the result');
  const good = E.gate(prOk(), adv());
  assert.equal(good.hard.passed, true); assert.equal(good.decision, 'PASS'); assert.equal(good.status, 'REVIEW REQUIRED');
  const conflict = E.gate(prOk(), adv({ cn: { thesis: 'BULLISH', strength: 90 } }));   // council disagrees: existing blocking check
  assert.equal(conflict.decision, 'REJECT'); assert.equal(conflict.status, 'NO TRADE — CONDITIONS CONFLICT');
});

test('NO OVERRIDE: agent, council, SOL, skeptic, regime and score inputs cannot change a hard result or rescue a hard failure', () => {
  const pr = prOk({ naturalCredit: 0.10 });   // fails HR-MIN-CREDIT
  const variants = [adv(), adv({ cn: { thesis: 'BEARISH', strength: 100 } }), adv({ ag: { watcher: {}, skeptic: { attack: 0, target: 'BEARISH' } } }),
    adv({ rg: { base: 'TRENDING BEAR' } }), adv({ m: { price: 700, vix: 9, res: [{ p: 1000 }], em: 99 } }), adv({ cn: { thesis: 'NEUTRAL', strength: 0 } })];
  const ref = J(E.gate(pr, variants[0]).hard.results);
  for (const v of variants) { const g = E.gate(pr, v); assert.deepEqual(J(g.hard.results), ref); assert.equal(g.decision, 'REJECT'); assert.equal(g.status, 'NO TRADE — HARD RULE FAILED'); }
  const a = J(E.hardInputFrom(pr, adv())), b = J(E.hardInputFrom(pr, adv({ m: null, ag: null, cn: null, rg: null, events: null })));
  assert.deepEqual(a, b, 'the hard-rule input does not contain or depend on any agent / market-opinion field');
});

test('NO OVERRIDE (app level): drGate never records PASS without a fully passed hard result, even if handed a forged PASS', () => {
  const { X } = loadApp(['drGate']);
  const forged = { decision: 'PASS', reviewRequired: false, status: 'CLEAR — ALL CHECKS PASS', level: 'ok', checks: chk(['ok']), hard: { passed: false, failed: ['HR-MIN-DTE'], results: fullHard(false).results } };
  assert.equal(X.drGate(forged).decision, 'REJECT');
  assert.equal(X.drGate({ ...forged, hard: null }).decision, 'REJECT');
  assert.equal(X.drGate({ ...forged, hard: undefined, decision: 'PASS' }).status, 'NO TRADE — HARD RULE FAILED');
  const real = E.gate(prOk(), adv());
  assert.equal(X.drGate(real).decision, 'PASS');
  const rejected = X.drGate(E.gate(prOk({ qty: 4 }), adv()));
  assert.equal(rejected.decision, 'REJECT'); assert.ok(rejected.reasons.some(r => /^HARD FAIL · HR-MAX-QTY/.test(r)));
  assert.match(rejected.reasons[0], /^HARD FAIL · /, 'hard failures are listed before advisory reasons');
  assert.equal(X.drGate({ ...forged, hard: { passed: true, failed: [], results: [] } }).decision, 'REJECT', 'incomplete hard result');
  assert.equal(X.drGate({ ...forged, hard: { passed: true, failed: [], results: fullHard(false).results } }).decision, 'REJECT', 'passed flag contradicts the results');
});

test('NO OVERRIDE (app level): LUNA vetoes on any hard failure and cannot clear one', () => {
  const S = { ag: { watcher: { equity: 1000, level: 'LOW', acctLevel: 'LOW', totalMaxLoss: 0, util: 0, positions: [] } }, revenge: null };
  const { X } = loadApp(['drLuna'], { S });
  const hardFail = E.gate(prOk({ exp: '2026-10-02' }), adv());   // only DTE fails; every advisory check is ok or warn
  assert.ok(![].concat(...Object.values(hardFail.checks)).some(c => c.st === 'bad'));
  const L = X.drLuna({ maxLoss: 75, qty: 1 }, hardFail);
  assert.equal(L.veto, 'YES'); assert.match(L.vetoReasons[0], /^HR-MIN-DTE: /);
  const ok = X.drLuna({ maxLoss: 75, qty: 1 }, E.gate(prOk(), adv()));
  assert.equal(ok.veto, 'NO');
  assert.equal(X.drLuna({ maxLoss: 75, qty: 1 }, { checks: chk(['ok']) }).veto, 'YES', 'a gate result without hard rules is treated as a veto');
});

test('gate errors fail closed (REJECT), and Muse / Meta have no path into the gate', () => {
  const r = E.gate(prOk(), { now: NOW, acctState: state({ book: book(0) }) });   // no market/agent context: advisory checks throw
  assert.equal(r.decision, 'REJECT');
  const R = regions(readCurrent());
  for (const n of ['evaluateHardRules', 'hardInputFrom', 'finalizeGate', 'gate', 'gateCondor', 'advisoryChecks', 'bookRisk', 'canonicalEM', 'drGate', 'drGateTrade', 'drLuna'])
    assert.ok(!/muse|meta\.ai|anthropic|fetch\(/i.test(R.get(`s1:${n}#0`).text), n);
  assert.ok(!/api\.meta\.ai/.test(readCurrent()));
});
