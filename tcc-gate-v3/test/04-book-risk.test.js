// Validated existing max-loss exposure: integer cents, provable iron-condor netting only, fail closed otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
const E = loadEngine();
const J = x => JSON.parse(JSON.stringify(x));
const sp = (kind, short, long, credit, o = {}) => ({ sym: 'SPY', kind, exp: '2026-10-09', short, long, qty: 1, credit, ...o });   // credit: $ per contract
const B = (spreads, loose = []) => J(E.bookRisk(spreads, loose));

test('a single credit vertical: (width - credit) x qty in cents', () => {
  const b = B([sp('put', 750, 749, 20, { qty: 2 })]);
  assert.deepEqual([b.status, b.existing_max_loss_cents, b.spreads_counted, b.condors_recognized], ['OK', 16000, 1, 0]);
});

test('a valid iron condor is ONE structure: max(width) x 100 x qty - total credit (not the sum of both sides)', () => {
  const b = B([sp('put', 750, 749, 20, { qty: 2 }), sp('call', 770, 771, 25, { qty: 2 })]);
  assert.equal(b.existing_max_loss_cents, (10000 - 4500) * 2);                 // 11,000 (summing would give 31,000)
  assert.equal(b.condors_recognized, 1);
  const uneven = B([sp('put', 750, 748, 40), sp('call', 770, 771, 25)]);        // 2-wide put side, 1-wide call side
  assert.equal(uneven.existing_max_loss_cents, 20000 - 6500);
  const fly = B([sp('put', 760, 759, 45), sp('call', 760, 761, 45)]);          // shared short strike: loss regions still exclusive
  assert.equal(fly.condors_recognized, 1); assert.equal(fly.existing_max_loss_cents, 10000 - 9000);
});

test('NOT netted unless provable: different expiration, quantity or underlying, or overlapping loss regions are summed', () => {
  const sum = (10000 - 2000) + (10000 - 2500);
  for (const [why, s] of [
    ['expiration', [sp('put', 750, 749, 20), sp('call', 770, 771, 25, { exp: '2026-10-16' })]],
    ['quantity', [sp('put', 750, 749, 20), sp('call', 770, 771, 25, { qty: 2 })]],
    ['underlying', [sp('put', 750, 749, 20), sp('call', 770, 771, 25, { sym: 'QQQ' })]],
    ['overlap', [sp('put', 772, 771, 20), sp('call', 770, 771, 25)]],
  ]) {
    const b = B(s); assert.equal(b.condors_recognized, 0, why);
    assert.equal(b.existing_max_loss_cents, why === 'quantity' ? (10000 - 2000) + (10000 - 2500) * 2 : sum, why);
  }
});

test('two condors in one group pair deterministically and each is bounded', () => {
  const b = B([sp('put', 750, 749, 20), sp('put', 745, 744, 10), sp('call', 770, 771, 25), sp('call', 775, 776, 15)]);
  assert.equal(b.condors_recognized, 2);
  assert.equal(b.existing_max_loss_cents, (10000 - 4500) + (10000 - 2500));   // (750p,770c) and (745p,775c)
  assert.deepEqual(B([sp('call', 775, 776, 15), sp('put', 745, 744, 10), sp('call', 770, 771, 25), sp('put', 750, 749, 20)]).existing_max_loss_cents, b.existing_max_loss_cents);
});

test('debit-oriented verticals are counted conservatively (never netted)', () => {
  const b = B([sp('call', 765, 760, -150), sp('put', 750, 749, 20)]);
  assert.equal(b.condors_recognized, 0);
  assert.equal(b.existing_max_loss_cents, (50000 + 15000) + 8000);
});

test('UNPAIRED SHORT option -> book risk UNKNOWN; unpaired LONG -> not added to exposure but reported', () => {
  const s = B([sp('put', 750, 749, 20)], [{ sym: 'SPY', side: 'short', kind: 'call', strike: 780, exp: '2026-10-09', qty: 1 }]);
  assert.equal(s.status, 'UNKNOWN'); assert.match(s.reason, /unpaired short SPY call 780/); assert.equal(s.existing_max_loss_cents, null);
  const l = B([sp('put', 750, 749, 20)], [{ sym: 'SPY', side: 'long', kind: 'call', strike: 780, exp: '2026-10-09', qty: 1 }]);
  assert.equal(l.status, 'OK'); assert.equal(l.existing_max_loss_cents, 8000);
  assert.deepEqual(l.loose_longs, [{ sym: 'SPY', kind: 'call', strike: 780, exp: '2026-10-09', qty: 1 }]);
  assert.equal(B([], [{ side: 'weird' }]).status, 'UNKNOWN');
  assert.equal(B([], [{ side: 'long', kind: 'call', strike: 1 }]).status, 'UNKNOWN', 'loose long without an underlying');
});

test('malformed or unprovable inputs -> UNKNOWN (fail closed)', () => {
  for (const [why, s, l] of [
    ['not arrays', null, []], ['loose not array', [], null], ['no underlying', [sp('put', 750, 749, 20, { sym: null })], []],
    ['fractional qty', [sp('put', 750, 749, 20, { qty: 1.5 })], []], ['NaN credit', [sp('put', 750, 749, NaN)], []],
    ['credit >= width', [sp('put', 750, 749, 100)], []], ['bad kind', [sp('straddle', 750, 749, 20)], []],
    ['condor credit >= width', [sp('put', 750, 749, 60), sp('call', 770, 771, 50)], []],
  ]) assert.equal(B(s, l).status, 'UNKNOWN', why);
  assert.deepEqual(B([], []), { status: 'OK', existing_max_loss_cents: 0, reason: null, spreads_counted: 0, condors_recognized: 0, condors: [], loose_longs: [] });
});

test('book-risk evaluation never mutates the positions it reads', () => {
  const s = Object.freeze([Object.freeze(sp('put', 750, 749, 20)), Object.freeze(sp('call', 770, 771, 25))]), l = Object.freeze([]);
  const before = JSON.stringify(s);
  assert.doesNotThrow(() => E.bookRisk(s, l));
  assert.equal(JSON.stringify(s), before);
});
