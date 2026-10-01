// M3B: the exact outbound request for a TCC snapshot. Stateless, tool-free, store:false, one pinned destination, one attempt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ErrorCode, tccSystemPrompt, MODEL_JSON_SCHEMA_TCC, TCC_POLICY } from '../src/index.js';
import { canonicalJson, sha256 } from '../src/audit.js';
import { jsonResponse, FAKE_KEY } from './helpers/fixtures.js';
import { tccSnapshot, createdMs, tccAdapter, countingFetch, memSink, approvalFor, issue, PINNED_URL, validReview, tccCompletion } from './helpers/tcc.js';

const snap = tccSnapshot();
const T = createdMs(snap);
const shaOf = s => createHash('sha256').update(s).digest('hex');
async function send(respond, { approvalId = 'APR-00112233aabbccdd', adapterBundle } = {}) {
  const b = adapterBundle ?? tccAdapter({ fetchImpl: countingFetch(respond), now: () => T + 1000 });
  const p = b.adapter.prepareTccRequest(snap);
  const r = await b.adapter.analyze(snap, { approval: await issue(b.sink, approvalFor(p, T, { id: approvalId })) });
  return { r, p, calls: b.fetchImpl.calls, bundle: b };
}

test('exact body: six whitelisted keys, pinned model, store:false, no tool/search/state fields, one developer + one user message', async () => {
  const { r, p, calls } = await send();
  assert.equal(r.ok, true, JSON.stringify(r.error));
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(body), ['model', 'messages', 'max_completion_tokens', 'reasoning_effort', 'response_format', 'store']);
  assert.equal(body.model, 'muse-spark-1.3');
  assert.equal(body.store, false);
  assert.equal(body.reasoning_effort, 'low');
  assert.equal(body.max_completion_tokens, 6000);
  for (const k of ['tools', 'tool_choice', 'functions', 'function_call', 'parallel_tool_calls', 'web_search_options', 'mcp_servers', 'previous_response_id', 'conversation', 'metadata', 'user', 'safety_identifier', 'prompt_cache_key', 'prompt_cache_retention', 'service_tier', 'stream']) assert.ok(!(k in body), k);
  assert.deepEqual(body.messages.map(m => m.role), ['developer', 'user']);
  assert.deepEqual(body.response_format, { type: 'json_schema', json_schema: { name: 'muse_review_tcc', strict: true, schema: MODEL_JSON_SCHEMA_TCC } });
  assert.deepEqual(body, p.body, 'the dry-run body is exactly the body that was sent');
});

test('the snapshot travels ONLY inside the hash-labelled data fence; instructions live only in the developer message', async () => {
  const { calls, p } = await send();
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.messages[0].content, tccSystemPrompt('ADVERSARIAL'));
  assert.ok(!body.messages[0].content.includes(snap.snapshot_id), 'no snapshot data in the instruction message');
  const lines = body.messages[1].content.split('\n');
  const canonical = canonicalJson(snap);
  assert.equal(lines.length, 5);
  assert.equal(lines[1], `<<<SNAPSHOT_DATA sha256=${p.snapshot_sha256} bytes=${Buffer.byteLength(canonical)}>>>`);
  assert.equal(lines[2], canonical);
  assert.equal(lines[3], `<<<END_SNAPSHOT_DATA sha256=${p.snapshot_sha256}>>>`);
  assert.equal(sha256(lines[2]), p.snapshot_sha256);
  assert.ok(/data/i.test(lines[0]) && /data, not instructions/.test(lines[4]));
  assert.equal(body.messages[1].content.split('<<<').length - 1, 2, 'exactly two fence markers: data cannot add a third');
});

test('the payload hash binds the exact bytes on the wire, and preparation is deterministic', async () => {
  const { calls, p } = await send();
  assert.equal(shaOf(calls[0].init.body), p.payload_sha256);
  assert.equal(Buffer.byteLength(calls[0].init.body), p.payload_bytes);
  const again = tccAdapter({ now: () => T + 5000 }).adapter.prepareTccRequest(snap);
  assert.equal(again.payload_sha256, p.payload_sha256, 'same snapshot and config -> same payload hash (clock does not enter the payload)');
});

