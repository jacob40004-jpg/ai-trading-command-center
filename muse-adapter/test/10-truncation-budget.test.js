// M2.6B: the first live call (2,500-token cap) ended with finish_reason "length" and an empty visible answer.
// These tests pin the fix (a larger, bounded output cap with a matching timeout) and prove nothing else loosened:
// truncation, model mismatch and Contributor models still fail closed, and the request stays stateless and tool-free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ErrorCode, DEFAULTS, MODEL_JSON_SCHEMA, promptSha256 } from '../src/index.js';
import { BOUNDS } from '../src/config.js';
import { extractCompletion } from '../src/client.js';
import { runLiveSmoke } from '../scripts/live-smoke.mjs';
import { snapshot, validResponse, recordingFetch, jsonResponse, completionPayload, newAdapter, ENV_OK, FAKE_KEY } from './helpers/fixtures.js';

// The shape of the observed live failure: HTTP 200, finish_reason "length", EMPTY visible content, all 2,500 tokens spent on reasoning.
const truncated = (content = '', extra = {}) => ({
  id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'muse-spark-1.3',
  choices: [{ index: 0, message: { role: 'assistant', content, refusal: null }, finish_reason: 'length', logprobs: null }],
  usage: { prompt_tokens: 1944, completion_tokens: 2500, total_tokens: 4444, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 2500 } },
  ...extra,
});
const run = async (payload, opts = {}) => {
  const f = recordingFetch(() => jsonResponse(payload));
  const { adapter } = newAdapter({ fetchImpl: f, ...opts });
  return { r: await adapter.analyze(snapshot()), f };
};

test('the output cap is 6,000 tokens by default, travels in the request, and the timeout covers its worst case at the observed speed', async () => {
  assert.equal(DEFAULTS.maxCompletionTokens, 6000);
  assert.equal(DEFAULTS.timeoutMs, 120000);
  assert.equal(DEFAULTS.reasoningEffort, 'low', 'reasoning effort is unchanged');
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  assert.equal(JSON.parse(f.calls[0].init.body).max_completion_tokens, 6000);
  // observed: 37.5 s for <= 2,500 tokens => <= 15 ms per token. A full-cap generation must fit inside the timeout.
  assert.ok(DEFAULTS.timeoutMs >= DEFAULTS.maxCompletionTokens * 15, 'timeout must cover a full-cap generation');
  assert.ok(BOUNDS.maxCompletionTokens.max * 15 <= BOUNDS.timeoutMs.max, 'even the ceiling fits inside the timeout ceiling');
  // worst-case cost of one call at the cap: output at the Standard rate plus a ~2,000-token input
  const worst = (DEFAULTS.maxCompletionTokens * DEFAULTS.pricing.outputPerMTok + 2000 * DEFAULTS.pricing.inputPerMTok) / 1e6;
  assert.ok(worst < 0.03, `worst-case cost per call ${worst}`);
});

test('the output cap and timeout are enforced from EVERY source: environment and overrides, both directions', async () => {
  const bad = [
    { env: { ...ENV_OK, MUSE_MAX_COMPLETION_TOKENS: '8001' } }, { env: { ...ENV_OK, MUSE_MAX_COMPLETION_TOKENS: '99' } },
    { env: { ...ENV_OK, MUSE_MAX_COMPLETION_TOKENS: '6000.5' } }, { env: { ...ENV_OK, MUSE_MAX_COMPLETION_TOKENS: 'lots' } },
    { env: { ...ENV_OK, MUSE_TIMEOUT_MS: '120001' } }, { env: { ...ENV_OK, MUSE_TIMEOUT_MS: '99' } },
    ...[8001, 99, 0, -1, 6000.5, '6000', NaN, Infinity, null, 1e9].map(v => ({ overrides: { maxCompletionTokens: v } })),
    ...[120001, 99, 0, -5, 45000.5, '45000', NaN, Infinity, null].map(v => ({ overrides: { timeoutMs: v } })),
  ];
  for (const opts of bad) {
    const f = recordingFetch();
    const { adapter } = newAdapter({ fetchImpl: f, ...opts });
    const r = await adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.CONFIG_INVALID, JSON.stringify(opts));
    assert.equal(f.calls.length, 0, `${JSON.stringify(opts)}: nothing may be sent`);
  }
  for (const [opts, expected] of [[{ overrides: { maxCompletionTokens: 8000 } }, 8000], [{ overrides: { maxCompletionTokens: 100 } }, 100], [{ env: { ...ENV_OK, MUSE_MAX_COMPLETION_TOKENS: '7000' } }, 7000]]) {
    const f = recordingFetch();
    assert.equal((await newAdapter({ fetchImpl: f, ...opts }).adapter.analyze(snapshot())).ok, true);
    assert.equal(JSON.parse(f.calls[0].init.body).max_completion_tokens, expected);
  }
  assert.deepEqual(BOUNDS.maxCompletionTokens, { min: 100, max: 8000 });
  assert.deepEqual(BOUNDS.timeoutMs, { min: 100, max: 120000 });
});

