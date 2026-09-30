import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { AuditLog, Secret, redactText, scrub, ErrorCode, buildAuditRecord } from '../src/index.js';
import { snapshot, validResponse, recordingFetch, jsonResponse, completionPayload, newAdapter, FAKE_KEY, ENV_OK } from './helpers/fixtures.js';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

test('TEST 15: a successful call creates a complete audit record', async () => {
  const log = new AuditLog();
  const { adapter } = newAdapter({ fetchImpl: recordingFetch(), auditLog: log });
  const r = await adapter.analyze(snapshot());
  assert.equal(log.size, 1);
  const a = r.audit;
  assert.match(a.audit_id, /^AUD-\d{14}-[0-9a-f]{8}$/);
  assert.match(a.request_timestamp, ISO);
  assert.match(a.response_timestamp, ISO);
  assert.equal(typeof a.latency_ms, 'number');
  assert.ok(a.latency_ms >= 0);
  assert.equal(a.snapshot_id, 'SYN-FIXTURE-0001');
  assert.match(a.snapshot_hash, /^[0-9a-f]{64}$/);
  assert.match(a.adapter_version, /^muse-adapter-m2-/);
  assert.equal(a.data_origin, 'SYNTHETIC_TEST_FIXTURE');
  assert.equal(a.provider, 'Meta');
  assert.equal(a.api, 'Meta Model API');
  assert.equal(a.tier, 'STANDARD');
  assert.equal(a.model_id_configured, 'muse-spark-1.3');
  assert.equal(a.model_id_returned, 'muse-spark-1.3');
  assert.equal(a.prompt_version, 'muse-m2-adversarial-v1');
  assert.match(a.prompt_sha256, /^[0-9a-f]{64}$/);
  assert.equal(a.mode, 'ADVERSARIAL');
  assert.equal(a.outcome, 'ACCEPTED');
  assert.deepEqual(a.validation_result, { request_valid: true, response_valid: true, forbidden_keys_found: [], unsupported_claims_removed: 0, external_sources_dropped: 0, stale_data_flag: false });
  assert.equal(a.failure_code, null);
  assert.equal(a.attempts, 1);
  assert.deepEqual(a.token_usage, { prompt_tokens: 2500, completion_tokens: 800, cached_tokens: null });
  assert.equal(typeof a.estimated_cost_usd, 'number');
  assert.deepEqual(a.tools_enabled, []);
  assert.match(a.response_hash, /^[0-9a-f]{64}$/);
});

test('TEST 15b: every failure class also creates an audit record with its code and reason', async () => {
  const log = new AuditLog();
  const cases = [
    [{ env: { MUSE_MODEL_ID: 'muse-spark-1.3' } }, snapshot(), ErrorCode.API_KEY_MISSING],
    [{ overrides: { modelId: 'muse-spark-1.3-contributor' } }, snapshot(), ErrorCode.MODEL_BLOCKED_CONTRIBUTOR],
    [{}, { bad: true }, ErrorCode.REAL_DATA_REFUSED],
    [{ fetchImpl: async () => jsonResponse({}, 500) }, snapshot(), ErrorCode.SERVICE_UNAVAILABLE],
  ];
  for (const [opts, snap, code] of cases) {
    const { adapter } = newAdapter({ fetchImpl: recordingFetch(), auditLog: log, overrides: { retries: 0, ...(opts.overrides ?? {}) }, ...opts });
    const r = await adapter.analyze(snap);
    assert.equal(r.audit.failure_code, code);
    assert.ok(r.audit.failure_reason.length > 0);
    assert.notEqual(r.audit.outcome, 'ACCEPTED');
  }
  assert.equal(log.size, cases.length, 'exactly one record per call');
});

test('audit records hold only hashes and metadata: no snapshot content, no raw model text, no credential', async () => {
  const log = new AuditLog();
  const { adapter } = newAdapter({ fetchImpl: recordingFetch(), auditLog: log });
  await adapter.analyze(snapshot());
  const dump = log.toJsonLines();
  for (const forbidden of [FAKE_KEY, 'SYNTHETIC RANGE', 'SYNTHETIC CPI RELEASE', 'Synthetic uptrend', 'range-bound tape', 'thesis_challenges', 'Authorization', 'Bearer']) {
    assert.ok(!dump.includes(forbidden), `audit must not contain: ${forbidden}`);
  }
  const keys = Object.keys(JSON.parse(dump));
  for (const k of keys) assert.ok(!/(key|secret|password|authorization|account|order|broker)/i.test(k), `suspicious audit field: ${k}`);
});

test('the audit log is append-only and its records are immutable', async () => {
  const log = new AuditLog();
  const { adapter } = newAdapter({ fetchImpl: recordingFetch(), auditLog: log });
  const r = await adapter.analyze(snapshot());
  assert.ok(Object.isFrozen(r.audit) && Object.isFrozen(r.audit.validation_result) && Object.isFrozen(r.audit.tools_enabled));
  assert.throws(() => { r.audit.outcome = 'TAMPERED'; }, TypeError);
  assert.throws(() => { r.audit.validation_result.request_valid = false; }, TypeError);
  const snapshotOfLog = log.records();
  assert.throws(() => snapshotOfLog.push({}), TypeError);
  assert.equal(log.size, 1);
  assert.equal(typeof log.remove, 'undefined');
  assert.equal(typeof log.clear, 'undefined');
  assert.equal(typeof log.update, 'undefined');
});

