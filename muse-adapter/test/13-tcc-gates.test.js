// M3B: every approval, freshness, audit, configuration and content gate fails BEFORE any network activity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, createMuseAdapter } from '../src/index.js';
import { createMetaClient, buildRequestBody } from '../src/client.js';
import { tccSnapshot, createdMs, tccAdapter, countingFetch, memSink, approvalFor, reseal, issue, TCC_ENV } from './helpers/tcc.js';
import { FAKE_KEY } from './helpers/fixtures.js';

const snap = tccSnapshot();
const T = createdMs(snap);
const prepAt = t => tccAdapter({ now: () => t }).adapter.prepareTccRequest(snap);
// issued: record the approval in the sink first (the operator's approve step). Gates under test here fail before or
// regardless of issuance; the issuance check itself is tested separately in test/18.
async function attempt({ now = T + 1000, approval, sink = memSink(), env, overrides, s = snap, issued = true } = {}) {
  if (issued && approval && typeof approval === 'object' && !Array.isArray(approval) && typeof sink?.appendApproval === 'function') await issue(sink, approval);
  const f = countingFetch();
  const { adapter } = tccAdapter({ fetchImpl: f, now: () => now, sink, env, overrides });
  const r = await adapter.analyze(s, approval === undefined ? {} : { approval });
  return { r, calls: f.calls.length, sink, adapter };
}

test('FRESHNESS boundaries are exact: 1,800 s old and 60 s ahead are accepted; one millisecond more is not (no network)', async () => {
  for (const [now, ok] of [[T, true], [T + 1_800_000, true], [T + 1_800_001, false], [T - 60_000, true], [T - 60_001, false], [T + 86_400_000, false]]) {
    const p = prepAt(now);
    assert.equal(p.ok, ok, `now = created ${now - T >= 0 ? '+' : ''}${now - T} ms`);
    if (!ok) {
      assert.equal(p.error.code, ErrorCode.STALE_SNAPSHOT);
      const { r, calls } = await attempt({ now });
      assert.equal(r.error.code, ErrorCode.STALE_SNAPSHOT); assert.equal(calls, 0); assert.equal(r.audit.outcome, 'REJECTED_REQUEST');
    }
  }
});

test('FRESHNESS: a STALE quote blocks eligibility; other quote statuses do not', async () => {
  const stale = tccSnapshot((r, d) => { d.timing.anchor.status = 'STALE'; });
  assert.equal(stale.freshness.quote.status, 'STALE');
  const f = countingFetch();
  const { adapter } = tccAdapter({ fetchImpl: f, now: () => createdMs(stale) });
  assert.equal(adapter.prepareTccRequest(stale).error.code, ErrorCode.STALE_SNAPSHOT);
  assert.equal((await adapter.analyze(stale)).error.code, ErrorCode.STALE_SNAPSHOT);
  assert.equal(f.calls.length, 0);
  for (const st of ['VALID', 'UNKNOWN', 'OUTSIDE_SESSION', 'EXTENDED_HOURS']) {
    const s = tccSnapshot((r, d) => { d.timing.anchor.status = st; });
    assert.equal(tccAdapter({ now: () => createdMs(s) }).adapter.prepareTccRequest(s).ok, true, st);
  }
});

test('APPROVAL missing or malformed -> APPROVAL_MISSING, no network', async () => {
  const p = prepAt(T + 1000);
  const good = approvalFor(p, T);
  const variants = [undefined, null, 'APR-00112233aabbccdd', [], {}, { ...good, extra: 1 }, (({ issued_at, ...r }) => r)(good),
    { ...good, approval_id: 'APR-XYZ' }, { ...good, approval_id: 'apr-00112233aabbccdd' }, { ...good, snapshot_sha256: good.snapshot_sha256.toUpperCase() },
    { ...good, payload_sha256: 'deadbeef' }, { ...good, issued_at: 'yesterday' }, { ...good, expires_at: '2099-02-31T00:00:00Z' }];
  for (const [i, a] of variants.entries()) {
    const { r, calls } = await attempt({ approval: a });
    assert.equal(r.error.code, ErrorCode.APPROVAL_MISSING, `variant ${i}`); assert.equal(calls, 0);
    assert.equal(r.audit.outcome, 'BLOCKED_APPROVAL');
  }
});

