// M3B: TCC acceptance is default-deny. Only the exact approved profile, and only with MUSE_TCC_SNAPSHOTS_ENABLED=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, isTccProfile, createMuseAdapter } from '../src/index.js';
import { snapshot, validResponse, recordingFetch, ENV_OK } from './helpers/fixtures.js';
import { tccSnapshot, createdMs, tccAdapter, countingFetch, memSink, approvalFor, TCC_ENV } from './helpers/tcc.js';

test('flag OFF (default): a real-derived snapshot takes the unchanged M2 path and is refused; zero network activity', async () => {
  const snap = tccSnapshot();
  for (const env of [ENV_OK, { ...ENV_OK, MUSE_TCC_SNAPSHOTS_ENABLED: '0' }, { ...ENV_OK, MUSE_TCC_SNAPSHOTS_ENABLED: '' }]) {
    const f = countingFetch();
    const { adapter } = tccAdapter({ env, fetchImpl: f, now: () => createdMs(snap) });
    const r = await adapter.analyze(snap, { approval: approvalFor({ snapshot_sha256: 'a'.repeat(64), payload_sha256: 'b'.repeat(64) }, createdMs(snap)) });
    assert.equal(r.ok, false);
    assert.ok([ErrorCode.REQUEST_TOO_LARGE, ErrorCode.REAL_DATA_REFUSED].includes(r.error.code), r.error.code);
    assert.equal(f.calls.length, 0);
    assert.equal(adapter.describe().tcc_snapshots_enabled, false);
    assert.equal(adapter.prepareTccRequest(snap).error.code, ErrorCode.REAL_DATA_REFUSED);
  }
});

test('the flag is environment-only and exactly "1": other values are a configuration error; overrides cannot enable it', async () => {
  for (const bad of ['true', 'yes', 'on', '1 ', ' 1', '2', 'TRUE']) {
    const f = recordingFetch();
    const a = createMuseAdapter({ env: { ...ENV_OK, MUSE_TCC_SNAPSHOTS_ENABLED: bad }, fetchImpl: f, overrides: { minGapMs: 0 } });
    assert.equal((await a.analyze(snapshot())).error.code, ErrorCode.CONFIG_INVALID, JSON.stringify(bad));
    assert.equal(f.calls.length, 0);
  }
  for (const overrides of [{ tccSnapshotsEnabled: true }, { tccSnapshotsEnabled: '1' }]) {
    const f = recordingFetch();
    const a = createMuseAdapter({ env: ENV_OK, fetchImpl: f, overrides });
    assert.equal((await a.analyze(snapshot())).error.code, ErrorCode.CONFIG_INVALID);
    assert.equal(a.describe().tcc_snapshots_enabled, false);
  }
  assert.equal(createMuseAdapter({ env: TCC_ENV }).describe().tcc_snapshots_enabled, true);
});

test('profile gate: every single-field deviation from the approved tuple is NOT the TCC profile and is refused (flag ON)', async () => {
  const base = tccSnapshot();
  assert.equal(isTccProfile(base), true);
  const deviations = [
    s => { s.schema = 'TCC_MUSE_SNAPSHOT_V3'; }, s => { s.schema_version = 3; }, s => { s.schema_version = '2'; }, s => { s.data_origin = 'TCC_LOCAL'; },
    s => { s.data_origin = 'SYNTHETIC_TEST_FIXTURE'; }, s => { s.synthetic = true; }, s => { s.synthetic = 'false'; }, s => { delete s.synthetic; },
    s => { s.snapshot_id = 'TCC-0123456789abcdef'; }, s => { s.snapshot_id = 'SYN-FIXTURE-0001'; }, s => { delete s.schema; },
  ];
  for (const [i, dev] of deviations.entries()) {
    const s = structuredClone(base); dev(s);
    assert.equal(isTccProfile(s), false, `deviation ${i}`);
    const f = countingFetch();
    const { adapter } = tccAdapter({ fetchImpl: f, now: () => createdMs(base) });
    const r = await adapter.analyze(s);
    assert.equal(r.ok, false);
    assert.ok([ErrorCode.REQUEST_TOO_LARGE, ErrorCode.REAL_DATA_REFUSED, ErrorCode.REQUEST_INVALID].includes(r.error.code), `${i}: ${r.error.code}`);
    assert.equal(f.calls.length, 0);
  }
  for (const v of [null, undefined, 42, 'TCC', [], new Map(), Object.create({ schema: 'TCC_MUSE_SNAPSHOT' })]) assert.equal(isTccProfile(v), false);
  // inherited (prototype) discriminants do not count
  const proto = Object.create(base); assert.equal(isTccProfile(proto), false);
});

test('synthetic M2 behaviour is unchanged with the flag ON: same v1 schema, same result shape, one request', async () => {
  const f = recordingFetch();
  const a = createMuseAdapter({ env: TCC_ENV, fetchImpl: f, overrides: { minGapMs: 0 } });
  const r = await a.analyze(snapshot());
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.result.schema_version, 1);
  assert.ok(Array.isArray(r.result.sources));
  assert.equal(r.audit.audit_schema_version, 1);
  assert.equal(r.audit.data_origin, 'SYNTHETIC_TEST_FIXTURE');
  assert.equal(f.calls.length, 1);
  const body = JSON.parse(f.calls[0].init.body);
  assert.equal(body.response_format.json_schema.name, 'muse_review');
  assert.ok(body.messages[1].content.startsWith('SNAPSHOT (synthetic test data'));
  // synthetic fixtures still need no approval and no audit sink
  assert.deepEqual(Object.keys(validResponse()).includes('sources'), true);
});

test('a TCC snapshot never falls back to the synthetic path, and a synthetic fixture never reaches the TCC path', async () => {
  const snap = tccSnapshot();
  const f = countingFetch();
  const { adapter } = tccAdapter({ fetchImpl: f, now: () => createdMs(snap) });
  assert.equal((await adapter.analyze(snap)).error.code, ErrorCode.APPROVAL_MISSING, 'flag on: TCC path, which demands an approval');
  assert.equal(adapter.prepareTccRequest(snapshot()).error.code, ErrorCode.REAL_DATA_REFUSED);
  assert.equal(f.calls.length, 0);
});
