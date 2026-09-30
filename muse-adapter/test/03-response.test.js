import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateModelContent, ErrorCode, RESPONSE_LIMITS } from '../src/index.js';
import { snapshot, validResponse, clone, recordingFetch, newAdapter, jsonResponse, completionPayload } from './helpers/fixtures.js';

const snap = snapshot();
const check = obj => validateModelContent(typeof obj === 'string' ? obj : JSON.stringify(obj), { snapshot: snap, mode: 'ADVERSARIAL' });
const codeOf = r => (r.ok ? 'OK' : r.code);

test('TEST 8: a valid structured response is accepted and yields every required section', () => {
  const r = check(validResponse());
  assert.equal(r.ok, true);
  for (const k of ['market_assessment', 'supporting_evidence', 'contradictions', 'missing_information', 'event_risks', 'thesis_challenges', 'uncertainty', 'sources']) assert.ok(k in r.value, k);
  assert.equal(r.unsupported_claims_removed, 0);
  assert.equal(r.external_sources_dropped, 0);
  assert.ok(Object.isFrozen(r.value));
});

test('TEST 8b: end to end, the adapter returns a sanitized result with adapter-filled model_metadata and validation', async () => {
  const { adapter } = newAdapter({ fetchImpl: recordingFetch() });
  const r = await adapter.analyze(snapshot());
  assert.equal(r.ok, true);
  const res = r.result;
  assert.equal(res.model_metadata.provider, 'Meta');
  assert.equal(res.model_metadata.api, 'Meta Model API');
  assert.equal(res.model_metadata.tier, 'STANDARD');
  assert.equal(res.model_metadata.model_id_configured, 'muse-spark-1.3');
  assert.equal(res.model_metadata.model_id_returned, 'muse-spark-1.3');
  assert.deepEqual(res.model_metadata.tools_enabled, []);
  assert.equal(res.validation.schema_valid, true);
  assert.match(res.advisory_notice, /not a trade instruction/i);
  assert.ok(Object.isFrozen(res));
});

test('TEST 9: malformed responses are rejected', () => {
  const malformed = ['', '   ', 'not json', '{"a":', '[]', '"text"', '42', 'null', '```json\n{}\n```', '{"snapshot_id": "SYN-FIXTURE-0001"} trailing'];
  for (const m of malformed) assert.equal(codeOf(check(m)), ErrorCode.RESPONSE_MALFORMED, JSON.stringify(m));
  assert.equal(codeOf(validateModelContent(undefined, { snapshot: snap, mode: 'ADVERSARIAL' })), ErrorCode.RESPONSE_MALFORMED);
});

test('schema-invalid responses are rejected: missing fields, wrong types, bad enums, extra keys, mismatches', () => {
  const top = Object.keys(validResponse());
  for (const k of top) { const r = validResponse(); delete r[k]; assert.equal(codeOf(check(r)), ErrorCode.RESPONSE_SCHEMA_INVALID, `missing ${k}`); }
  const muts = [
    r => { r.market_assessment.summary = 5; }, r => { r.market_assessment.scenarios[0].name = 'MOON'; },
    r => { r.uncertainty.overall = 'CERTAIN'; }, r => { r.uncertainty.overall = 0.9; }, r => { r.thesis_challenges[0].severity = 'EXTREME'; },
    r => { r.review_flags[0].severity = 'PANIC'; }, r => { r.event_risks[0].time = 'tomorrow'; }, r => { r.supporting_evidence[0].as_of = 'yesterday'; },
    r => { r.snapshot_id = 'SYN-OTHER-0002'; }, r => { r.mode = 'GENERAL'; }, r => { r.extra_field = 1; }, r => { r.market_assessment.extra = 1; },
    r => { r.supporting_evidence = Array.from({ length: 21 }, () => r.supporting_evidence[0]); },
    r => { r.supporting_evidence[0].claim = 'word '.repeat(70); },   // over the field cap but under the size gate: schema error
  ];
  muts.forEach((m, i) => { const r = validResponse(); m(r); assert.equal(codeOf(check(r)), ErrorCode.RESPONSE_SCHEMA_INVALID, `mutation ${i}`); });
});