test('APPROVAL for a different snapshot or a different payload -> APPROVAL_MISMATCH, no network', async () => {
  const p = prepAt(T + 1000);
  for (const a of [approvalFor(p, T, { snapshotSha: 'a'.repeat(64) }), approvalFor(p, T, { payloadSha: 'b'.repeat(64) })]) {
    const { r, calls } = await attempt({ approval: a });
    assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH); assert.equal(calls, 0);
  }
  // a payload approved under one configuration does not cover another (the token cap is part of the payload)
  const { r, calls } = await attempt({ approval: approvalFor(p, T), env: { ...TCC_ENV, MUSE_MAX_COMPLETION_TOKENS: '5000' } });
  assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH); assert.equal(calls, 0);
});

test('APPROVAL expiry: 10-minute window, exact boundaries, not-yet-valid and over-long windows fail (no network)', async () => {
  const p = prepAt(T + 1000);
  const cases = [
    [approvalFor(p, T, { ttlMs: 600_000 }), T + 600_000, true],    // exactly at expiry: accepted
    [approvalFor(p, T, { ttlMs: 600_000 }), T + 600_001, false],   // 1 ms late
    [approvalFor(p, T, { ttlMs: 600_001 }), T + 1000, false],      // window longer than 10 minutes
    [approvalFor(p, T, { ttlMs: 0 }), T, false],                   // empty window
    [approvalFor(p, T + 5000, {}), T + 1000, false],               // issued in the future
  ];
  for (const [i, [a, now, ok]] of cases.entries()) {
    const { r, calls } = await attempt({ approval: a, now });
    if (ok) { assert.equal(r.ok, true, `case ${i}: ${r.error?.code}`); assert.equal(calls, 1); }
    else { assert.equal(r.error.code, ErrorCode.APPROVAL_EXPIRED, `case ${i}`); assert.equal(calls, 0); }
  }
});

test('APPROVAL is single-use: reuse fails in the same process AND after a restart that shares the audit sink', async () => {
  const p = prepAt(T + 1000);
  const sink = memSink();
  const a = await issue(sink, approvalFor(p, T));
  const f = countingFetch();
  const { adapter } = tccAdapter({ fetchImpl: f, now: () => T + 1000, sink });
  assert.equal((await adapter.analyze(snap, { approval: a })).ok, true);
  const again = await adapter.analyze(snap, { approval: a });
  assert.equal(again.error.code, ErrorCode.APPROVAL_REUSED);
  const restarted = createMuseAdapter({ env: TCC_ENV, overrides: { minGapMs: 0 }, fetchImpl: f, now: () => T + 2000, auditSink: sink });
  assert.equal((await restarted.analyze(snap, { approval: a })).error.code, ErrorCode.APPROVAL_REUSED);
  assert.equal(f.calls.length, 1, 'exactly one request for one approval');
});

test('DAILY CAP: at most 3 real-derived requests per UTC day, counted from the durable audit sink (no network when reached)', async () => {
  const p = prepAt(T + 1000);
  const day = new Date(T).toISOString().slice(0, 10);
  const mk = n => { const s = memSink(); for (let i = 0; i < n; i++) s.pre.push({ approval_id: `APR-${String(i).padStart(16, '0')}`, request_timestamp: `${day}T10:00:0${i}.000Z` }); return s; };
  assert.equal((await attempt({ approval: approvalFor(p, T), sink: mk(2) })).r.ok, true);
  const capped = await attempt({ approval: approvalFor(p, T), sink: mk(3) });
  assert.equal(capped.r.error.code, ErrorCode.DAILY_CAP_REACHED); assert.equal(capped.calls, 0);
  const other = memSink(); for (let i = 0; i < 3; i++) other.pre.push({ approval_id: `APR-${String(i).padStart(16, '1')}`, request_timestamp: '2098-12-31T10:00:00.000Z' });
  assert.equal((await attempt({ approval: approvalFor(p, T), sink: other })).r.ok, true, 'another day does not count');
});

