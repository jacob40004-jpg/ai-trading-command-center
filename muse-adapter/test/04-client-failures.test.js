import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ErrorCode } from '../src/index.js';
import { ALLOWED_BODY_KEYS, assertBodyAllowed, buildRequestBody } from '../src/client.js';
import { startMock, sendJson } from './helpers/mock-server.js';
import { snapshot, validResponse, completionPayload, newAdapter, FAKE_KEY } from './helpers/fixtures.js';

const okPayload = () => completionPayload(validResponse());
const via = (mock, overrides = {}, extra = {}) =>
  newAdapter({ allowLoopback: true, overrides: { baseUrl: mock.baseUrl, retries: 0, ...overrides }, ...extra });
const noKeyLeak = (...objs) => { const s = JSON.stringify(objs); assert.ok(!s.includes(FAKE_KEY), 'credential leaked into output'); };

test('the request on the wire: POST /v1/chat/completions, Bearer auth, whitelisted body, no tools, structured output', async () => {
  const mock = await startMock((req, res) => sendJson(res, 200, okPayload()));
  try {
    const { adapter } = via(mock);
    const r = await adapter.analyze(snapshot());
    assert.equal(r.ok, true);
    assert.equal(mock.requests.length, 1);
    const q = mock.requests[0];
    assert.equal(q.method, 'POST');
    assert.equal(q.url, '/v1/chat/completions');
    assert.equal(q.headers.authorization, `Bearer ${FAKE_KEY}`);
    assert.equal(q.headers['content-type'], 'application/json');
    const body = JSON.parse(q.body);
    for (const k of Object.keys(body)) assert.ok(ALLOWED_BODY_KEYS.includes(k), `unexpected body key ${k}`);
    for (const forbidden of ['tools', 'tool_choice', 'functions', 'function_call', 'parallel_tool_calls', 'web_search_options', 'mcp_servers', 'stream', 'files',
      'prompt_cache_retention', 'prompt_cache_key', 'safety_identifier', 'user', 'metadata', 'service_tier', 'previous_response_id', 'background', 'max_tokens', 'max_output_tokens']) assert.ok(!(forbidden in body), forbidden);
    assert.equal(body.store, false, 'store must be explicitly false');
    assert.equal(body.model, 'muse-spark-1.3');
    assert.equal(body.max_completion_tokens, 6000);   // M2.6B: raised from 2500 (see test/10)
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.response_format.type, 'json_schema');
    assert.equal(body.response_format.json_schema.strict, true);
    assert.deepEqual(body.messages.map(m => m.role), ['developer', 'user']);
    assert.match(body.messages[0].content, /Attempt to identify evidence, assumptions, contradictions, or conditions that could invalidate the supplied thesis/);
    assert.match(body.messages[1].content, /SYN-FIXTURE-0001/);
    assert.equal(r.audit.request_bytes, Buffer.byteLength(q.body));
  } finally { await mock.close(); }
});

test('assertBodyAllowed refuses tools, functions, MCP, extra keys, tool-role messages and non-schema formats', () => {
  const good = () => buildRequestBody({ modelId: 'muse-spark-1.3', messages: [{ role: 'developer', content: 'a' }, { role: 'user', content: 'b' }], maxCompletionTokens: 100, reasoningEffort: 'low' });
  assert.doesNotThrow(() => assertBodyAllowed(good()));
  for (const extra of [{ tools: [] }, { tool_choice: 'auto' }, { functions: [] }, { mcp_servers: [] }, { stream: true }, { web_search_options: {} }, { file_ids: ['f'] }, { input: 'x' }, { previous_response_id: 'r' },
    { prompt_cache_retention: '24h' }, { prompt_cache_retention: 'in_memory' }, { prompt_cache_key: 'k' }, { safety_identifier: 'u' }, { user: 'u' }, { metadata: {} }, { service_tier: 'flex' }, { max_tokens: 5 }, { max_output_tokens: 5 }, { background: true }]) {
    assert.throws(() => assertBodyAllowed({ ...good(), ...extra }), /not permitted/);
  }
  assert.throws(() => assertBodyAllowed({ ...good(), messages: [{ role: 'tool', content: 'x' }] }), /plain text/);
  assert.throws(() => assertBodyAllowed({ ...good(), messages: [{ role: 'user', content: [{ type: 'image_url' }] }] }), /plain text/);
  assert.throws(() => assertBodyAllowed({ ...good(), response_format: { type: 'json_object' } }), /json_schema/);
  assert.throws(() => assertBodyAllowed(null), /object/);
});

