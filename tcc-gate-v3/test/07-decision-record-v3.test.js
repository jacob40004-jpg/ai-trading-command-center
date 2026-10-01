// Decision Record schema v3: every hard-rule decision is reconstructible from the record alone; v2 records are untouched
// and labelled LEGACY; record write paths (create / outcome-only update / hash) are byte-identical to BUILD v29.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { loadEngine } from '../lib/engine.mjs';
import { loadApp } from '../lib/app.mjs';
import { readCurrent, readBaseline, regions } from '../lib/source.mjs';
import { NOW, state, vertical, book } from '../lib/fixtures.mjs';
const E = loadEngine();
const J = x => JSON.parse(JSON.stringify(x));
const { X } = loadApp(['drGate']);
const em = { method_version: 'canonical-em-1', expiration: '2026-10-06', basis: 'ATM_STRADDLE_MID', value: 12 };
const adv = o => ({ m: { price: 761.64, vix: 17, vixChgPct: 0, res: [{ p: 763.25 }], em: 6.06 }, rg: { base: 'RANGE' }, ag: { watcher: { totalMaxLoss: 0 }, skeptic: { attack: 10, target: 'BEARISH' } },
  cn: { thesis: 'BEARISH', strength: 60 }, acct: { value: 1000, bp: 900 }, events: [], now: NOW, acctState: state(o), });
const record = (res) => J(X.drGate(res, 'test'));   // what drCreate stores (JSON)

test('the record schema is v3', () => {
  assert.match(readCurrent(), /const DR_SCHEMA=3,/);
});

test('RECONSTRUCTION: re-evaluating the stored normalized inputs reproduces every stored hard-rule result exactly', () => {
  const scenarios = [
    [vertical({ credit: 25, hoursLeft: 120, em }), { book: book(2500) }],                                       // PASS at exactly 10.00%
    [vertical({ credit: 25, hoursLeft: 120, em }), { book: book(2501) }],                                       // book FAIL
    [vertical({ exp: '2026-10-01', naturalCredit: 0.15, qty: 4, credit: 15, hoursLeft: 6, em }), { equity: 1828.05, book: book(165600) }],   // four failures
    [vertical({ qty: '2', credit: 25, hoursLeft: 120, em }), { fetchedAt: NOW - 200_000 }],                    // invalid qty + stale account
    [null, { book: book(90590) }],                                                                            // account-level
  ];
  for (const [i, [pr, o]] of scenarios.entries()) {
    const rec = record(E.gate(pr, adv(o)));
    const H = rec.hardRules;
    assert.ok(H && H.inputs, `scenario ${i} stores normalized inputs`);
    assert.deepEqual(J(E.evaluateHardRules(H.inputs)), H, `scenario ${i} reproduces exactly`);
    assert.equal(H.rules_hash, E.HARD_RULES_HASH);
    for (const r of H.results) for (const k of ['rule_id', 'metric', 'operator', 'threshold', 'unit', 'observed', 'result', 'reason']) assert.ok(k in r, `${r.rule_id}.${k}`);
    for (const k of ['eval_time_ms', 'eval_date_et', 'account_context', 'book', 'rules_hash']) assert.ok(k in H.inputs, k);
    for (const k of ['status', 'max_loss_cents', 'equity_cents', 'risk_basis_points', 'as_of', 'cycle_id', 'account_context']) assert.ok(k in H.inputs.book, `book.${k}`);
    assert.deepEqual(rec.bookRisk, H.inputs.book, 'the record stores the same canonical book the hard rule evaluated');
    assert.equal(rec.decision, H.passed ? rec.decision : 'REJECT');
  }
});

test('RECONSTRUCTION of a new iron condor (evaluated once as one structure)', () => {
  const sides = [{ kind: 'put', short: 750, long: 749 }, { kind: 'call', short: 770, long: 771 }];
  const res = E.gateCondor({ exp: '2026-10-06', qty: 1, sides, naturalCredit: 0.30, em }, sides.map(s => ({ ...s, exp: '2026-10-06', qty: 1, credit: 15, hoursLeft: 120, em })), adv({ book: book(0) }));
  const rec = record(res);
  assert.equal(rec.hardRules.inputs.structure, 'IRON_CONDOR');
  assert.equal(rec.hardRules.results.find(r => r.rule_id === 'HR-MIN-CREDIT').observed, 30, 'total natural credit, not per side');
  assert.equal(rec.hardRules.results.find(r => r.rule_id === 'HR-BOOK-RISK').observed.proposed_max_loss_cents, 7000, 'max(width) - total credit');
  assert.deepEqual(J(E.evaluateHardRules(rec.hardRules.inputs)), rec.hardRules);
  // per-side credit below $0.25 does not matter when the TOTAL meets the minimum
  assert.equal(res.hard.passed, true);
});

test('v2 records: displayed as LEGACY GATE — PRE-HARD-RULES; their outcome grades keep exactly the v29 shape', () => {
  const R = regions(readCurrent());
  assert.match(R.get('s1:drDetail#0').text, /LEGACY GATE — PRE-HARD-RULES/);
  const t = R.get('s1:drResolve#0').text, a = t.indexOf('gr.gate=Object.assign('), b = t.indexOf(';\n', a);
  const expr = t.slice(a + 'gr.gate='.length, b);
  const grade = (schema, tg) => vm.runInNewContext(`(${expr})`, { D: { tradeGate: tg }, rec: { schema }, pl: -50, isNum: x => typeof x === 'number' && isFinite(x), Object });
  const v2 = J(grade(2, { decision: 'PASS' }));
  assert.deepEqual(Object.keys(v2), ['decision', 'rejectedSetupLost', 'passedSetupWon'], 'identical to the v29 grade shape');
  const v3 = J(grade(3, { decision: 'REJECT', hardRules: { rules_id: 'x', rules_version: 1, rules_hash: 'h', passed: false } }));
  assert.deepEqual([v3.schema, v3.rulesVersion, v3.rulesHash, v3.hardPassed, v3.rejectedSetupLost], [3, 1, 'h', false, 1]);
});

test('NO HISTORICAL RECORD CHANGES: record creation, outcome-only writes, hashing, freezing, verification and loading are byte-identical to v29', () => {
  const B = regions(readBaseline()), C = regions(readCurrent());
  for (const n of ['drCreate', 'drSaveOutcome', 'loadDecisions', 'drHash', 'drFreeze', 'drVerify', 'drCol', 'drEmptyOutcome'])
    assert.equal(C.get(`s1:${n}#0`).sha, B.get(`s1:${n}#0`).sha, n);
  // the only writer after creation still sends outcome + status only
  assert.match(C.get('s1:drSaveOutcome#0').text, /update\(JSON\.parse\(JSON\.stringify\(\{outcome:rec\.outcome, status:rec\.status\}\)\)\)/);
});
