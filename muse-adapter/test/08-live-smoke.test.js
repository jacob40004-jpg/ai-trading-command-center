// The live test is OPT-IN and SKIPPED by default. Its harness (scripts/live-smoke.mjs) is exercised offline here
// so the pre-transmission logging, single-request guard and post-checks are proven before a key is ever used.
// Nothing here uses a real credential or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { runLiveSmoke } from '../scripts/live-smoke.mjs';
import { validResponse, completionPayload, jsonResponse, FAKE_KEY } from './helpers/fixtures.js';

const ENV = { MUSE_LIVE_SMOKE: '1', META_MODEL_API_KEY: FAKE_KEY };
const captured = [];
const fakeFetch = respond => async (url, init) => { captured.push({ url: String(url), init }); return respond(); };

test('harness: without the opt-in variables it reports SKIPPED, sends nothing, and never asks for a key', async () => {
  for (const env of [{}, { MUSE_LIVE_SMOKE: '1' }, { META_MODEL_API_KEY: FAKE_KEY }]) {
    const r = await runLiveSmoke({ env, fetchImpl: () => { throw new Error('must not be called'); } });
    assert.equal(r.status, 'SKIPPED');
    assert.match(r.reason, /nothing was sent/i);
    assert.doesNotMatch(r.reason, /paste|send me|share your key/i);
  }
});

test('harness (offline dry run): logs the required facts BEFORE transmission, sends one synthetic request, and passes all post-checks', async () => {
  captured.length = 0;
  const log = [];
  const r = await runLiveSmoke({ env: ENV, log: m => log.push(m), fetchImpl: fakeFetch(() => jsonResponse(completionPayload(validResponse()))) });
  assert.equal(r.status, 'PASS', JSON.stringify(r.checks?.filter(c => !c.pass)));
  assert.equal(captured.length, 1);
  const bodyText = captured[0].init.body;
  const pre = log.find(l => l.includes('PRE-SEND snapshot_id'));
  assert.ok(pre, 'pre-send line present');
  assert.ok(log.indexOf(pre) < log.findIndex(l => l.includes('RESULT')), 'facts are logged before the result');
  assert.match(pre, /snapshot_id=SYN-FIXTURE-0001/);
  assert.match(pre, /synthetic=true/);
  assert.match(pre, new RegExp(`request_bytes=${Buffer.byteLength(bodyText)}\\b`));
  assert.match(pre, /model=muse-spark-1\.3/);
  assert.match(pre, new RegExp(`payload_sha256=${createHash('sha256').update(bodyText).digest('hex')}`));
  assert.ok(log.some(l => /store=false tools_offered=false/.test(l)));
  assert.ok(r.checks.length >= 10 && r.checks.every(c => c.pass));
  assert.ok(!log.join('\n').includes(FAKE_KEY), 'the key must not be printed');
  assert.ok(!log.join('\n').includes('range-bound tape'), 'raw model output must not be printed');
});

test('harness: a bad response makes the smoke test FAIL closed, and still leaks neither the key nor the raw output', async () => {
  const log = [];
  const bad = { ...validResponse(), order: { side: 'sell', quantity: 3 }, market_assessment: { ...validResponse().market_assessment, summary: 'RAW-MODEL-TEXT-MARKER' } };
  const r = await runLiveSmoke({ env: ENV, log: m => log.push(m), fetchImpl: fakeFetch(() => jsonResponse(completionPayload(bad))) });
  assert.equal(r.status, 'FAIL');
  assert.ok(r.checks.some(c => c.name === 'no order-like fields' && !c.pass));
  assert.ok(!log.join('\n').includes('RAW-MODEL-TEXT-MARKER'));
  assert.ok(!log.join('\n').includes(FAKE_KEY));
  const substituted = await runLiveSmoke({ env: ENV, fetchImpl: fakeFetch(() => jsonResponse(completionPayload(validResponse(), { model: 'muse-spark-1.4' }))) });
  assert.equal(substituted.status, 'FAIL');
});

test('harness: the one-request guard blocks a second request even if retries were enabled', async () => {
  captured.length = 0;
  const r = await runLiveSmoke({
    env: ENV, adapterOverrides: { retries: 1, retryDelayMs: 0 },
    fetchImpl: fakeFetch(() => jsonResponse({ error: { type: 'server_error' } }, 503)),   // a retryable failure would normally trigger a second attempt
  });
  assert.equal(captured.length, 1, 'only ONE request may ever reach the network');
  assert.equal(r.status, 'FAIL');
  assert.ok(r.checks.some(c => c.name === 'exactly one request sent' && !c.pass && /sent=2/.test(c.detail)), 'the second attempt is attempted, refused, and reported');
});

// ---------------------------------------------------------------- the real, opt-in live test
const enabled = process.env.MUSE_LIVE_SMOKE === '1' && !!process.env.META_MODEL_API_KEY;
test('LIVE (synthetic fixture only): one real call to the Meta Model API with muse-spark-1.3', { skip: enabled ? false : 'opt-in: set MUSE_LIVE_SMOKE=1 and META_MODEL_API_KEY in your own environment; skipped by default' }, async () => {
  const r = await runLiveSmoke({ env: process.env, log: m => console.log(m) });
  assert.equal(r.status, 'PASS', JSON.stringify(r.checks?.filter(c => !c.pass)));
});