test('TEST 12: an API timeout fails closed as TIMEOUT', async () => {
  const mock = await startMock(() => { /* never answers */ });
  try {
    const t0 = Date.now();
    const { adapter } = via(mock, { timeoutMs: 150 });
    const r = await adapter.analyze(snapshot());
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.TIMEOUT);
    assert.ok(Date.now() - t0 < 3000, 'must not hang');
    assert.equal(r.audit.outcome, 'FAILED_CALL');
    assert.equal(r.audit.failure_code, ErrorCode.TIMEOUT);
    assert.equal(r.result, undefined);
    noKeyLeak(r);
  } finally { await mock.close(); }
});

test('a timeout is retried exactly once, then fails (no retry loop)', async () => {
  const mock = await startMock(() => {});
  const sleeps = [];
  try {
    const { adapter } = via(mock, { timeoutMs: 100, retries: 1, retryDelayMs: 5000 }, { sleep: async ms => { sleeps.push(ms); } });
    const r = await adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.TIMEOUT);
    assert.equal(r.audit.attempts, 2);
    assert.equal(mock.requests.length, 2);
    assert.deepEqual(sleeps, [5000]);
  } finally { await mock.close(); }
});

test('TEST 13: API errors map to explicit codes and never leak the credential', async () => {
  const cases = [
    [400, { error: { message: 'bad param', type: 'invalid_request_error', param: 'x', code: null } }, ErrorCode.HTTP_ERROR, 1],
    [401, { error: { message: `bad key ${FAKE_KEY}`, type: 'authentication_error', param: null, code: 'invalid_api_key' } }, ErrorCode.AUTH_FAILED, 1],
    [402, { error: { message: 'billing', type: 'billing_error', param: null, code: 'billing_not_configured' } }, ErrorCode.HTTP_ERROR, 1],
    [403, { error: { message: 'no access', type: 'invalid_request_error', param: null, code: null } }, ErrorCode.AUTH_FAILED, 1],
    [404, { error: { message: 'no model', type: 'invalid_request_error', param: null, code: 'model_not_found' } }, ErrorCode.HTTP_ERROR, 1],
    [413, { error: { message: 'too big', type: 'invalid_request_error', param: null, code: 'payload_too_large' } }, ErrorCode.HTTP_ERROR, 1],
  ];
  for (const [status, body, code, expectedRequests] of cases) {
    const mock = await startMock((req, res) => sendJson(res, status, body));
    try {
      const { adapter } = via(mock, { retries: 1 });
      const r = await adapter.analyze(snapshot());
      assert.equal(r.ok, false, `status ${status}`);
      assert.equal(r.error.code, code, `status ${status}`);
      assert.equal(mock.requests.length, expectedRequests, `status ${status} must not be retried`);
      noKeyLeak(r);
    } finally { await mock.close(); }
  }
});

test('a 404 with an EMPTY body (unknown path) is handled', async () => {
  const mock = await startMock((req, res) => { res.writeHead(404); res.end(); });
  try {
    const r = await via(mock).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.HTTP_ERROR);
  } finally { await mock.close(); }
});

test('5xx is retried once; a recovery on the retry is accepted, persistent failure is not', async () => {
  let mock = await startMock((req, res, n) => (n === 1 ? sendJson(res, 503, { error: { message: 'busy', type: 'server_error', param: null, code: 'service_overloaded' } }, { 'retry-after': '1' }) : sendJson(res, 200, okPayload())));
  try {
    const r = await via(mock, { retries: 1 }).adapter.analyze(snapshot());
    assert.equal(r.ok, true);
    assert.equal(r.audit.attempts, 2);
    assert.equal(mock.requests.length, 2);
  } finally { await mock.close(); }
  mock = await startMock((req, res) => sendJson(res, 500, { error: { message: 'boom', type: 'server_error', param: null, code: null } }));
  try {
    const r = await via(mock, { retries: 1 }).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.SERVICE_UNAVAILABLE);
    assert.equal(mock.requests.length, 2, 'one retry, no more');
  } finally { await mock.close(); }
});