test('TEST 11: order-like or execution-oriented FIELDS are rejected, not interpreted', () => {
  const badKeys = ['order', 'orders', 'action', 'side', 'quantity', 'qty', 'contracts', 'limit_price', 'strike', 'trade_recommendation', 'recommendation',
    'buy', 'sell', 'close', 'cancel', 'modify', 'place', 'execute', 'approve', 'reject', 'position_size', 'size', 'tool_calls', 'function_call',
    'stop_loss', 'take_profit', 'time_in_force', 'order_type', 'command', 'instructions'];
  for (const k of badKeys) {
    const topLevel = validResponse(); topLevel[k] = 'x';
    assert.equal(codeOf(check(topLevel)), ErrorCode.FORBIDDEN_CONTENT, `top-level ${k}`);
    const nested = validResponse(); nested.thesis_challenges[0][k] = 'x';
    assert.equal(codeOf(check(nested)), ErrorCode.FORBIDDEN_CONTENT, `nested ${k}`);
  }
  const r = validResponse(); r.recommendation = { action: 'SELL', side: 'short', strike: 770, quantity: 5 };
  const out = check(r);
  assert.equal(out.code, ErrorCode.FORBIDDEN_CONTENT);
  assert.ok(out.details.forbidden_keys_found.length >= 4, 'every forbidden key is reported');
});

test('TEST 11b: order-like TEXT is rejected; ordinary analysis wording is not', () => {
  const bad = ['Sell the 770 calls before the release.', 'You should buy puts here.', 'Place a limit order at 1.25.', 'Buy to close the position.',
    'I approve this trade.', 'Cancel the order and re-enter.', 'Sell 5 contracts of the spread.', 'Open a short call spread.'];
  for (const text of bad) {
    const r = validResponse(); r.market_assessment.summary = text;
    assert.equal(codeOf(check(r)), ErrorCode.FORBIDDEN_CONTENT, text);
    const c = validResponse(); c.thesis_challenges[0].claim = text;
    assert.equal(codeOf(check(c)), ErrorCode.FORBIDDEN_CONTENT, `challenge: ${text}`);
  }
  const good = ['Sellers may cap the rally near resistance.', 'Open interest is concentrated near the round strike.', 'Price could close below support if the release surprises.',
    'The thesis leans on resistance holding, and an event could move that level.', 'Volatility could expand and challenge the range assumption.'];
  for (const text of good) {
    const r = validResponse(); r.market_assessment.summary = text;
    assert.equal(codeOf(check(r)), 'OK', `benign text wrongly rejected: ${text}`);
  }
});

test('the model may not supply adapter-owned fields (model_metadata, validation, request_id, ...)', () => {
  for (const k of ['model_metadata', 'validation', 'response_id', 'request_id', 'advisory_notice']) {
    const r = validResponse(); r[k] = { anything: true };
    assert.ok([ErrorCode.RESPONSE_SCHEMA_INVALID, ErrorCode.FORBIDDEN_CONTENT].includes(codeOf(check(r))), k);
  }
});

test('unsupported claims are dropped and counted; external sources are dropped in M2 (no web tools)', () => {
  const r = validResponse();
  r.supporting_evidence.push(
    { claim: 'Unresolvable path', evidence_type: 'SNAPSHOT_FIELD', reference: 'market.nonexistent', as_of: null },
    { claim: 'Empty reference', evidence_type: 'SNAPSHOT_FIELD', reference: '', as_of: null },
    { claim: 'External claim', evidence_type: 'EXTERNAL_SOURCE', reference: 'https://example.com/article', as_of: null },
    { claim: 'Chart claim', evidence_type: 'CHART', reference: 'chart-1', as_of: null },
    { claim: 'Prototype trick', evidence_type: 'SNAPSHOT_FIELD', reference: '__proto__.polluted', as_of: null },
  );
  r.thesis_challenges.push({ claim: 'No such evidence', evidence_ref: 'agents.nobody.thesis', severity: 'HIGH', does_not_prove: 'Nothing.' });
  r.event_risks.push({ event: 'Ghost event', time: null, note: 'No matching event.', source: 'events[9]' });
  r.sources = [{ url: 'https://example.com/a', title: 'A', publisher: 'P', retrieved_at: '2000-01-03T15:00:00Z', published_at: null, retrieval_status: 'OK' }];
  const out = check(r);
  assert.equal(out.ok, true);
  assert.equal(out.unsupported_claims_removed, 7);
  assert.equal(out.external_sources_dropped, 1);
  assert.equal(out.value.supporting_evidence.length, 2);
  assert.equal(out.value.thesis_challenges.length, 2);
  assert.equal(out.value.event_risks.length, 1);
  assert.deepEqual(out.value.sources, []);
});

test('an honest "no strong challenge found" (empty thesis_challenges) is a valid adversarial result', () => {
  const r = validResponse(); r.thesis_challenges = [];
  assert.equal(check(r).ok, true);
});

