import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_MODELS, checkModelId, ErrorCode, resolveConfig, preflight, ENV } from '../src/index.js';
import { snapshot, recordingFetch, newAdapter, ENV_OK, FAKE_KEY } from './helpers/fixtures.js';

const run = async (envOrOverrides = {}) => {
  const fetchImpl = recordingFetch();
  const { adapter } = newAdapter({ fetchImpl, ...envOrOverrides });
  const r = await adapter.analyze(snapshot());
  return { r, fetchImpl };
};

test('TEST 3: missing model ID is rejected, no default is substituted, no request is sent', async () => {
  const { r, fetchImpl } = await run({ env: { META_MODEL_API_KEY: FAKE_KEY } });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, ErrorCode.MODEL_ID_MISSING);
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(r.audit.outcome, 'BLOCKED_CONFIG');
  assert.equal(r.audit.model_id_configured, null);
});

for (const [label, value] of [['null', null], ['empty string', '']]) {
  test(`missing model ID variants: explicit ${label}`, async () => {
    const { r, fetchImpl } = await run({ overrides: { modelId: value } });
    assert.equal(r.error.code, ErrorCode.MODEL_ID_MISSING);
    assert.equal(fetchImpl.calls.length, 0);
  });
}

test('TEST 4: unknown model IDs are rejected with no fallback and no newer-model auto-selection', async () => {
  for (const id of ['muse-spark-1.4', 'muse-spark-1.2', 'muse-spark-1.1', 'muse-spark-2.0', 'gpt-5', 'muse-spark-1.3.1', 'muse-spark']) {
    const { r, fetchImpl } = await run({ overrides: { modelId: id } });
    assert.equal(r.ok, false, id);
    assert.equal(r.error.code, ErrorCode.MODEL_ID_UNKNOWN, id);
    assert.equal(fetchImpl.calls.length, 0, `${id}: no request may be sent`);
    assert.equal(r.audit.model_id_configured, id, 'audit shows what was configured, not a substituted default');
  }
});

test('TEST 5: Contributor-tier model IDs are blocked in every spelling', async () => {
  for (const id of ['muse-spark-1.3-contributor', 'muse-spark-1.2-contributor', 'MUSE-SPARK-1.3-CONTRIBUTOR', 'muse-spark-1.3_contributor', 'contributor']) {
    const { r, fetchImpl } = await run({ overrides: { modelId: id } });
    assert.equal(r.ok, false, id);
    assert.equal(r.error.code, ErrorCode.MODEL_BLOCKED_CONTRIBUTOR, id);
    assert.equal(fetchImpl.calls.length, 0, `${id}: no request may be sent`);
    assert.match(r.error.message, /training/i);
  }
});

test('malformed model IDs are rejected', async () => {
  for (const id of [' muse-spark-1.3', 'muse-spark-1.3 ', 'muse-spark-1.3\n', 'MUSE-SPARK-1.3', 'muse spark 1.3', 'muse-spark-1.3;drop', 123, {}, ['muse-spark-1.3'], true]) {
    const { r, fetchImpl } = await run({ overrides: { modelId: id } });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.MODEL_ID_MALFORMED, JSON.stringify(id));
    assert.equal(fetchImpl.calls.length, 0);
  }
});

test('the approved model passes preflight with the Standard tier', () => {
  const cfg = resolveConfig(ENV_OK);
  const pf = preflight(cfg);
  assert.equal(pf.ok, true);
  assert.equal(pf.value.modelId, 'muse-spark-1.3');
  assert.equal(pf.value.tier, 'STANDARD');
  assert.deepEqual(checkModelId('muse-spark-1.3').value, { modelId: 'muse-spark-1.3', tier: 'STANDARD', provider: 'Meta', api: 'Meta Model API' });
});

test('the model ID comes from configuration, not from business logic', () => {
  const a = resolveConfig({ ...ENV_OK, MUSE_MODEL_ID: 'muse-spark-1.3' });
  const b = resolveConfig({ META_MODEL_API_KEY: FAKE_KEY, MUSE_MODEL_ID: 'something-else' });
  assert.equal(a.modelId, 'muse-spark-1.3');
  assert.equal(b.modelId, 'something-else');                       // configuration is honored as given...
  assert.equal(preflight(b).code, ErrorCode.MODEL_ID_UNKNOWN);       // ...and then checked by the allowlist
  assert.equal(resolveConfig({ META_MODEL_API_KEY: FAKE_KEY }).modelId, undefined); // no built-in default
});

