// (Fixture defaults fill omitted/undefined values, so "missing" inputs are expressed as null here.)
// Exact boundaries for every hard rule, and fail-closed handling of missing / stale / malformed safety inputs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { NOW, vertical, book, hard, res, state } from '../lib/fixtures.mjs';
const E = loadEngine();
const R = (pr, o, id) => res(hard(E, pr, o), id);
const J = x => JSON.parse(JSON.stringify(x));   // values created inside the engine's VM realm

test('WHOLE BOOK: exactly 10.00% passes; anything above fails (integer cents, exact comparison)', () => {
  // equity $1,000.00, proposed max loss (100 - 25) x 100 x 1 = 7,500 cents
  assert.equal(R(vertical(), { book: book(2500) }, 'HR-BOOK-RISK').result, 'PASS');            // 10,000 / 100,000 = 10.00%
  assert.equal(R(vertical(), { book: book(2501) }, 'HR-BOOK-RISK').result, 'FAIL');            // 10.001%
  assert.equal(R(vertical(), { book: book(0), equity: 750.00 }, 'HR-BOOK-RISK').result, 'PASS'); // 7,500 / 75,000 = 10.00%
  assert.equal(R(vertical(), { book: book(0), equity: 749.99 }, 'HR-BOOK-RISK').result, 'FAIL'); // 10.0001%
  const o = R(vertical(), { book: book(2500) }, 'HR-BOOK-RISK').observed;
  assert.deepEqual([o.existing_max_loss_cents, o.proposed_max_loss_cents, o.total_max_loss_cents, o.equity_cents], [2500, 7500, 10000, 100000]);
});

test('WHOLE BOOK: an existing book already above 10% fails every new risk-adding proposal, and the account-level check', () => {
  for (const pr of [vertical(), vertical({ qty: 1, naturalCredit: 0.90 })]) assert.equal(R(pr, { book: book(90590) }, 'HR-BOOK-RISK').result, 'FAIL');
  const acct = hard(E, null, { book: book(10001) });
  assert.equal(res(acct, 'HR-BOOK-RISK').result, 'FAIL');
  assert.deepEqual(J(acct.results.slice(1).map(r => r.result)), ['NOT_APPLICABLE', 'NOT_APPLICABLE', 'NOT_APPLICABLE']);
  assert.equal(res(hard(E, null, { book: book(10000) }), 'HR-BOOK-RISK').result, 'PASS');
});

test('DTE (calendar, America/New_York evaluation date): 5 passes, 4 fails, 0 fails, expired fails', () => {
  assert.deepEqual([['2026-10-06', 'PASS', 5], ['2026-10-05', 'FAIL', 4], ['2026-10-01', 'FAIL', 0], ['2026-09-30', 'FAIL', -1]].map(([exp]) => {
    const r = R(vertical({ exp }), {}, 'HR-MIN-DTE'); return [exp, r.result, r.observed]; }),
    [['2026-10-06', 'PASS', 5], ['2026-10-05', 'FAIL', 4], ['2026-10-01', 'FAIL', 0], ['2026-09-30', 'FAIL', -1]]);
});

test('DTE boundary at the New York date change and across the DST change', () => {
  const at = (iso, exp) => R(vertical({ exp }), { now: Date.parse(iso), fetchedAt: Date.parse(iso) - 1000 }, 'HR-MIN-DTE');
  assert.equal(at('2026-10-01T03:59:59Z', '2026-10-05').observed, 5);   // 23:59:59 ET on Sep 30
  assert.equal(at('2026-10-01T03:59:59Z', '2026-10-05').result, 'PASS');
  assert.equal(at('2026-10-01T04:00:00Z', '2026-10-05').observed, 4);   // 00:00:00 ET on Oct 1
  assert.equal(at('2026-10-01T04:00:00Z', '2026-10-05').result, 'FAIL');
  assert.equal(at('2026-11-01T05:30:00Z', '2026-11-06').observed, 5);   // 01:30 EST, the morning DST ends
  assert.equal(at('2026-10-06T20:30:00Z', '2026-10-06').observed, 0);   // after the close on expiration day
  assert.equal(E.calendarDte('2026-02-30', '2026-02-01'), null);
  assert.equal(R(vertical({ exp: '2026-13-01' }), {}, 'HR-MIN-DTE').result, 'INVALID_INPUT');
  assert.equal(R(vertical({ exp: undefined }), {}, 'HR-MIN-DTE').result, 'INVALID_INPUT');
});

test('NATURAL CREDIT: $0.25 passes, $0.24 fails, float noise does not decide, missing natural credit fails closed', () => {
  assert.equal(R(vertical({ naturalCredit: 0.25 }), {}, 'HR-MIN-CREDIT').result, 'PASS');
  assert.equal(R(vertical({ naturalCredit: 0.24 }), {}, 'HR-MIN-CREDIT').result, 'FAIL');
  assert.equal(R(vertical({ naturalCredit: 0.30 - 0.05 }), {}, 'HR-MIN-CREDIT').result, 'PASS');   // 0.24999999999999997 -> 25 cents
  assert.equal(R(vertical({ naturalCredit: 0.29 - 0.05 }), {}, 'HR-MIN-CREDIT').result, 'FAIL');
  for (const v of [undefined, null, NaN, Infinity, '0.30']) assert.equal(R(vertical({ naturalCredit: v }), {}, 'HR-MIN-CREDIT').result, 'INVALID_INPUT', String(v));
  assert.equal(R(vertical({ naturalCredit: -0.10 }), {}, 'HR-MIN-CREDIT').result, 'FAIL');
});

