// M3A output versus the already-approved M2 Muse adapter. Test-only imports: nothing in src/ or bin/ references the adapter.
// Proves (a) M3A's vocabulary is compatible with the adapter's detectors, so M3B needs no key renames, and
// (b) the adapter STILL REFUSES M3A output today, for two independent reasons. M2's fail-closed boundaries are intact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateSnapshot, REQUEST_DEFAULT } from '../src/index.js';
import { makeRecord, allStrings } from './helpers/record.js';
import { createMuseAdapter, validateSnapshot, REQUEST_LIMITS, PROMPT_VERSIONS, ErrorCode } from '../../muse-adapter/src/index.js';
import { isSensitiveKey, isOrderLikeKey, findSensitiveValue, findExecutableInstruction } from '../../muse-adapter/src/detectors.js';

const snap = generateSnapshot(makeRecord()).snapshot;
const keysOf = (v, out = []) => { if (Array.isArray(v)) v.forEach(x => keysOf(x, out)); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keysOf(x, out); } return out; };
const stringsOf = (v, out = []) => { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach(x => stringsOf(x, out)); else if (v && typeof v === 'object') Object.values(v).forEach(x => stringsOf(x, out)); return out; };

test('no M3A key name trips the adapter\'s own sensitive-key or order-like-key detectors', () => {
  const keys = [...new Set(keysOf(snap))];
  assert.ok(keys.length > 100);
  assert.deepEqual(keys.filter(k => isSensitiveKey(k)), []);
  // isOrderLikeKey guards the adapter's RESPONSE side; the request gate uses isSensitiveKey only. `trade_gate` is the adapter's own M2 snapshot key.
  assert.deepEqual(keys.filter(k => isOrderLikeKey(k)), ['trade_gate']);
});

test('no M3A string value trips the adapter\'s sensitive-value or executable-instruction detectors', () => {
  const strs = [...new Set(stringsOf(snap))];
  assert.deepEqual(strs.filter(s => findSensitiveValue(s)), []);
  assert.deepEqual(strs.filter(s => findExecutableInstruction(s)), []);
});

test('the request block matches the adapter\'s prompt versions exactly', () => {
  assert.equal(REQUEST_DEFAULT.prompt_version, PROMPT_VERSIONS.ADVERSARIAL);
  assert.equal(generateSnapshot(makeRecord(), { mode: 'GENERAL' }).snapshot.request.prompt_version, PROMPT_VERSIONS.GENERAL);
});

test('the approved adapter REFUSES an M3A snapshot today: size/structure gate first', () => {
  const r = validateSnapshot(snap);
  assert.equal(r.ok, false);
  assert.equal(r.code, ErrorCode.REQUEST_TOO_LARGE, 'M3A snapshots have more nodes than the M2 adapter allows; M3B must raise this deliberately');
});

test('...and, with the structural limits relaxed, the real-data gate still refuses it independently', () => {
  const relaxed = { ...REQUEST_LIMITS, maxNodes: 5000, maxDepth: 12, maxStringLength: 1000, maxBytes: 100000, maxEstimatedTokens: 100000 };
  const r = validateSnapshot(snap, relaxed);
  assert.equal(r.ok, false);
  assert.equal(r.code, ErrorCode.REAL_DATA_REFUSED);
});

test('end to end: handing an M3A snapshot to the approved adapter sends NOTHING (zero fetch calls)', async () => {
  let calls = 0;
  const adapter = createMuseAdapter({ env: { META_MODEL_API_KEY: 'FAKE_TEST_KEY_NOT_A_CREDENTIAL', MUSE_MODEL_ID: 'muse-spark-1.3' }, overrides: { retries: 0 }, fetchImpl: async () => { calls++; return new Response('{}', { status: 500 }); } });
  const res = await adapter.analyze(snap);
  assert.equal(res.ok, false);
  assert.ok([ErrorCode.REQUEST_TOO_LARGE, ErrorCode.REAL_DATA_REFUSED].includes(res.error.code), res.error.code);
  assert.equal(calls, 0);
  assert.equal(res.audit.outcome, 'REJECTED_REQUEST');
});

test('documented M3B requirement: the M2 adapter limits are lower than a real TCC snapshot needs', () => {
  const r = generateSnapshot(makeRecord());
  assert.ok(r.metrics.nodes > REQUEST_LIMITS.maxNodes, `nodes ${r.metrics.nodes} vs adapter ${REQUEST_LIMITS.maxNodes}`);
});
