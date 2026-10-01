// One authoritative, frozen hard-rule configuration; no duplicated thresholds in the gate or candidate code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { readCurrent, regions } from '../lib/source.mjs';
const E = loadEngine();

test('HARD_RULES is exactly the approved rule set (ids, operators, thresholds, units, freshness)', () => {
  const r = JSON.parse(JSON.stringify(E.HARD_RULES));
  assert.equal(r.id, 'tcc-new-proposal-hard-rules'); assert.equal(r.version, 1);
  assert.deepEqual(r.rules.map(x => [x.id, x.metric, x.operator, x.limit_bp ?? x.limit_cents ?? x.limit, x.unit]), [
    ['HR-BOOK-RISK', 'whole_book_risk', '<=', 1000, 'basis points of current account equity'],
    ['HR-MIN-DTE', 'calendar_dte', '>=', 5, 'calendar days'],
    ['HR-MIN-CREDIT', 'natural_credit', '>=', 25, 'cents per share'],
    ['HR-MAX-QTY', 'contracts', '<=', 3, 'contracts'],
  ]);
  assert.deepEqual(r.inputs, { accountMaxAgeMs: 180000, maxFutureSkewMs: 5000, requireSameRefreshCycle: true });
  assert.equal(E.HARD_RULES_POLICY, 'tcc-new-proposal-hard-rules@v1');
  assert.match(E.HARD_RULES_HASH, /^hr1-[0-9a-f]{16}$/);
});

test('HARD_RULES is deeply frozen: no code path can change a threshold at runtime', () => {
  assert.ok(Object.isFrozen(E.HARD_RULES) && Object.isFrozen(E.HARD_RULES.rules) && E.HARD_RULES.rules.every(Object.isFrozen) && Object.isFrozen(E.HARD_RULES.inputs));
  assert.throws(() => { 'use strict'; E.HARD_RULES.rules[0].limit_bp = 100000; });
  assert.equal(E.HARD_RULES.rules[0].limit_bp, 1000);
});

test('no duplicated magic numbers: gate, evaluator and candidate code read thresholds only from HARD_RULES', () => {
  const R = regions(readCurrent());
  const text = n => R.get(`s1:${n}#0`).text;
  for (const n of ['evaluateHardRules', 'finalizeGate', 'gate', 'gateCondor', 'drGateTrade', 'drCaptureScheduled', 'openPaper', 'eligibleExps', 'drGate', 'drLuna']) {
    const code = text(n).replace(/\/\/.*$/gm, '');
    assert.ok(!/\b0?\.25\b|\b10\.00\b|limit_bp\s*:|limit_cents\s*:|\b180000\b/.test(code), `${n} hard-codes a hard-rule threshold`);
  }
  const ev = text('evaluateHardRules').replace(/\/\/.*$/gm, '');
  assert.ok(!/[<>]=?\s*(3|5|25|1000)\b/.test(ev), 'evaluator compares against a literal threshold');
  // exactly one definition of the rule set
  assert.equal((readCurrent().match(/id:"HR-BOOK-RISK"/g) || []).length, 1);
});

test('the rule-set hash is stable and is recomputed from the frozen configuration', () => {
  const again = loadEngine();
  assert.equal(again.HARD_RULES_HASH, E.HARD_RULES_HASH);
});
