// Deterministic, canonical, reproducible: same input -> same bytes -> same hash. The input is never mutated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generateSnapshot, canonicalJson, sha256Hex } from '../src/index.js';
import { makeRecord, mutated, clone } from './helpers/record.js';

const gen = rec => { const r = generateSnapshot(rec); assert.equal(r.ok, true, JSON.stringify(r.errors)); return r; };
const sha = s => createHash('sha256').update(s).digest('hex');

test('repeated generation is byte-identical with an identical SHA-256', () => {
  const a = gen(makeRecord());
  for (let i = 0; i < 25; i++) { const b = gen(makeRecord()); assert.equal(b.canonical, a.canonical); assert.equal(b.sha256, a.sha256); }
  assert.equal(a.sha256, sha(a.canonical), 'sha256 is the SHA-256 of exactly the canonical bytes');
  assert.equal(a.bytes, Buffer.byteLength(a.canonical));
});

test('source key order does not matter: a shuffled record produces the same output', () => {
  const shuffle = o => Array.isArray(o) ? o.map(shuffle) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).reverse().map(([k, v]) => [k, shuffle(v)])) : o;
  assert.equal(gen(shuffle(makeRecord())).sha256, gen(makeRecord()).sha256);
});

test('snapshot_id is a content hash that an independent computation reproduces', () => {
  const a = gen(makeRecord()), { snapshot_id, ...rest } = JSON.parse(a.canonical);
  assert.equal(snapshot_id, 'TCC-' + sha(canonicalJson(rest)).slice(0, 16).replace(/[0-9]/g, d => 'ghijklmnop'[d]));
});

test('changing a permitted value changes the hash; changing the record id changes only the reference and ids', () => {
  const base = gen(makeRecord());
  assert.notEqual(gen(mutated((r, d) => { d.market.vix = 19.9; })).sha256, base.sha256);
  assert.notEqual(gen(mutated((r, d) => { d.astra.evidence[0].t = 'Below 20-day average (498.12)'; })).sha256, base.sha256);
  const other = gen(mutated(r => { r.id = 'DR-20990105-000000-abc'; }));
  const a = JSON.parse(base.canonical), b = JSON.parse(other.canonical);
  for (const k of ['snapshot_id', 'decision_ref']) { assert.notEqual(a[k], b[k]); delete a[k]; delete b[k]; }
  assert.deepEqual(a, b);
});

test('the input record is never mutated and the output shares no references with it', () => {
  const rec = makeRecord(), before = JSON.stringify(rec);
  const r = gen(rec);
  assert.equal(JSON.stringify(rec), before);
  rec.decision.astra.evidence[0].t = 'CHANGED AFTER';
  assert.ok(!r.canonical.includes('CHANGED AFTER'));
  assert.equal(r.snapshot.agents.astra.evidence[0].text, 'Above 20-day average (498.12)');
});

test('the returned snapshot is deeply frozen', () => {
  const s = gen(makeRecord()).snapshot;
  const frozen = v => !v || typeof v !== 'object' || (Object.isFrozen(v) && Object.values(v).every(frozen));
  assert.ok(frozen(s));
  assert.throws(() => { 'use strict'; s.market.price = 1; });
});

test('canonicalJson: sorted keys at every level, no whitespace, -0 normalised, hostile values refused', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
  assert.equal(canonicalJson(-0), '0');
  assert.equal(canonicalJson('é"\n'), JSON.stringify('é"\n'));
  for (const bad of [NaN, Infinity, -Infinity, undefined, () => 1, Symbol('x'), 10n]) assert.throws(() => canonicalJson(bad), undefined, String(typeof bad));
  assert.equal(sha256Hex('abc'), sha('abc'));
  assert.match(sha256Hex('abc'), /^[0-9a-f]{64}$/);
});

test('numbers are normalised to fixed precision so float noise cannot change the hash', () => {
  const a = gen(mutated((r, d) => { d.market.spyChangePct = -0.45; })), b = gen(mutated((r, d) => { d.market.spyChangePct = -0.45000000001; })), c = gen(mutated((r, d) => { d.market.spyChangePct = -0.4499999999; }));
  assert.equal(a.sha256, b.sha256); assert.equal(a.sha256, c.sha256);
});
