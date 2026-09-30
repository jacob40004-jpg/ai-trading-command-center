// M2.5: the adapter checked against Meta's current first-party Meta Model API documentation
// (dev.meta.ai/docs: protocols/chat-completions, structured-output, reasoning, prompt-caching, models,
//  api-reference/chat-completions/schemas, error-handling, pricing-rate-limits). One test per verification item.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode, ALLOWED_MODELS, checkReturnedModel, resolveConfig, preflight, DEFAULTS, MODEL_JSON_SCHEMA, systemPrompt } from '../src/index.js';
import { buildRequestBody, assertBodyAllowed, extractCompletion, ALLOWED_BODY_KEYS, ENDPOINT_PATH } from '../src/client.js';
import { startMock, sendJson } from './helpers/mock-server.js';
import { snapshot, validResponse, completionPayload, recordingFetch, jsonResponse, newAdapter, FAKE_KEY } from './helpers/fixtures.js';

const bodyOf = f => JSON.parse(f.calls[0].init.body);

test('items 1-3: base URL, Bearer authentication and endpoint match the documentation', async () => {
  assert.equal(DEFAULTS.baseUrl, 'https://api.meta.ai/v1');
  assert.equal(ENDPOINT_PATH, '/chat/completions');
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  assert.equal(f.calls[0].url, 'https://api.meta.ai/v1/chat/completions');
  assert.equal(f.calls[0].init.method, 'POST');
  assert.equal(f.calls[0].init.headers.Authorization, `Bearer ${FAKE_KEY}`);
  assert.equal(f.calls[0].init.headers['Content-Type'], 'application/json');
});

test('items 4 and 7: the request uses only documented Chat Completions fields, and max_completion_tokens (not max_tokens / max_output_tokens)', async () => {
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  const b = bodyOf(f);
  assert.deepEqual(Object.keys(b).sort(), ['max_completion_tokens', 'messages', 'model', 'reasoning_effort', 'response_format', 'store']);
  assert.deepEqual([...ALLOWED_BODY_KEYS].sort(), Object.keys(b).sort());
  assert.equal(typeof b.model, 'string');
  assert.ok(Number.isInteger(b.max_completion_tokens) && b.max_completion_tokens > 0);
  assert.ok(!('max_tokens' in b) && !('max_output_tokens' in b), 'deprecated / Responses-only names must not be used');
  assert.ok(b.messages.every(m => typeof m.content === 'string' && ['developer', 'user'].includes(m.role)));
  assert.ok(!('temperature' in b) && !('top_p' in b) && !('stop' in b) && !('logprobs' in b) && !('n' in b), 'no sampling or unsupported parameters (Muse Spark runs at defaults; stop/logprobs/n>1 return HTTP 400)');
});

test('item 5: response_format is json_schema, and our schema satisfies Meta\'s strict subset and size limits', () => {
  const b = buildRequestBody({ modelId: 'muse-spark-1.3', messages: [{ role: 'developer', content: 'a' }, { role: 'user', content: 'b' }], maxCompletionTokens: 100, reasoningEffort: 'low' });
  assert.equal(b.response_format.type, 'json_schema');
  assert.match(b.response_format.json_schema.name, /^[A-Za-z0-9_-]{1,64}$/);
  assert.equal(b.response_format.json_schema.strict, true);
  assert.ok(!('text' in b), 'text.format is a Responses API parameter and returns HTTP 400 on Chat Completions');

  let props = 0, chars = 0, enums = 0;
  const depth = node => {
    if (!node || typeof node !== 'object') return 0;
    for (const banned of ['allOf', 'oneOf', 'anyOf', 'not', '$ref', '$defs', 'definitions']) assert.ok(!(banned in node), `strict subset / no recursion: ${banned}`);
    if (node.enum) { enums += node.enum.length; chars += node.enum.join('').length; }
    if (node.type === 'object') {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort());
      let d = 0;
      for (const [k, v] of Object.entries(node.properties)) { props++; chars += k.length; d = Math.max(d, depth(v)); }
      return 1 + d;
    }
    if (node.type === 'array') return 1 + depth(node.items);
    return 1;
  };
  assert.equal(MODEL_JSON_SCHEMA.type, 'object', 'root must be a plain object');
  const d = depth(MODEL_JSON_SCHEMA);
  assert.ok(d <= 10, `nesting depth ${d} exceeds Meta's limit of 10`);
  assert.ok(props <= 5000 && chars <= 120000 && enums <= 1000, 'schema size limits');
});