test('TEST 16: the Secret wrapper never reveals its value through string, JSON, inspect or template conversion', () => {
  const s = new Secret(FAKE_KEY);
  assert.equal(String(s), '[REDACTED]');
  assert.equal(`${s}`, '[REDACTED]');
  assert.equal(JSON.stringify({ key: s }), '{"key":"[REDACTED]"}');
  assert.equal(inspect(s), '[REDACTED]');
  assert.equal(inspect({ nested: { s } }, { depth: 5 }).includes(FAKE_KEY), false);
  assert.equal(s.reveal(), FAKE_KEY);
});

test('TEST 16b: redaction removes the configured key (even with regex characters), bearer tokens, Meta key format and assignments', () => {
  const weird = 'FAKE|123|$ECRET.KEY+(NOT)[REAL]';
  const out = redactText(`oops ${weird} and Bearer abcdef123456 and LLM|999|FAKE_FORMAT_EXAMPLE_ONLY and api_key=abc123def and token: xyz98765`, [weird]);
  for (const leaked of [weird, 'abcdef123456', 'LLM|999|FAKE_FORMAT_EXAMPLE_ONLY', 'abc123def', 'xyz98765']) assert.ok(!out.includes(leaked), leaked);
  const deep = scrub({ apiKey: 'a', nested: { authorization: 'b', list: [`Bearer ${'q'.repeat(12)}`], token_usage: { prompt_tokens: 5 } } }, []);
  assert.equal(deep.apiKey, '[REDACTED]');
  assert.equal(deep.nested.authorization, '[REDACTED]');
  assert.ok(!JSON.stringify(deep).includes('qqqqqqqqqqqq'));
  assert.deepEqual(deep.nested.token_usage, { prompt_tokens: 5 }, 'usage counters are not credentials');
  const cyclic = { a: 1 }; cyclic.self = cyclic;
  assert.doesNotThrow(() => scrub(cyclic, []));
});

test('TEST 16c: no output channel leaks the credential across success and every failure mode, and nothing is written to the console', async () => {
  const captured = [];
  const orig = {};
  for (const m of ['log', 'info', 'warn', 'error', 'debug']) { orig[m] = console[m]; console[m] = (...a) => captured.push(a.map(String).join(' ')); }
  const outputs = [];
  try {
    const scenarios = [
      recordingFetch(),
      recordingFetch(() => jsonResponse({ error: { message: `key ${FAKE_KEY} rejected`, type: 'authentication_error', code: 'invalid_api_key' } }, 401)),
      recordingFetch(() => jsonResponse({ error: { message: `echo ${FAKE_KEY}`, type: 'server_error', code: null } }, 500)),
      recordingFetch(() => jsonResponse(completionPayload({ ...validResponse(), market_assessment: { summary: `leak Bearer ${FAKE_KEY}`, scenarios: [], limits: 'x' } }))),
      async () => { throw new Error(`network down ${FAKE_KEY}`); },
    ];
    for (const fetchImpl of scenarios) {
      const { adapter } = newAdapter({ fetchImpl, overrides: { retries: 0 } });
      outputs.push(await adapter.analyze(snapshot()), adapter.describe(), adapter.auditLog.records());
    }
    const { adapter: noKey } = newAdapter({ fetchImpl: recordingFetch(), env: { MUSE_MODEL_ID: 'muse-spark-1.3' } });
    outputs.push(await noKey.analyze(snapshot()));
  } finally { for (const m of Object.keys(orig)) console[m] = orig[m]; }
  assert.ok(!JSON.stringify(outputs).includes(FAKE_KEY), 'credential leaked in a result, error or audit record');
  assert.equal(captured.length, 0, 'the adapter must not write to the console');
  assert.ok(!inspect(outputs, { depth: 12 }).includes(FAKE_KEY));
});

test('an audit record can never claim a tool was enabled, and drops any field it does not know', () => {
  const rec = buildAuditRecord({ tools_enabled: ['web_search', 'place_order'], outcome: 'ACCEPTED', snapshot_id: 'SYN-FIXTURE-0001',
    api_key: 'FAKE_TEST_KEY_NOT_A_CREDENTIAL', raw_response: 'full model text', account_number: '123456789', snapshot: { secret: 1 } });
  assert.deepEqual(rec.tools_enabled, []);
  for (const k of ['api_key', 'raw_response', 'account_number', 'snapshot']) assert.ok(!(k in rec), `${k} must be dropped`);
  assert.ok(!JSON.stringify(rec).includes('FAKE_TEST_KEY_NOT_A_CREDENTIAL'));
  assert.ok(!JSON.stringify(rec).includes('123456789'));
});