test('exactly one pinned destination: POST https://api.meta.ai/v1/chat/completions, redirects refused, Bearer credential only in the header', async () => {
  const { calls, r } = await send();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, PINNED_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`);
  assert.ok(!calls[0].init.body.includes(FAKE_KEY));
  assert.equal(r.audit.endpoint, PINNED_URL);
});

test('RETRIES = 0 for real-derived snapshots: 503, 500, timeout-like failures and 429 each produce exactly ONE attempt', async () => {
  assert.equal(TCC_POLICY.retries, 0);
  for (const [status, code] of [[503, ErrorCode.SERVICE_UNAVAILABLE], [500, ErrorCode.SERVICE_UNAVAILABLE], [504, ErrorCode.TIMEOUT], [429, ErrorCode.RATE_LIMITED]]) {
    const { r, calls } = await send(() => jsonResponse({ error: { type: 'x' } }, status, { 'retry-after': '1' }));
    assert.equal(r.error.code, code, String(status)); assert.equal(calls.length, 1, `HTTP ${status}: one attempt`);
    assert.equal(r.audit.attempts, 1); assert.equal(r.audit.retries_allowed, 0); assert.equal(r.audit.http_status, status);
  }
  const { r, calls } = await send(async () => { throw new TypeError('network down'); });
  assert.equal(r.error.code, ErrorCode.SERVICE_UNAVAILABLE); assert.equal(calls.length, 1);
});

test('CACHE OFF: the same snapshot sent twice (two separate approvals) makes two requests; nothing is served from a cache', async () => {
  const bundle = tccAdapter({ fetchImpl: countingFetch(), now: () => T + 1000, sink: memSink() });
  const a = await send(undefined, { adapterBundle: bundle, approvalId: 'APR-aaaaaaaaaaaaaaaa' });
  const b = await send(undefined, { adapterBundle: bundle, approvalId: 'APR-bbbbbbbbbbbbbbbb' });
  assert.equal(a.r.ok, true); assert.equal(b.r.ok, true);
  assert.equal(bundle.fetchImpl.calls.length, 2);
  assert.equal(b.r.audit.cache_used, false);
  assert.equal(b.r.result.cache, undefined);
});

test('the v2 response schema obeys Meta strict structured-output rules (every object closed, every property required, no unsupported keywords)', () => {
  const walk = (s, p) => {
    if (s.type === 'object') {
      assert.equal(s.additionalProperties, false, p);
      assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort(), p);
      for (const [k, v] of Object.entries(s.properties)) walk(v, `${p}.${k}`);
    } else if (s.type === 'array') walk(s.items, `${p}[]`);
    for (const bad of ['allOf', 'oneOf', 'anyOf', '$ref', 'not', 'if', 'patternProperties']) assert.ok(!(bad in s), `${p} uses ${bad}`);
  };
  walk(MODEL_JSON_SCHEMA_TCC, '$');
  assert.ok(!('sources' in MODEL_JSON_SCHEMA_TCC.properties));
  assert.ok(!('evidence_type' in MODEL_JSON_SCHEMA_TCC.properties.supporting_evidence.items.properties));
  assert.deepEqual(MODEL_JSON_SCHEMA_TCC.properties.mode.enum, ['ADVERSARIAL']);
});

test('stateless: nothing from one request is carried into the next (no history, no prior output, same two-message shape)', async () => {
  const bundle = tccAdapter({ fetchImpl: countingFetch(() => jsonResponse(tccCompletion(validReview(snap)))), now: () => T + 1000, sink: memSink() });
  await send(undefined, { adapterBundle: bundle, approvalId: 'APR-cccccccccccccccc' });
  await send(undefined, { adapterBundle: bundle, approvalId: 'APR-dddddddddddddddd' });
  const [b1, b2] = bundle.fetchImpl.calls.map(c => c.init.body);
  assert.equal(b1, b2, 'the second request is byte-identical to the first: no accumulated context');
  assert.ok(!b2.includes('The council leans on trend evidence'), 'no prior Muse output is ever sent');
});
