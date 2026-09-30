import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode } from '../src/index.js';
import { snapshot, validResponse, completionPayload, recordingFetch, jsonResponse, newAdapter, fakeClock } from './helpers/fixtures.js';

const other = n => { const s = snapshot(); s.snapshot_id = `SYN-FIXTURE-${String(n).padStart(4, '0')}`; return s; };
// Malformed CONTENT from an otherwise well-formed envelope. `model` is a required response field in Meta's schema, so it is present here.
const badBody = () => jsonResponse({ model: 'muse-spark-1.3', choices: [{ message: { content: 'not json' }, finish_reason: 'stop' }] });

test('identical requests are served from cache: no second API call, audit marks CACHE_HIT with its age', async () => {
  const fetchImpl = recordingFetch();
  const { adapter, clock } = newAdapter({ fetchImpl, overrides: { minGapMs: 60000 } });
  const a = await adapter.analyze(snapshot());
  clock.advance(120000);
  const b = await adapter.analyze(snapshot());
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(a.ok && b.ok, true);
  assert.equal(b.audit.outcome, 'CACHE_HIT');
  assert.equal(b.audit.cache_hit, true);
  assert.equal(b.audit.cache_age_ms, 120000);
  assert.equal(b.audit.attempts, 0);
  assert.deepEqual(b.result.cache, { hit: true, age_ms: 120000 });
  assert.equal(b.result.market_assessment.summary, a.result.market_assessment.summary);
});

test('a different snapshot, mode or expired cache entry makes a new call', async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(completionPayload({ ...validResponse(), snapshot_id: 'SYN-FIXTURE-0002' })));
  const { adapter, clock } = newAdapter({ fetchImpl });
  assert.equal((await adapter.analyze(other(2))).ok, true);
  assert.equal((await adapter.analyze(other(2))).audit.outcome, 'CACHE_HIT');
  clock.advance(16 * 60 * 1000);                                   // past the 15 minute TTL
  assert.equal((await adapter.analyze(other(2))).audit.outcome, 'ACCEPTED');
  assert.equal(fetchImpl.calls.length, 2);
});

test('minimum gap between real calls is enforced locally', async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(completionPayload({ ...validResponse(), snapshot_id: 'SYN-FIXTURE-0002' })));
  const { adapter, clock } = newAdapter({ fetchImpl, overrides: { minGapMs: 60000 } });
  const s1 = other(2), s2 = other(3); const r2s = { ...validResponse(), snapshot_id: 'SYN-FIXTURE-0003' };
  assert.equal((await adapter.analyze(s1)).ok, true);
  const blocked = await adapter.analyze(s2);
  assert.equal(blocked.error.code, ErrorCode.RATE_LIMITED_LOCAL);
  assert.equal(blocked.audit.outcome, 'THROTTLED');
  assert.ok(blocked.error.retry_after_ms > 0 && blocked.error.retry_after_ms <= 60000);
  assert.equal(fetchImpl.calls.length, 1);
  clock.advance(60000);
  // the fake API answers with snapshot 0002, so the mismatch is rejected: proof that the call really was allowed through
  assert.equal((await adapter.analyze(s2)).error.code, ErrorCode.RESPONSE_SCHEMA_INVALID);
  assert.equal(fetchImpl.calls.length, 2);
  void r2s;
});

test('daily call cap, with rollover at UTC midnight', async () => {
  let n = 0;
  const fetchImpl = recordingFetch(() => { n += 1; return jsonResponse(completionPayload({ ...validResponse(), snapshot_id: `SYN-FIXTURE-${String(n + 1).padStart(4, '0')}` })); });
  const { adapter, clock } = newAdapter({ fetchImpl, overrides: { dailyCallCap: 2 }, clock: fakeClock(Date.parse('2026-01-05T15:00:00Z')) });
  assert.equal((await adapter.analyze(other(2))).ok, true);
  assert.equal((await adapter.analyze(other(3))).ok, true);
  const capped = await adapter.analyze(other(4));
  assert.equal(capped.error.code, ErrorCode.DAILY_CAP_REACHED);
  assert.equal(fetchImpl.calls.length, 2);
  clock.set(Date.parse('2026-01-06T00:00:01Z'));
  assert.equal((await adapter.analyze(other(4))).ok, true);
});

test('circuit breaker opens after repeated failures, blocks calls, and resets after its cooldown', async () => {
  let mode = 'bad';
  const fetchImpl = recordingFetch(() => (mode === 'bad' ? badBody() : jsonResponse(completionPayload({ ...validResponse(), snapshot_id: 'SYN-FIXTURE-0005' }))));
  const { adapter, clock } = newAdapter({ fetchImpl, overrides: { breakerFailures: 3, breakerCooldownMs: 900000 } });
  for (let i = 2; i <= 4; i++) assert.equal((await adapter.analyze(other(i))).error.code, ErrorCode.RESPONSE_MALFORMED);
  assert.equal(fetchImpl.calls.length, 3);
  const open = await adapter.analyze(other(5));
  assert.equal(open.error.code, ErrorCode.CIRCUIT_OPEN);
  assert.match(open.error.message, /paused/);
  assert.equal(fetchImpl.calls.length, 3, 'no calls while the breaker is open');
  clock.advance(900001);
  mode = 'good';
  assert.equal((await adapter.analyze(other(5))).ok, true);
});

test('a success resets the failure count so scattered failures do not open the breaker', async () => {
  const seq = ['bad', 'bad', 'good', 'bad', 'bad', 'good'];
  let i = 0;
  const fetchImpl = recordingFetch(() => { const k = seq[i++]; return k === 'bad' ? badBody() : jsonResponse(completionPayload({ ...validResponse(), snapshot_id: `SYN-FIXTURE-${String(i + 1).padStart(4, '0')}` })); });
  const { adapter } = newAdapter({ fetchImpl, overrides: { breakerFailures: 3 } });
  for (let n = 1; n <= 6; n++) {
    const r = await adapter.analyze(other(n + 1));
    assert.notEqual(r.error?.code, ErrorCode.CIRCUIT_OPEN, `call ${n}`);
  }
});

test('request-side rejections never count toward the breaker (no call was made)', async () => {
  const fetchImpl = recordingFetch();
  const { adapter } = newAdapter({ fetchImpl, overrides: { breakerFailures: 2 } });
  for (let i = 0; i < 5; i++) { const bad = snapshot(); bad.foo = 1; await adapter.analyze(bad); }
  assert.equal((await adapter.analyze(snapshot())).ok, true);
});

test('an optional daily spend ceiling stops further calls once reached', async () => {
  let n = 0;
  const fetchImpl = recordingFetch(() => { n += 1; return jsonResponse(completionPayload({ ...validResponse(), snapshot_id: `SYN-FIXTURE-${String(n + 1).padStart(4, '0')}` })); });
  const { adapter } = newAdapter({ fetchImpl, overrides: { dailyBudgetUsd: 0.005 } });   // one call costs about $0.0076 at the estimate rates
  const first = await adapter.analyze(other(2));
  assert.equal(first.ok, true);
  assert.ok(first.audit.estimated_cost_usd > 0.005);
  const second = await adapter.analyze(other(3));
  assert.equal(second.error.code, ErrorCode.BUDGET_EXCEEDED);
  assert.equal(fetchImpl.calls.length, 1);
});