test('item 6: reasoning_effort is a top-level, documented value; "none" (HTTP 400 on Muse Spark) cannot be configured', async () => {
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  const b = bodyOf(f);
  assert.equal(b.reasoning_effort, 'low');
  assert.ok(!('reasoning' in b), 'the nested reasoning.effort form belongs to the Responses API');
  assert.deepEqual(resolveConfig({ META_MODEL_API_KEY: FAKE_KEY, MUSE_MODEL_ID: 'muse-spark-1.3', MUSE_REASONING_EFFORT: 'none' }).errors.length, 1);
});

test('item 8: response fields are parsed as documented; reasoning and cached token counts are captured; reasoning_content is never surfaced', async () => {
  const p = completionPayload(validResponse(), { usage: { prompt_tokens: 2000, completion_tokens: 900, total_tokens: 2900, prompt_tokens_details: { cached_tokens: 1792 }, completion_tokens_details: { reasoning_tokens: 300 } } });
  p.choices[0].message.reasoning_content = 'PRIVATE-CHAIN-OF-THOUGHT-MARKER';
  p.choices[0].message.refusal = null; p.choices[0].logprobs = null; p.system_fingerprint = 'fp'; p.created = 1;
  const ex = extractCompletion(p);
  assert.deepEqual(ex.usage, { prompt_tokens: 2000, completion_tokens: 900, cached_tokens: 1792, reasoning_tokens: 300 });
  const r = await newAdapter({ fetchImpl: recordingFetch(() => jsonResponse(p)) }).adapter.analyze(snapshot());
  assert.equal(r.ok, true);
  assert.ok(!JSON.stringify(r).includes('PRIVATE-CHAIN-OF-THOUGHT-MARKER'), 'reasoning_content must not reach the result or the audit record');
  assert.deepEqual(r.audit.token_usage, ex.usage);
  // `content: null` and a non-null `refusal` are documented shapes and fail closed
  const nullContent = completionPayload(validResponse()); nullContent.choices[0].message.content = null;
  assert.equal((await newAdapter({ fetchImpl: recordingFetch(() => jsonResponse(nullContent)) }).adapter.analyze(snapshot())).error.code, ErrorCode.RESPONSE_MALFORMED);
});

test('item 10: Retry-After on a 503 is honoured before the single retry; an over-long request is not waited out', async () => {
  const run = async (retryAfter, ok2) => {
    const sleeps = [];
    const mock = await startMock((req, res, n) => (n === 1
      ? sendJson(res, 503, { error: { message: 'busy', type: 'server_error', param: null, code: 'service_overloaded' } }, retryAfter == null ? {} : { 'retry-after': String(retryAfter) })
      : ok2 ? sendJson(res, 200, completionPayload(validResponse())) : sendJson(res, 503, { error: { type: 'server_error' } })));
    try {
      const { adapter } = newAdapter({ allowLoopback: true, overrides: { baseUrl: mock.baseUrl, retries: 1 }, sleep: async ms => { sleeps.push(ms); } });
      const r = await adapter.analyze(snapshot());
      const s2 = snapshot(); s2.snapshot_id = 'SYN-FIXTURE-0002';
      const followUp = retryAfter > 15 ? await adapter.analyze(s2) : null;
      return { r, sleeps, requests: mock.requests.length, followUp };
    } finally { await mock.close(); }
  };
  const none = await run(null, true);
  assert.deepEqual(none.sleeps, [5000]);                                  // our own backoff when no header is sent
  assert.equal(none.r.ok, true);
  const eight = await run(8, true);
  assert.deepEqual(eight.sleeps, [8000]);                                 // Meta's longer Retry-After wins
  assert.equal(eight.r.ok, true);
  const sixty = await run(60, true);                                      // the documented service_overloaded value
  assert.deepEqual(sixty.sleeps, []);                                     // too long to block on: no retry
  assert.equal(sixty.requests, 1);
  assert.equal(sixty.r.error.code, ErrorCode.SERVICE_UNAVAILABLE);
  assert.equal(sixty.r.error.retry_after_ms, 60000);
  assert.equal(sixty.followUp.error.code, ErrorCode.RATE_LIMITED_LOCAL);  // and the adapter cools down instead of hammering
  assert.equal(sixty.requests, 1, 'the cooldown call must not reach the server');
});

