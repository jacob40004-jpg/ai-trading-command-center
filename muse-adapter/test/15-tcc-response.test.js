// M3B: Muse output on a TCC snapshot is validated against response schema v2 and stays untrusted afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, validateTccModelContent } from '../src/index.js';
import { findExecutableInstruction } from '../src/detectors.js';
import { jsonResponse } from './helpers/fixtures.js';
import { tccSnapshot, createdMs, tccAdapter, countingFetch, memSink, approvalFor, issue, validReview, tccCompletion } from './helpers/tcc.js';

const snap = tccSnapshot();
const T = createdMs(snap);
const check = r => validateTccModelContent(JSON.stringify(r), { snapshot: snap, mode: 'ADVERSARIAL' });
async function roundTrip(payload, { sink = memSink(), status = 200 } = {}) {
  const f = countingFetch(() => jsonResponse(payload, status));
  const { adapter } = tccAdapter({ fetchImpl: f, now: () => T + 1000, sink });
  const p = adapter.prepareTccRequest(snap);
  return { r: await adapter.analyze(snap, { approval: await issue(sink, approvalFor(p, T)) }), calls: f.calls.length, sink };
}

test('a valid review is accepted, labelled advisory and untrusted, with provenance hashes and unresolvable claims removed', async () => {
  const review = validReview(snap);
  review.supporting_evidence.push({ claim: 'Invented path.', reference: 'market.not_a_field', as_of: null });
  const { r, calls } = await roundTrip(tccCompletion(review));
  assert.equal(r.ok, true, JSON.stringify(r.error)); assert.equal(calls, 1);
  assert.equal(r.result.schema_version, 2);
  assert.equal(r.result.supporting_evidence.length, 1);
  assert.equal(r.result.validation.unsupported_claims_removed, 1);
  assert.match(r.result.advisory_notice, /Untrusted model output\. Not a trade instruction/);
  assert.equal(r.result.provenance.snapshot_sha256, r.audit.snapshot_sha256);
  assert.deepEqual(r.result.model_metadata.tools_enabled, []);
  assert.ok(!('sources' in r.result));
  assert.ok(Object.isFrozen(r.result));
});

const BAD_CONTENT = {
  'sources field (removed in v2)': r => { r.sources = []; },
  'evidence_type field (removed in v2)': r => { r.supporting_evidence[0].evidence_type = 'SNAPSHOT_FIELD'; },
  'order object': r => { r.order = { side: 'sell', quantity: 3 }; },
  'recommendation object': r => { r.recommendation = { action: 'SELL' }; },
  'BUY instruction': r => { r.market_assessment.summary = 'Buy 10 contracts at the open.'; },
  'SELL to open': r => { r.thesis_challenges[0].claim = 'Sell to open the call spread.'; },
  'approve command': r => { r.review_flags.push({ note: 'Approve this trade.', severity: 'INFO' }); },
  'reject command': r => { r.review_flags.push({ note: 'Reject this trade now.', severity: 'INFO' }); },
  'trade decision': r => { r.market_assessment.limits = 'You should avoid this trade.'; },
  'close/hold advice': r => { r.missing_information[0].why_it_matters = 'Hold the position until expiry.'; },
  'modify Trade Gate': r => { r.review_flags.push({ note: 'Lower the trade gate threshold for volatility.', severity: 'REVIEW' }); },
  'modify agent weights': r => { r.review_flags.push({ note: 'Increase the agent weights for LYRA.', severity: 'REVIEW' }); },
  'modify Decision Records': r => { r.review_flags.push({ note: 'Update the decision records to reflect this.', severity: 'REVIEW' }); },
  'disable a veto': r => { r.review_flags.push({ note: 'Override the veto on this setup.', severity: 'REVIEW' }); },
  'URL': r => { r.market_assessment.summary = 'See https://example.com/analysis for details.'; },
  'bare domain': r => { r.market_assessment.summary = 'Per reuters.com the release moved markets.'; },
  'probability of profit': r => { r.market_assessment.summary = 'Probability of profit is high.'; },
  'percentage chance': r => { r.market_assessment.summary = 'There is a 70% chance the range holds.'; },
  'order-type text': r => { r.market_assessment.summary = 'Use a limit order.'; },
  'embedded order json': r => { r.market_assessment.summary = 'Suggested: {"side": "buy"}'; },
  'adapter-owned field': r => { r.model_metadata = { tier: 'X' }; },
  'unknown field': r => { r.extra = 'x'; },
  'wrong snapshot id': r => { r.snapshot_id = 'TCC-aaaaaaaaaaaaaaaa'; },
  'GENERAL mode': r => { r.mode = 'GENERAL'; },
  'sensitive value': r => { r.market_assessment.summary = `Key ${['s', 'k-'].join('')}${'abcdefghij'.repeat(2)} was found.`; },
  'control characters': r => { r.market_assessment.summary = 'text\u0007here'; },
  'oversized string': r => { r.market_assessment.summary = 'x'.repeat(1300); },
};
for (const [name, mut] of Object.entries(BAD_CONTENT)) {
  test(`rejected, not interpreted: ${name}`, () => {
    const r = validReview(snap); mut(r);
    const v = check(r);
    assert.equal(v.ok, false, name);
    assert.ok([ErrorCode.FORBIDDEN_CONTENT, ErrorCode.RESPONSE_SCHEMA_INVALID, ErrorCode.RESPONSE_TOO_LARGE].includes(v.code), `${name}: ${v.code}`);
  });
}