test('QUANTITY: 3 passes, 4 fails; missing, zero, negative, fractional, non-numeric and non-finite fail closed', () => {
  assert.equal(R(vertical({ qty: 3 }), {}, 'HR-MAX-QTY').result, 'PASS');
  assert.equal(R(vertical({ qty: 1 }), {}, 'HR-MAX-QTY').result, 'PASS');
  assert.equal(R(vertical({ qty: 4 }), {}, 'HR-MAX-QTY').result, 'FAIL');
  const missing = vertical(); delete missing.qty;
  for (const pr of [missing, vertical({ qty: undefined }), vertical({ qty: null }), vertical({ qty: 0 }), vertical({ qty: -1 }), vertical({ qty: 1.5 }),
    vertical({ qty: '1' }), vertical({ qty: '' }), vertical({ qty: NaN }), vertical({ qty: Infinity }), vertical({ qty: {} }), vertical({ qty: [1] })]) {
    assert.equal(R(pr, {}, 'HR-MAX-QTY').result, 'INVALID_INPUT', JSON.stringify(pr.qty));
  }
  assert.match(R(missing, {}, 'HR-MAX-QTY').reason, /never defaulted/);
});

test('ACCOUNT STATE: missing, zero, negative, non-finite equity; stale, future or mixed-cycle state; unknown book -> INVALID (fail closed)', () => {
  const bad = [
    [{ equity: null }, /equity missing/], [{ equity: 0 }, /zero or negative/], [{ equity: -5 }, /zero or negative/], [{ equity: NaN }, /equity missing/],
    [{ equity: Infinity }, /equity missing/], [{ fetchedAt: null }, /timestamp missing/], [{ fetchedAt: NOW - 180_001 }, /180 s old \(limit 180 s\)|181 s old/],
    [{ fetchedAt: NOW + 6000 }, /in the future/], [{ acctCycle: 'C1', posCycle: 'C2' }, /same refresh cycle/], [{ posCycle: null }, /same refresh cycle/],
    [{ loose: [{ sym: 'SPY', side: 'short', kind: 'call', strike: 790, exp: '2026-10-09', qty: 1 }] }, /book risk UNKNOWN: unpaired short SPY call 790/],
    [{ book: null }, /book risk UNKNOWN: book risk not computed/], [{ context: null }, /account context missing/],
  ];
  for (const [o, re] of bad) { const r = R(vertical(), o, 'HR-BOOK-RISK'); assert.equal(r.result, 'INVALID_INPUT', JSON.stringify(o)); assert.match(r.reason, re); }
  assert.equal(R(vertical(), { fetchedAt: NOW - 180_000 }, 'HR-BOOK-RISK').result, 'PASS', 'exactly 180 s old is still fresh');
  // a tampered stored book (negative / fractional max loss, wrong context) is rejected by the evaluator itself
  const inp = J(E.hardInputFrom(vertical(), { now: NOW, acctState: state() }));
  for (const [k, v, re] of [['max_loss_cents', -1, /max loss invalid/], ['max_loss_cents', 1.5, /max loss invalid/], ['account_context', 'PAPER', /different account context/], ['status', 'VALID?', /book risk VALID\?/]]) {
    const t = J(inp); t.book[k] = v; const r = E.evaluateHardRules(t).results[0]; assert.equal(r.result, 'INVALID_INPUT', k); assert.match(r.reason, re); }
  assert.equal(R(vertical(), { fetchedAt: NOW + 5000 }, 'HR-BOOK-RISK').result, 'PASS', 'within the 5 s clock-skew allowance');
});

test('PROPOSAL STRUCTURE: credit at/above width, debit-oriented vertical, malformed condor -> book rule INVALID', () => {
  assert.equal(R(vertical({ naturalCredit: 1.00 }), {}, 'HR-BOOK-RISK').result, 'INVALID_INPUT');
  assert.equal(R(vertical({ short: 771, long: 770 }), {}, 'HR-BOOK-RISK').result, 'INVALID_INPUT');   // long below short call: not a credit spread
  const condor = (sides, o = {}) => ({ structure: 'IRON_CONDOR', exp: '2026-10-06', qty: 1, naturalCredit: 0.40, sides, ...o });
  assert.equal(R(condor([{ kind: 'put', short: 780, long: 779 }, { kind: 'call', short: 770, long: 771 }]), {}, 'HR-BOOK-RISK').result, 'INVALID_INPUT');  // overlapping
  assert.equal(R(condor([{ kind: 'call', short: 770, long: 771 }]), {}, 'HR-BOOK-RISK').result, 'INVALID_INPUT');
});

test('MULTIPLE simultaneous hard failures are all reported (the original 0DTE / $0.15 / 95% proposal)', () => {
  const h = hard(E, vertical({ exp: '2026-10-01', naturalCredit: 0.15, qty: 4 }), { equity: 1828.05, book: book(165600) });
  assert.equal(h.passed, false);
  assert.deepEqual(J(h.failed), ['HR-BOOK-RISK', 'HR-MIN-DTE', 'HR-MIN-CREDIT', 'HR-MAX-QTY']);
});

test('an input not produced for this exact rule set (tampered version/hash) fails every rule', () => {
  const inp = JSON.parse(JSON.stringify(E.hardInputFrom(vertical(), { now: NOW, acctState: state() })));
  assert.equal(E.evaluateHardRules(inp).passed, true);
  for (const k of ['rules_hash', 'rules_version', 'rules_id']) { const t = { ...inp, [k]: k === 'rules_version' ? 2 : 'x' }; const h = E.evaluateHardRules(t); assert.equal(h.passed, false); assert.ok(h.results.every(r => r.result === 'INVALID_INPUT')); }
  assert.equal(E.evaluateHardRules(null).passed, false);
});