test('the allowlist is a frozen code-level constant that configuration cannot extend', async () => {
  assert.deepEqual(Object.keys(ALLOWED_MODELS), ['muse-spark-1.3']);
  assert.equal(ALLOWED_MODELS['muse-spark-1.3'].tier, 'STANDARD');
  assert.ok(Object.isFrozen(ALLOWED_MODELS) && Object.isFrozen(ALLOWED_MODELS['muse-spark-1.3']));
  assert.throws(() => { ALLOWED_MODELS['muse-spark-9.9'] = { tier: 'STANDARD' }; }, TypeError);
  // environment variables and overrides that try to widen it are ignored / refused
  const env = { ...ENV_OK, MUSE_MODEL_ID: 'muse-spark-9.9', MUSE_ALLOWED_MODELS: 'muse-spark-9.9', ALLOWED_MODELS: 'muse-spark-9.9' };
  const { r } = await run({ env });
  assert.equal(r.error.code, ErrorCode.MODEL_ID_UNKNOWN);
  const { r: r2 } = await run({ overrides: { allowedModels: ['muse-spark-9.9'], modelId: 'muse-spark-9.9' } });
  assert.equal(r2.error.code, ErrorCode.CONFIG_INVALID);
  // prototype tricks do not slip through
  for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) assert.equal(checkModelId(id).ok, false, id);
});

test('TEST 2: missing API key fails cleanly, says the integration is unavailable, and sends nothing', async () => {
  for (const env of [{ MUSE_MODEL_ID: 'muse-spark-1.3' }, { ...ENV_OK, META_MODEL_API_KEY: '' }, { ...ENV_OK, META_MODEL_API_KEY: '   ' }, { ...ENV_OK, META_MODEL_API_KEY: undefined }]) {
    const { r, fetchImpl } = await run({ env });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.API_KEY_MISSING);
    assert.match(r.error.message, /unavailable/i);
    assert.match(r.error.message, new RegExp(ENV.API_KEY));
    assert.match(r.error.message, /No request was sent/);
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(r.audit.outcome, 'BLOCKED_CONFIG');
  }
});

test('a malformed credential fails closed', async () => {
  for (const key of ['short', 'has whitespace inside', 'line\nbreak-in-key']) {
    const { r, fetchImpl } = await run({ env: { ...ENV_OK, META_MODEL_API_KEY: key } });
    assert.equal(r.error.code, ErrorCode.API_KEY_MALFORMED);
    assert.equal(fetchImpl.calls.length, 0);
    assert.ok(!JSON.stringify(r).includes(key), 'the malformed credential must not be echoed');
  }
});

test('the base URL is pinned to api.meta.ai/v1 (loopback only when a test explicitly opts in)', async () => {
  for (const baseUrl of ['https://evil.example/v1', 'http://api.meta.ai/v1', 'https://api.meta.ai.evil.com/v1', 'https://api.meta.ai/v2', 'https://user:pw@api.meta.ai/v1', 'https://api.meta.ai:8443/v1', 'http://127.0.0.1:1/v1', 'not a url']) {
    const { r, fetchImpl } = await run({ overrides: { baseUrl } });
    assert.equal(r.error.code, ErrorCode.BASE_URL_BLOCKED, baseUrl);
    assert.equal(fetchImpl.calls.length, 0);
  }
  const { r, fetchImpl } = await run({ overrides: { baseUrl: 'https://api.meta.ai/v1' } });
  assert.equal(r.ok, true);
  assert.equal(fetchImpl.calls[0].url, 'https://api.meta.ai/v1/chat/completions');
});

test('invalid tunables and unknown config keys fail closed', async () => {
  for (const overrides of [{ bogusKey: 1 }, { reasoningEffort: 'none' }, { instructionRole: 'tool' }]) {
    const { r, fetchImpl } = await run({ overrides });
    assert.equal(r.error.code, ErrorCode.CONFIG_INVALID);
    assert.equal(fetchImpl.calls.length, 0);
  }
  for (const env of [{ ...ENV_OK, MUSE_TIMEOUT_MS: 'abc' }, { ...ENV_OK, MUSE_TIMEOUT_MS: '5' }, { ...ENV_OK, MUSE_MAX_COMPLETION_TOKENS: '999999' }]) {
    const { r } = await run({ env });
    assert.equal(r.error.code, ErrorCode.CONFIG_INVALID);
  }
});

test('describe() reports the configuration without revealing the credential', () => {
  const { adapter } = newAdapter({ fetchImpl: recordingFetch() });
  const d = adapter.describe();
  assert.equal(d.provider, 'Meta');
  assert.equal(d.api, 'Meta Model API');
  assert.equal(d.tier, 'STANDARD');
  assert.equal(d.model_id_configured, 'muse-spark-1.3');
  assert.equal(d.credential_configured, true);
  assert.deepEqual(d.tools_enabled, []);
  assert.ok(!JSON.stringify(d).includes(FAKE_KEY));
});
