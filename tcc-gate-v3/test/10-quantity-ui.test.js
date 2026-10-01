// The quantity input is capped at 3 for UX only. The deterministic Gate independently rejects quantity > 3
// (and every malformed quantity) arriving by any path that bypasses the UI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEngine } from '../lib/engine.mjs';
import { readCurrent, readBaseline, regions } from '../lib/source.mjs';
import { NOW, vertical, hard, res } from '../lib/fixtures.mjs';
const E = loadEngine();

test('UI: the contracts input allows 1..3 (was 1..20 in v29); the only change to initGate', () => {
  const cur = regions(readCurrent()).get('s1:initGate#0').text, base = regions(readBaseline()).get('s1:initGate#0').text;
  assert.match(cur, /h\("input",\{id:"gQty",type:"number",min:"1",max:"3",step:"1",value:"1"/);
  assert.match(base, /max:"20"/);
  assert.equal(cur, base.replace('max:"20"', 'max:"3"'), 'nothing else in initGate changed');
});

test('DIRECT BYPASS: quantity > 3 or malformed, supplied programmatically, is rejected by the Gate itself', () => {
  for (const q of [4, 5, 20, 1e6]) { const r = res(hard(E, vertical({ qty: q }), {}), 'HR-MAX-QTY'); assert.equal(r.result, 'FAIL', String(q)); }
  for (const q of ['4', '3', 3.5, -3, 0, NaN, null]) assert.equal(res(hard(E, vertical({ qty: q }), {}), 'HR-MAX-QTY').result, 'INVALID_INPUT', String(q));
  const g = E.gate(vertical({ qty: 4, credit: 25, hoursLeft: 120 }), { now: NOW, acctState: { context: 'LIVE' } });
  assert.equal(g.decision, 'REJECT'); assert.equal(g.status, 'NO TRADE — HARD RULE FAILED');
  assert.equal(res(hard(E, vertical({ qty: 3 }), {}), 'HR-MAX-QTY').result, 'PASS');
});