test('TEST 14: a rate-limit response is not retried, honours Retry-After, and imposes a local cooldown', async () => {
  const mock = await startMock((req, res) => sendJson(res, 429, { error: { message: 'Rate limit exceeded. Please retry after 7 seconds.', type: 'rate_limit_error', param: null, code: 'rate_limit_exceeded' } }, { 'retry-after': '7' }));
  try {
    const { adapter, clock } = via(mock, { retries: 1 });
    const r = await adapter.analyze(snapshot());
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.RATE_LIMITED);
    assert.equal(r.error.retry_after_ms, 7000);
    assert.equal(mock.requests.length, 1, '429 must not be retried');
    // the next call is refused locally, without touching the network, until the cooldown passes
    const s2 = snapshot(); s2.snapshot_id = 'SYN-FIXTURE-0002';
    const blocked = await adapter.analyze(s2);
    assert.equal(blocked.error.code, ErrorCode.RATE_LIMITED_LOCAL);
    assert.equal(mock.requests.length, 1);
    clock.advance(8000);
    const again = await adapter.analyze(s2);
    assert.equal(again.error.code, ErrorCode.RATE_LIMITED);   // the server still says 429, and it was actually asked
    assert.equal(mock.requests.length, 2);
  } finally { await mock.close(); }
});

test('a non-streaming gateway timeout (504) is not retried', async () => {
  const mock = await startMock((req, res) => sendJson(res, 504, { error: { message: 'slow', type: 'server_error', param: null, code: 'gateway_timeout' } }));
  try {
    const r = await via(mock, { retries: 1 }).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.TIMEOUT);
    assert.equal(mock.requests.length, 1);
  } finally { await mock.close(); }
});

test('oversized provider responses are rejected (declared length and undeclared chunked stream)', async () => {
  let mock = await startMock((req, res) => sendJson(res, 200, { pad: 'x'.repeat(100000) }));
  try {
    const r = await via(mock).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.RESPONSE_TOO_LARGE);
  } finally { await mock.close(); }
  mock = await startMock((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"a":"'); res.write('y'.repeat(70000)); res.end('"}'); });
  try {
    const r = await via(mock).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.RESPONSE_TOO_LARGE);
  } finally { await mock.close(); }
});

test('a 200 with a body that is not JSON is rejected as malformed', async () => {
  const mock = await startMock((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('<html>not json</html>'); });
  try {
    const r = await via(mock).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.RESPONSE_MALFORMED);
  } finally { await mock.close(); }
});

test('redirects are never followed (the credential must not travel to another URL)', async () => {
  const other = await startMock((req, res) => sendJson(res, 200, okPayload()));
  const mock = await startMock((req, res) => { res.writeHead(302, { location: `${other.baseUrl}/chat/completions` }); res.end(); });
  try {
    const r = await via(mock).adapter.analyze(snapshot());
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.SERVICE_UNAVAILABLE);
    assert.equal(other.requests.length, 0, 'the redirect target must never be contacted');
    noKeyLeak(r);
  } finally { await mock.close(); await other.close(); }
});

test('an unreachable Muse service fails closed as SERVICE_UNAVAILABLE', async () => {
  const mock = await startMock(() => {});
  const url = mock.baseUrl; await mock.close();               // nothing is listening any more
  const { adapter } = newAdapter({ allowLoopback: true, overrides: { baseUrl: url, retries: 0 } });
  const r = await adapter.analyze(snapshot());
  assert.equal(r.error.code, ErrorCode.SERVICE_UNAVAILABLE);
  assert.match(r.error.message, /unreachable/);
});

test('a fetch that throws (no network) fails closed and the original error text is not surfaced', async () => {
  const { adapter } = newAdapter({ fetchImpl: async () => { throw new TypeError(`getaddrinfo ENOTFOUND api.meta.ai token=${FAKE_KEY}`); } });
  const r = await adapter.analyze(snapshot());
  assert.equal(r.error.code, ErrorCode.SERVICE_UNAVAILABLE);
  noKeyLeak(r);
});

test('an oversized outgoing request body is refused before it is sent', async () => {
  const mock = await startMock((req, res) => sendJson(res, 200, okPayload()));
  try {
    const r = await via(mock, { maxRequestBodyBytes: 500 }).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.REQUEST_TOO_LARGE);
    assert.equal(mock.requests.length, 0);
  } finally { await mock.close(); }
});