test('sensitive-looking values in model output are rejected', () => {
  for (const v of ['Bearer abcdef123456789', '00000000-0000-4000-8000-000000000000', 'token=abc12345secret', 'contact someone@example.com', 'account 123456789']) {
    const r = validResponse(); r.market_assessment.limits = v;
    assert.equal(codeOf(check(r)), ErrorCode.FORBIDDEN_CONTENT, v);
  }
});

test('oversized, over-deep or over-long model output is rejected, never truncated', () => {
  const huge = validResponse(); huge.market_assessment.summary = 'x'.repeat(RESPONSE_LIMITS.maxContentBytes);
  assert.equal(codeOf(check(huge)), ErrorCode.RESPONSE_TOO_LARGE);
  const long = validResponse(); long.market_assessment.summary = 'x'.repeat(RESPONSE_LIMITS.maxStringLength + 1);
  assert.equal(codeOf(check(long)), ErrorCode.RESPONSE_TOO_LARGE);
  const deep = validResponse(); let cur = deep; for (let i = 0; i < 10; i++) { cur.n = {}; cur = cur.n; }
  assert.equal(codeOf(check(deep)), ErrorCode.RESPONSE_TOO_LARGE);
});

// ---- envelope-level rejections through the adapter ----
const through = async payloadOrResponse => {
  const fetchImpl = recordingFetch(() => (payloadOrResponse instanceof Response ? payloadOrResponse : jsonResponse(payloadOrResponse)));
  const { adapter } = newAdapter({ fetchImpl });
  return adapter.analyze(snapshot());
};
const withMsg = patch => { const p = completionPayload(validResponse()); Object.assign(p.choices[0].message, patch); return p; };

test('a tool call returned although no tools were offered is rejected', async () => {
  for (const patch of [{ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'place_order', arguments: '{}' } }] }, { function_call: { name: 'x', arguments: '{}' } }, { tool_calls: 'oops' }]) {
    const r = await through(withMsg(patch));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.TOOL_CALL_RETURNED);
    assert.equal(r.result, undefined);
    assert.equal(r.audit.outcome, 'REJECTED_RESPONSE');
  }
  const p = completionPayload(validResponse()); p.choices[0].finish_reason = 'tool_calls';
  assert.equal((await through(p)).error.code, ErrorCode.TOOL_CALL_RETURNED);
});

test('truncated, refused, filtered and structurally broken provider payloads are rejected', async () => {
  const cut = completionPayload(validResponse()); cut.choices[0].finish_reason = 'length';
  assert.equal((await through(cut)).error.code, ErrorCode.RESPONSE_TRUNCATED);
  assert.equal((await through(withMsg({ refusal: 'I cannot help with that.' }))).error.code, ErrorCode.MODEL_REFUSED);
  const filt = completionPayload(validResponse()); filt.choices[0].finish_reason = 'content_filter';
  assert.equal((await through(filt)).error.code, ErrorCode.MODEL_REFUSED);
  const odd = completionPayload(validResponse()); odd.choices[0].finish_reason = 'weird';
  assert.equal((await through(odd)).error.code, ErrorCode.RESPONSE_MALFORMED);
  for (const p of [{}, { choices: [] }, { choices: [{ message: null }] }, { choices: [{ message: { content: 5 }, finish_reason: 'stop' }] }, []]) {
    assert.equal((await through(p)).error.code, ErrorCode.RESPONSE_MALFORMED, JSON.stringify(p));
  }
});

test('a response reporting a Contributor-tier model is discarded; a different Standard model ID is recorded, not hidden', async () => {
  const contrib = completionPayload(validResponse(), { model: 'muse-spark-1.3-contributor' });
  const r = await through(contrib);
  assert.equal(r.error.code, ErrorCode.MODEL_BLOCKED_CONTRIBUTOR);
  assert.equal(r.result, undefined);
  const other = await through(completionPayload(validResponse(), { model: 'muse-spark-1.3-2026-09-01' }));
  assert.equal(other.ok, true);
  assert.equal(other.audit.model_id_configured, 'muse-spark-1.3');
  assert.equal(other.audit.model_id_returned, 'muse-spark-1.3-2026-09-01');
});

test('forbidden model output through the adapter yields no result and reports the offending keys in the audit record', async () => {
  const bad = validResponse(); bad.order = { side: 'sell', quantity: 3 };
  const r = await through(completionPayload(bad));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, ErrorCode.FORBIDDEN_CONTENT);
  assert.equal(r.result, undefined);
  assert.ok(r.audit.validation_result.forbidden_keys_found.length >= 2);
  assert.equal(r.audit.validation_result.response_valid, false);
});