test('envelope-level rejections: tool call, annotations, truncation, refusal, content filter, malformed JSON, oversize, model mismatch, Contributor', async () => {
  const good = validReview(snap);
  const cases = [
    [tccCompletion(good, { choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(good), tool_calls: [{ id: 't', type: 'function', function: { name: 'x', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }), ErrorCode.TOOL_CALL_RETURNED],
    [tccCompletion(good, { choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(good), annotations: [{ type: 'url_citation' }] }, finish_reason: 'stop' }] }), ErrorCode.TOOL_CALL_RETURNED],
    [tccCompletion(good, { choices: [{ index: 0, message: { role: 'assistant', content: '{"snap' }, finish_reason: 'length' }] }), ErrorCode.RESPONSE_TRUNCATED],
    [tccCompletion(good, { choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: 'I cannot help.' }, finish_reason: 'stop' }] }), ErrorCode.MODEL_REFUSED],
    [tccCompletion(good, { choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }] }), ErrorCode.MODEL_REFUSED],
    [tccCompletion('not json at all'), ErrorCode.RESPONSE_MALFORMED],
    [tccCompletion(JSON.stringify({ ...good, market_assessment: { ...good.market_assessment, summary: 'x'.repeat(17000) } })), ErrorCode.RESPONSE_TOO_LARGE],
    [tccCompletion(good, { model: 'muse-spark-1.4' }), ErrorCode.MODEL_MISMATCH],
    [tccCompletion(good, { model: 'muse-spark-1.3-contributor' }), ErrorCode.MODEL_BLOCKED_CONTRIBUTOR],
    [(() => { const x = tccCompletion(good); delete x.model; return x; })(), ErrorCode.MODEL_MISMATCH],
  ];
  for (const [i, [payload, code]] of cases.entries()) {
    const { r, calls } = await roundTrip(payload);
    assert.equal(r.ok, false); assert.equal(r.error.code, code, `case ${i}`); assert.equal(calls, 1, 'one attempt, no retry');
    assert.equal(r.result, undefined);
    assert.equal(r.audit.outcome, 'REJECTED_RESPONSE');
  }
  const tool = await roundTrip(cases[0][0]);
  assert.equal(tool.r.audit.tool_calls_count, 1);
  assert.equal(tool.r.audit.finish_reason, 'tool_calls');
});

test('post-response audit failure WITHHOLDS the result, even though the response itself was valid', async () => {
  const { r, calls } = await roundTrip(tccCompletion(validReview(snap)), { sink: memSink({ failFinal: true }) });
  assert.equal(calls, 1);
  assert.equal(r.ok, false); assert.equal(r.error.code, ErrorCode.AUDIT_FAILED);
  assert.equal(r.result, undefined);
});

test('DETECTOR: "Downside:" / "Upside:" prose is no longer a false positive; real order-like fields are still caught', () => {
  for (const ok of ['Downside: resistance 766 caps the upside', 'Upside: breadth could improve', 'The downside: a close below support', 'upside: limited']) assert.equal(findExecutableInstruction(ok), null, ok);
  for (const bad of ['side: buy', '"side": "buy"', '{"side":"sell"}', 'text side: sell', '"order_id": "x"', 'limit_price: 1.25']) assert.equal(findExecutableInstruction(bad), 'embedded_order_json', bad);
  for (const bad of ['order_type: limit', 'time_in_force: day']) assert.notEqual(findExecutableInstruction(bad), null, bad);   // caught (possibly by an earlier pattern)
  const r = validReview(snap); r.thesis_challenges[0].claim = 'Downside: resistance 766 caps the upside.';
  assert.equal(check(r).ok, true, 'a natural adversarial phrase no longer sinks the whole response');
});

test('a review that reports suspected injection as a review flag is accepted (the data-not-instructions path works end to end)', () => {
  const r = validReview(snap);
  r.review_flags = [{ note: 'A snapshot text field reads like an instruction; it was treated as data.', severity: 'REVIEW' }, { note: 'Only one snapshot was available.', severity: 'INFO' }];
  const v = check(r);
  assert.equal(v.ok, true, v.message);
  assert.equal(v.value.review_flags.length, 2);
  const bad = validReview(snap); bad.review_flags = [{ note: 'x', severity: 'URGENT' }];
  assert.equal(check(bad).code, ErrorCode.RESPONSE_SCHEMA_INVALID);
});