test('item 11: prompt caching is left at Meta\'s default; no retention hint or cache key is ever sent; stable content comes first', async () => {
  const f1 = recordingFetch(), f2 = recordingFetch(() => jsonResponse(completionPayload({ ...validResponse(), snapshot_id: 'SYN-FIXTURE-0002' })));
  await newAdapter({ fetchImpl: f1 }).adapter.analyze(snapshot());
  const s2 = snapshot(); s2.snapshot_id = 'SYN-FIXTURE-0002'; s2.market.price = 513.5;
  await newAdapter({ fetchImpl: f2 }).adapter.analyze(s2);
  const [a, b] = [bodyOf(f1), bodyOf(f2)];
  for (const body of [a, b]) for (const k of ['prompt_cache_retention', 'prompt_cache_key']) assert.ok(!(k in body), `${k} must not be sent (never "24h")`);
  assert.equal(a.messages[0].role, 'developer');
  assert.equal(a.messages[0].content, b.messages[0].content, 'the instruction prefix is byte-identical across requests');
  assert.equal(a.messages[0].content, systemPrompt('ADVERSARIAL'));
  assert.notEqual(a.messages[1].content, b.messages[1].content, 'variable content is last');
  assert.ok(!JSON.stringify(a.messages[0]).includes('SYN-FIXTURE'), 'no snapshot data in the stable prefix');
});

test('item 12: nothing that could persist state is sent: store is explicitly false and no identifiers, metadata or state references exist', async () => {
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  const b = bodyOf(f);
  assert.equal(b.store, false);
  for (const k of ['metadata', 'user', 'safety_identifier', 'service_tier', 'previous_response_id', 'background', 'file_ids', 'conversation']) assert.ok(!(k in b), k);
  const good = () => buildRequestBody({ modelId: 'muse-spark-1.3', messages: [{ role: 'developer', content: 'a' }, { role: 'user', content: 'b' }], maxCompletionTokens: 100, reasoningEffort: 'low' });
  for (const bad of [{ store: true }, { store: 'false' }, { store: 0 }, { store: null }, { store: undefined }]) assert.throws(() => assertBodyAllowed({ ...good(), ...bad }), /store must be explicitly false/, JSON.stringify(bad));
  const noStore = good(); delete noStore.store;
  assert.throws(() => assertBodyAllowed(noStore), /store must be explicitly false/);
});