test('truncation STILL fails closed: empty, partial, and even complete-looking content with finish_reason "length" are all rejected', async () => {
  const completeLooking = JSON.stringify(validResponse());
  for (const content of ['', '{"snapshot_id":"SYN-FIXTURE-0001","mode":"ADVERS', completeLooking]) {
    const { r, f } = await run(truncated(content));
    assert.equal(r.ok, false);
    assert.equal(r.error.code, ErrorCode.RESPONSE_TRUNCATED, content.slice(0, 20));
    assert.equal(r.result, undefined);
    assert.equal(r.audit.outcome, 'REJECTED_RESPONSE');
    assert.equal(r.audit.validation_result.response_valid, false);
    assert.equal(f.calls.length, 1, 'truncation is never retried');
  }
  // finish_reason "stop" with no text is malformed, never accepted as an empty success
  const empty = completionPayload(''); 
  assert.equal((await run(empty)).r.error.code, ErrorCode.RESPONSE_MALFORMED);
  // truncations count toward the circuit breaker
  const f = recordingFetch(() => jsonResponse(truncated()));
  const { adapter } = newAdapter({ fetchImpl: f });
  for (let i = 0; i < 3; i++) assert.equal((await adapter.analyze(snapshot())).error.code, ErrorCode.RESPONSE_TRUNCATED);
  assert.equal((await adapter.analyze(snapshot())).error.code, ErrorCode.CIRCUIT_OPEN);
  assert.equal(f.calls.length, 3);
});

test('a REJECTED reply still records which model answered and what the call cost, and never its content', async () => {
  const { r } = await run(truncated('PARTIAL-CONTENT-MARKER {"snapshot_id":'));
  assert.equal(r.audit.model_id_returned, 'muse-spark-1.3', 'previously null: the parser threw before reading the envelope');
  assert.deepEqual(r.audit.token_usage, { prompt_tokens: 1944, completion_tokens: 2500, cached_tokens: 0, reasoning_tokens: 2500 });
  assert.equal(r.audit.estimated_cost_usd, 0.013055);
  assert.ok(r.audit.response_bytes > 0);
  const dump = JSON.stringify(r);
  assert.ok(!dump.includes('PARTIAL-CONTENT-MARKER'), 'raw completion must not reach the result or the audit record');
  assert.ok(!dump.includes(FAKE_KEY));
  // the recorded spend is real: it counts against a daily ceiling
  const f = recordingFetch(() => jsonResponse(truncated()));
  const { adapter } = newAdapter({ fetchImpl: f, overrides: { dailyBudgetUsd: 0.01 } });
  assert.equal((await adapter.analyze(snapshot())).error.code, ErrorCode.RESPONSE_TRUNCATED);
  assert.equal((await adapter.analyze(snapshot())).error.code, ErrorCode.BUDGET_EXCEEDED);
  assert.equal(f.calls.length, 1);
});

test('the envelope metadata is attached to every rejection from extractCompletion, and is null (not invented) when absent', () => {
  let e; try { extractCompletion(truncated('x')); } catch (err) { e = err; }
  assert.equal(e.code, ErrorCode.RESPONSE_TRUNCATED);
  assert.equal(e.details.returnedModel, 'muse-spark-1.3');
  assert.equal(e.details.usage.reasoning_tokens, 2500);
  const noMeta = truncated('x'); delete noMeta.model; delete noMeta.usage;
  try { extractCompletion(noMeta); } catch (err) { e = err; }
  assert.deepEqual(e.details, { returnedModel: null, usage: null });
  try { extractCompletion('not an object'); } catch (err) { e = err; }
  assert.equal(e.code, ErrorCode.RESPONSE_MALFORMED);
  assert.deepEqual(e.details, { returnedModel: null, usage: null });
  // the returned model string is sanitized before it can be recorded
  try { extractCompletion(truncated('x', { model: 'bad model with spaces\n' })); } catch (err) { e = err; }
  assert.equal(e.details.returnedModel, null);
});