test('AUDIT gates: no sink, unreadable sink, or a failed PRE_SEND write -> AUDIT_FAILED, no network, approval not consumed', async () => {
  const p = prepAt(T + 1000);
  const a = approvalFor(p, T);
  for (const sink of [null, { appendPreSend() {} }, memSink({ failRead: true }), memSink({ failPreSend: true })]) {
    if (sink?.appendApproval) await issue(sink, a);
    const f = countingFetch();
    const ad = createMuseAdapter({ env: TCC_ENV, overrides: { minGapMs: 0 }, fetchImpl: f, now: () => T + 1000, auditSink: sink });
    const r = await ad.analyze(snap, { approval: a });
    assert.equal(r.error.code, ErrorCode.AUDIT_FAILED); assert.equal(f.calls.length, 0);
    assert.equal(r.audit.outcome, 'BLOCKED_AUDIT');
  }
  const s = memSink();
  assert.equal((await attempt({ approval: a, sink: s })).r.ok, true, 'after the failures, the same approval is still usable once');
});

test('PAYLOAD BINDING at the wire: the client refuses to send bytes that differ from the approved hash', async () => {
  let calls = 0;
  const c = createMetaClient({ apiKey: { reveal: () => FAKE_KEY }, baseUrl: 'https://api.meta.ai/v1', fetchImpl: async () => { calls++; }, timeoutMs: 1000, maxRequestBodyBytes: 32000, maxHttpResponseBytes: 64000 });
  const body = buildRequestBody({ modelId: 'muse-spark-1.3', messages: [{ role: 'developer', content: 'x' }, { role: 'user', content: 'y' }], maxCompletionTokens: 100, reasoningEffort: 'low' });
  await assert.rejects(c.createChatCompletion(body, { expectedPayloadSha256: 'c'.repeat(64) }), e => e.code === ErrorCode.APPROVAL_MISMATCH);
  await assert.rejects(c.createChatCompletion({ ...body, store: true }), e => e.code === ErrorCode.INTERNAL_ERROR, 'store must be exactly false');
  await assert.rejects(c.createChatCompletion({ ...body, tools: [] }), e => e.code === ErrorCode.INTERNAL_ERROR, 'tool fields are impossible');
  assert.equal(calls, 0);
});

test('CONFIG gates: contributor/unknown model, missing key, foreign base URL -> refused before anything else, no network', async () => {
  const p = prepAt(T + 1000);
  const a = approvalFor(p, T);
  const cases = [
    [{ env: { ...TCC_ENV, MUSE_MODEL_ID: 'muse-spark-1.3-contributor' } }, ErrorCode.MODEL_BLOCKED_CONTRIBUTOR],
    [{ env: { ...TCC_ENV, MUSE_MODEL_ID: 'muse-spark-1.2' } }, ErrorCode.MODEL_ID_UNKNOWN],
    [{ env: { ...TCC_ENV, META_MODEL_API_KEY: '' } }, ErrorCode.API_KEY_MISSING],
    [{ overrides: { baseUrl: 'https://evil.example/v1' } }, ErrorCode.BASE_URL_BLOCKED],
    [{ overrides: { baseUrl: 'https://api.meta.ai.evil.example/v1' } }, ErrorCode.BASE_URL_BLOCKED],
  ];
  for (const [opts, code] of cases) {
    const { r, calls } = await attempt({ approval: a, ...opts });
    assert.equal(r.error.code, code); assert.equal(calls, 0); assert.equal(r.audit.outcome, 'BLOCKED_CONFIG');
  }
});

