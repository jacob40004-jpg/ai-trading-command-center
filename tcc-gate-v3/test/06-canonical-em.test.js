// One canonical expected move per proposal, for the proposal's own expiration; the gate and the proposal record consume
// the SAME object and therefore always classify the strike the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { loadApp } from '../lib/app.mjs';
import { readCurrent } from '../lib/source.mjs';
import { NOW, state, vertical, book } from '../lib/fixtures.mjs';
const E = loadEngine();
const J = x => JSON.parse(JSON.stringify(x));
const chain = (exp, rows) => ({ exp, t: NOW, rows });
const row = (k, c, p) => ({ k, call: c, put: p });

test('preferred basis: ATM straddle mid for that expiration', () => {
  const em = J(E.canonicalEM({ exp: '2026-10-06', chain: chain('2026-10-06', [row(760, { bid: 7.0, ask: 7.2, iv: 0.18 }, { bid: 5.0, ask: 5.2, iv: 0.19 }), row(762, { bid: 6, ask: 6.2 }, { bid: 6.1, ask: 6.3 })]), price: 761.64, hoursLeft: 126 }));
  assert.equal(em.basis, 'ATM_STRADDLE_MID'); assert.equal(em.atm_strike, 762); assert.equal(em.value, 12.30);
  assert.deepEqual([em.expiration, em.chain_expiration, em.horizon_hours, em.method_version], ['2026-10-06', '2026-10-06', 126, 'canonical-em-1']);
  assert.deepEqual([em.inputs.call_mid, em.inputs.put_mid], [6.1, 6.2]);
});

test('fallback: same-expiration ATM IV x price x sqrt(hours / 8760); otherwise UNAVAILABLE', () => {
  const ivOnly = J(E.canonicalEM({ exp: '2026-10-06', chain: chain('2026-10-06', [row(762, { iv: 0.18 }, { iv: 0.20 })]), price: 762, hoursLeft: 126 }));
  assert.equal(ivOnly.basis, 'ATM_IV'); assert.equal(ivOnly.value, Math.round(762 * 0.19 * Math.sqrt(126 / 8760) * 100) / 100);
  const none = J(E.canonicalEM({ exp: '2026-10-06', chain: chain('2026-10-06', [row(762, {}, {})]), price: 762, hoursLeft: 126 }));
  assert.equal(none.basis, 'UNAVAILABLE'); assert.equal(none.value, null);
});

test('NEVER rescaled from a different expiration: a chain for another date yields UNAVAILABLE', () => {
  const other = J(E.canonicalEM({ exp: '2026-10-06', chain: chain('2026-10-02', [row(762, { bid: 6, ask: 6.2 }, { bid: 6.1, ask: 6.3 })]), price: 762, hoursLeft: 126 }));
  assert.equal(other.basis, 'UNAVAILABLE'); assert.match(other.reason, /never rescaled/);
  assert.equal(J(E.canonicalEM({ exp: '2026-10-06', chain: null, price: 762, hoursLeft: 126 })).basis, 'UNAVAILABLE');
  assert.equal(J(E.canonicalEM({ exp: '2026-10-06', chain: chain('2026-10-06', [row(762, { bid: 6, ask: 6.2 }, { bid: 6.1, ask: 6.3 })]), price: null, hoursLeft: 126 })).basis, 'UNAVAILABLE');
  // the old weekly-scaling helper is no longer called anywhere in the shipped code
  const calls = (readCurrent().match(/drEmFor\(/g) || []).length;
  assert.equal(calls, 1, 'only the (unused) definition remains');
});

test('CONSISTENCY: the gate check and the stored proposal classify the strike identically (incl. the case that diverged before)', () => {
  const { X } = loadApp(['drTrade'], { S: { m: { price: 761.64 } } });
  const ctxAdv = { m: { price: 761.64, vix: 17, vixChgPct: 0, res: [{ p: 763.25 }], em: 6.06 }, rg: { base: 'RANGE' }, ag: { watcher: { totalMaxLoss: 0 }, skeptic: { attack: 10, target: 'BEARISH' } },
    cn: { thesis: 'BEARISH', strength: 60 }, acct: { value: 1000, bp: 900 }, events: [], now: NOW, acctState: state({ book: book(0) }) };
  for (const v of [2.57, 4.0, 6.06, 12.3, null]) {
    const em = { method_version: 'canonical-em-1', expiration: '2026-10-06', basis: v === null ? 'UNAVAILABLE' : 'ATM_STRADDLE_MID', value: v };
    const g = E.gate(vertical({ short: 765, long: 766, credit: 25, hoursLeft: 120, em }), ctxAdv);
    const chk = g.checks.POSITION.find(c => c.t === 'Strike distance');
    const t = X.drTrade({ legs: [{ side: 'short', type: 'call', strike: 765, delta: 0.2 }, { side: 'long', type: 'call', strike: 766 }], exp: '2026-10-06', width: 1, qty: 1, credit: 0.25, natural: 0.25, em, entryT: NOW });
    const rel = t.sides[0].expectedMoveRelation;
    const word = { 'OUTSIDE EXPECTED MOVE': 'outside', 'NEAR EXPECTED MOVE': 'near', 'INSIDE EXPECTED MOVE': 'inside' }[rel];
    if (v === null) { assert.equal(rel, 'UNKNOWN'); assert.match(chk.d, /Expected move unavailable/); }
    else { assert.match(chk.d, new RegExp(`${word} the expected move \\(±\\$${v.toFixed(2)} to 2026-10-06, ATM_STRADDLE_MID\\)`), `em ${v}`); assert.equal(t.sides[0].expectedMove, v); }
    assert.deepEqual(J(t.canonicalExpectedMove), em);
  }
});

test('classification thresholds are the same everywhere (outside >= 1.0 x EM, near >= 0.8 x EM)', () => {
  const em = { value: 10 };
  assert.deepEqual([10, 9.99, 8, 7.99, null].map(d => E.classifyEM(d, em).classification), ['OUTSIDE EXPECTED MOVE', 'NEAR EXPECTED MOVE', 'NEAR EXPECTED MOVE', 'INSIDE EXPECTED MOVE', 'UNKNOWN']);
  assert.equal(E.classifyEM(5, null).classification, 'UNKNOWN');
});