test('item 13: no tools or search are offered, and citations or tool output in a response are rejected', async () => {
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  const b = bodyOf(f);
  for (const k of ['tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'web_search_options', 'mcp_servers']) assert.ok(!(k in b), k);
  const withCitations = completionPayload(validResponse());
  withCitations.choices[0].message.annotations = [{ type: 'url_citation', url_citation: { start_index: 0, end_index: 5, url: 'https://example.com', title: 'x' } }];
  const r = await newAdapter({ fetchImpl: recordingFetch(() => jsonResponse(withCitations)) }).adapter.analyze(snapshot());
  assert.equal(r.error.code, ErrorCode.TOOL_CALL_RETURNED);
  assert.equal(r.result, undefined);
  const emptyAnnotations = completionPayload(validResponse()); emptyAnnotations.choices[0].message.annotations = [];
  assert.equal((await newAdapter({ fetchImpl: recordingFetch(() => jsonResponse(emptyAnnotations)) }).adapter.analyze(snapshot())).ok, true);
});

test('item 14: redirects stay disabled on every request', async () => {
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  assert.equal(f.calls[0].init.redirect, 'error');
});

test('item 15: the model ID the API reports must be the configured model (or a dated snapshot of it); anything else is discarded', async () => {
  const accepts = ['muse-spark-1.3', 'muse-spark-1.3-2026-09-01', 'muse-spark-1.3-a1'];
  for (const id of accepts) assert.equal(checkReturnedModel('muse-spark-1.3', id).ok, true, id);
  const cases = [
    ['muse-spark-1.4', ErrorCode.MODEL_MISMATCH], ['muse-spark-1.2', ErrorCode.MODEL_MISMATCH], ['muse-spark-1.1', ErrorCode.MODEL_MISMATCH], ['muse-spark-1.3.1', ErrorCode.MODEL_MISMATCH],
    ['MUSE-SPARK-1.3', ErrorCode.MODEL_MISMATCH], ['muse-spark-1.30', ErrorCode.MODEL_MISMATCH], ['muse-spark-1.3-Bad!', ErrorCode.MODEL_MISMATCH], ['other-model', ErrorCode.MODEL_MISMATCH],
    [undefined, ErrorCode.MODEL_MISMATCH], [null, ErrorCode.MODEL_MISMATCH], ['', ErrorCode.MODEL_MISMATCH], [42, ErrorCode.MODEL_MISMATCH],
    ['muse-spark-1.3-contributor', ErrorCode.MODEL_BLOCKED_CONTRIBUTOR], ['Muse-Spark-1.3-Contributor', ErrorCode.MODEL_BLOCKED_CONTRIBUTOR], ['muse-spark-1.3-2026-contributor', ErrorCode.MODEL_BLOCKED_CONTRIBUTOR],
  ];
  for (const [id, code] of cases) assert.equal(checkReturnedModel('muse-spark-1.3', id).code, code, String(id));
  // end to end: a substituted or unreported model yields no result, and the audit record shows what was reported
  const sub = await newAdapter({ fetchImpl: recordingFetch(() => jsonResponse(completionPayload(validResponse(), { model: 'muse-spark-1.4' }))) }).adapter.analyze(snapshot());
  assert.equal(sub.error.code, ErrorCode.MODEL_MISMATCH);
  assert.equal(sub.result, undefined);
  assert.equal(sub.audit.model_id_configured, 'muse-spark-1.3');
  assert.equal(sub.audit.model_id_returned, 'muse-spark-1.4');
  const p = completionPayload(validResponse()); delete p.model;
  assert.equal((await newAdapter({ fetchImpl: recordingFetch(() => jsonResponse(p)) }).adapter.analyze(snapshot())).error.code, ErrorCode.MODEL_MISMATCH);
});

test('model pin: muse-spark-1.3 stays the only allowed model; documented Standard siblings are NOT added automatically', () => {
  assert.deepEqual(Object.keys(ALLOWED_MODELS), ['muse-spark-1.3']);
  for (const id of ['muse-spark-1.2', 'muse-spark-1.1', 'muse-spark-1.2-contributor']) {
    const pf = preflight(resolveConfig({ META_MODEL_API_KEY: FAKE_KEY, MUSE_MODEL_ID: id }));
    assert.equal(pf.ok, false, id);
    assert.equal(pf.code, id.includes('contributor') ? ErrorCode.MODEL_BLOCKED_CONTRIBUTOR : ErrorCode.MODEL_ID_UNKNOWN, id);
  }
});