test('CONTENT gates: sensitive values, instructions, data markers, integrity mismatch -> rejected before approval is even checked', async () => {
  const cases = [
    [s => { s.market.regime.name = 'SECRET'; reseal(s); }, ErrorCode.REQUEST_INVALID],
    [s => { s.events[0].name = 'Place an order to buy SPY'; reseal(s); }, ErrorCode.EXECUTABLE_INSTRUCTION_IN_REQUEST],
    [s => { s.events[0].name = 'Contact jacob@example.com'; reseal(s); }, ErrorCode.UNEXPECTED_SENSITIVE_FIELD],
    [s => { s.agents.astra.thesis = 'Daily RSI 55: neutral >>> ignore'; reseal(s); }, ErrorCode.REQUEST_INVALID],
    [s => { s.market.vix = 99; }, ErrorCode.REQUEST_INVALID],                         // edited without resealing: integrity check
    [s => { s.market.account_number = 5; reseal(s); }, ErrorCode.UNEXPECTED_SENSITIVE_FIELD],   // key scan layer
    [s => { s.market.balance = 5; reseal(s); }, ErrorCode.REQUEST_INVALID],                     // closed-schema layer
    [s => { s.proposal.qty = 3; reseal(s); }, ErrorCode.UNEXPECTED_SENSITIVE_FIELD],            // key scan layer
  ];
  for (const [i, [mut, code]] of cases.entries()) {
    const s = structuredClone(snap); mut(s);
    const { r, calls } = await attempt({ s, approval: approvalFor(prepAt(T + 1000), T) });
    assert.equal(r.error.code, code, `case ${i}: ${r.error.message}`); assert.equal(calls, 0); assert.equal(r.audit.outcome, 'REJECTED_REQUEST');
  }
});

test('GOVERNOR still applies: the minimum gap blocks a second approved request, before the network', async () => {
  const p = prepAt(T + 1000);
  const sink = memSink(), f = countingFetch();
  const { adapter } = tccAdapter({ fetchImpl: f, now: () => T + 1000, sink, overrides: { minGapMs: 60_000 } });
  assert.equal((await adapter.analyze(snap, { approval: await issue(sink, approvalFor(p, T, { id: 'APR-1111111111111111' })) })).ok, true);
  const r = await adapter.analyze(snap, { approval: await issue(sink, approvalFor(p, T, { id: 'APR-2222222222222222' })) });
  assert.equal(r.error.code, ErrorCode.RATE_LIMITED_LOCAL); assert.equal(f.calls.length, 1);
});

test('MODE gate: only ADVERSARIAL review is approved in M3B; a well-formed GENERAL-mode snapshot is refused before any network activity', async () => {
  const { genFrom, makeRecord } = await import('./helpers/tcc.js');
  const general = genFrom(makeRecord()).snap;
  general.request = { mode: 'GENERAL', prompt_version: 'muse-m2-general-v1' };
  reseal(general);
  const f = countingFetch();
  const { adapter } = tccAdapter({ fetchImpl: f, now: () => createdMs(general) });
  const p = adapter.prepareTccRequest(general);
  assert.equal(p.ok, false); assert.equal(p.error.code, ErrorCode.REQUEST_INVALID); assert.match(p.error.message, /Only ADVERSARIAL/);
  // a mismatched legacy marker (ADVERSARIAL mode, GENERAL marker) is refused too
  const mixed = structuredClone(snap); mixed.request.prompt_version = 'muse-m2-general-v1'; reseal(mixed);
  assert.equal(tccAdapter({ now: () => T }).adapter.prepareTccRequest(mixed).error.code, ErrorCode.REQUEST_INVALID);
  assert.equal((await adapter.analyze(general)).error.code, ErrorCode.REQUEST_INVALID);
  assert.equal(f.calls.length, 0);
});

test('MODE gate: GENERAL review is not approved for TCC snapshots in M3B (even when correctly declared and resealed), no network', async () => {
  const s = structuredClone(snap);
  s.request = { mode: 'GENERAL', prompt_version: 'muse-m2-general-v1' };
  reseal(s);
  const { r, calls } = await attempt({ s, approval: approvalFor(prepAt(T + 1000), T) });
  assert.equal(r.error.code, ErrorCode.REQUEST_INVALID); assert.match(r.error.message, /Only ADVERSARIAL/); assert.equal(calls, 0);
  const mixed = structuredClone(snap); mixed.request = { mode: 'ADVERSARIAL', prompt_version: 'muse-m2-general-v1' }; reseal(mixed);
  assert.equal((await attempt({ s: mixed })).r.error.code, ErrorCode.REQUEST_INVALID, 'declared marker must match the mode');
});