test('model mismatch STILL fails closed, including when the reply is also truncated (and the audit shows what was reported)', async () => {
  const complete = (model) => completionPayload(validResponse(), { model });
  assert.equal((await run(complete('muse-spark-1.4'))).r.error.code, ErrorCode.MODEL_MISMATCH);
  assert.equal((await run(complete('muse-spark-1.2'))).r.error.code, ErrorCode.MODEL_MISMATCH);
  const noModel = completionPayload(validResponse()); delete noModel.model;
  assert.equal((await run(noModel)).r.error.code, ErrorCode.MODEL_MISMATCH);
  const { r } = await run(truncated('', { model: 'muse-spark-1.4' }));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, ErrorCode.RESPONSE_TRUNCATED);
  assert.equal(r.audit.model_id_returned, 'muse-spark-1.4', 'the substituted model is visible in the audit record');
  const tn = truncated(''); delete tn.model;
  assert.equal((await run(tn)).r.audit.model_id_returned, null, 'absent stays null');
  assert.equal((await run(complete('muse-spark-1.3-2026-09-01'))).r.ok, true, 'the approved dated-suffix rule still applies');
});

test('Contributor models STILL fail closed at configuration and in responses, even truncated ones', async () => {
  for (const id of ['muse-spark-1.3-contributor', 'muse-spark-1.2-contributor']) {
    const f = recordingFetch();
    const r = await newAdapter({ fetchImpl: f, overrides: { modelId: id } }).adapter.analyze(snapshot());
    assert.equal(r.error.code, ErrorCode.MODEL_BLOCKED_CONTRIBUTOR);
    assert.equal(f.calls.length, 0);
  }
  const done = await run(completionPayload(validResponse(), { model: 'muse-spark-1.3-contributor' }));
  assert.equal(done.r.error.code, ErrorCode.MODEL_BLOCKED_CONTRIBUTOR);
  assert.equal(done.r.result, undefined);
  const cut = await run(truncated('', { model: 'muse-spark-1.3-contributor' }));
  assert.equal(cut.r.ok, false);
  assert.equal(cut.r.result, undefined);
  assert.equal(cut.r.audit.model_id_returned, 'muse-spark-1.3-contributor', 'recorded, so the tier problem is visible');
});

test('the request stays stateless and tool-free at the new cap, and the schema and prompts are byte-for-byte what M2.5 shipped', async () => {
  const f = recordingFetch();
  await newAdapter({ fetchImpl: f }).adapter.analyze(snapshot());
  const b = JSON.parse(f.calls[0].init.body);
  assert.deepEqual(Object.keys(b).sort(), ['max_completion_tokens', 'messages', 'model', 'reasoning_effort', 'response_format', 'store']);
  assert.equal(b.model, 'muse-spark-1.3');
  assert.equal(b.store, false);
  assert.equal(b.reasoning_effort, 'low');
  for (const k of ['tools', 'tool_choice', 'web_search_options', 'mcp_servers', 'previous_response_id', 'background', 'user', 'safety_identifier', 'prompt_cache_key', 'prompt_cache_retention', 'metadata', 'service_tier', 'stream']) assert.ok(!(k in b), k);
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.deepEqual(b.messages.map(m => m.role), ['developer', 'user']);
  const sha = s => createHash('sha256').update(s).digest('hex');
  assert.equal(sha(JSON.stringify(MODEL_JSON_SCHEMA)).slice(0, 32), '273f298c9c87d22a7b59df222d3e1cdb', 'response schema unchanged since M2.5 (first 128 bits of its sha256)');
  assert.equal(promptSha256('ADVERSARIAL').slice(0, 32), '1d2d1c9e4c9da9e656ba320a7bd55345', 'adversarial prompt unchanged since M2.5 (first 128 bits of its sha256)');
  assert.equal(promptSha256('GENERAL').slice(0, 32), 'e0dc50af9ce2152c3fd09e192e8f855a', 'general prompt unchanged since M2.5 (first 128 bits of its sha256)');
});

test('the live harness now prints the budget facts before transmission (offline dry run, no network)', async () => {
  const log = [];
  const r = await runLiveSmoke({ env: { MUSE_LIVE_SMOKE: '1', META_MODEL_API_KEY: FAKE_KEY }, log: m => log.push(m), fetchImpl: async () => jsonResponse(completionPayload(validResponse())) });
  assert.equal(r.status, 'PASS');
  assert.ok(log.some(l => /store=false tools_offered=false max_completion_tokens=6000 reasoning_effort=low/.test(l)), log.join('\n'));
  assert.ok(!log.join('\n').includes(FAKE_KEY));
});
