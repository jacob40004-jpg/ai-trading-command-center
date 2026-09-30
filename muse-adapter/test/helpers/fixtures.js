import { readFileSync } from 'node:fs';
import { createMuseAdapter } from '../../src/index.js';

const load = name => JSON.parse(readFileSync(new URL(`../../fixtures/${name}`, import.meta.url), 'utf8'));
export const snapshot = () => load('synthetic-snapshot.json');
export const validResponse = () => load('synthetic-response-valid.json');

// Obviously NOT a credential. Real credentials never appear in this repository.
export const FAKE_KEY = 'FAKE_TEST_KEY_NOT_A_CREDENTIAL';
export const ENV_OK = Object.freeze({ META_MODEL_API_KEY: FAKE_KEY, MUSE_MODEL_ID: 'muse-spark-1.3' });

export function completionPayload(content, extra = {}) {
  return {
    id: 'cmpl-test', object: 'chat.completion', model: 'muse-spark-1.3',
    choices: [{ index: 0, message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content), tool_calls: null }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2500, completion_tokens: 800 },
    ...extra,
  };
}
export const jsonResponse = (obj, status = 200, headers = {}) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });

// A fetch stand-in that records every call and answers with the given payload.
export function recordingFetch(respond = () => jsonResponse(completionPayload(validResponse()))) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url: String(url), init }); return respond(calls.length, url, init); };
  fn.calls = calls;
  return fn;
}

export function fakeClock(start = Date.parse('2026-01-05T15:00:00Z')) {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; }, set: v => { t = v; } };
}
export const noSleep = async () => {};

export function newAdapter({ clock = fakeClock(), env = ENV_OK, overrides = {}, fetchImpl, allowLoopback = false, auditLog, sleep = noSleep } = {}) {
  const adapter = createMuseAdapter({
    env, overrides: { minGapMs: 0, ...overrides }, fetchImpl, now: clock.now, sleep, allowLoopbackForTests: allowLoopback, auditLog,
  });
  return { adapter, clock };
}
export const clone = o => structuredClone(o);
