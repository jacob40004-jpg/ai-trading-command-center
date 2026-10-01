// Configuration interface. The model ID, credential and tunables come from configuration/environment.
// The ALLOWLIST does not: it is a code-level constant (see allowlist.js).
import { Secret } from './redact.js';
import { ErrorCode, fail, ok } from './errors.js';
import { checkModelId } from './allowlist.js';

export const ADAPTER_VERSION = 'muse-adapter-m2-0.1.0';
// M3B: version of the TCC-snapshot acceptance path, recorded in every TCC audit record (the M2 synthetic path keeps ADAPTER_VERSION).
export const TCC_PATH_VERSION = 'muse-adapter-m3b-tcc-0.1.0';

// Environment variables read by this package (nothing else is ever read from the environment).
export const ENV = Object.freeze({
  API_KEY: 'META_MODEL_API_KEY',
  MODEL_ID: 'MUSE_MODEL_ID',
  TIMEOUT_MS: 'MUSE_TIMEOUT_MS',
  MAX_COMPLETION_TOKENS: 'MUSE_MAX_COMPLETION_TOKENS',
  REASONING_EFFORT: 'MUSE_REASONING_EFFORT',
  // M3B: accepting sanitized TCC snapshots is OFF unless this is exactly "1". Environment only; no override can set it.
  TCC_SNAPSHOTS_ENABLED: 'MUSE_TCC_SNAPSHOTS_ENABLED',
});

export const DEFAULTS = Object.freeze({
  provider: 'Meta',
  api: 'Meta Model API',
  baseUrl: 'https://api.meta.ai/v1',
  // M2.6B: the live run (2,500-token cap) ended with finish_reason "length" and an EMPTY visible answer: Muse Spark's reasoning
  // tokens share the cap with the visible output (Meta: "set the limit high enough to accommodate both"). Observed generation
  // speed is at least ~67 tok/s (37.5 s for <= 2,500 tokens), so a 6,000-token worst case is ~90 s; the 45 s client timeout would
  // have cut that off first. Both values are therefore raised together, and both have hard ceilings below.
  timeoutMs: 120000,
  maxCompletionTokens: 6000,
  reasoningEffort: 'low',           // Muse Spark does not support "none"
  instructionRole: 'developer',     // per Meta's chat-completions documentation
  retries: 1,                       // one retry for TIMEOUT and SERVICE_UNAVAILABLE only
  retryDelayMs: 5000,
  maxRetryWaitMs: 15000,            // Retry-After longer than this is not waited out: fail closed and cool down instead
  cacheTtlMs: 15 * 60 * 1000,
  minGapMs: 60 * 1000,
  dailyCallCap: 12,
  breakerFailures: 3,
  breakerWindowMs: 15 * 60 * 1000,
  breakerCooldownMs: 15 * 60 * 1000,
  maxSnapshotAgeSeconds: null,      // synthetic fixtures carry fixed timestamps, so staleness is opt-in in M2
  dailyBudgetUsd: null,
  maxRequestBodyBytes: 32000,
  maxHttpResponseBytes: 64000,
  pricing: Object.freeze({ inputPerMTok: 1.25, outputPerMTok: 4.25, cachedInputPerMTok: 0.15 }), // estimate only; re-check on Meta's pricing page
});

// Hard ceilings, enforced whether a value comes from the environment or from an override. They bound cost and latency:
// 8,000 output tokens is at most ~$0.034 per call at the Standard output rate, and 120 s is the longest we will wait.
export const BOUNDS = Object.freeze({ maxCompletionTokens: Object.freeze({ min: 100, max: 8000 }), timeoutMs: Object.freeze({ min: 100, max: 120000 }) });

const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
const ROLES = ['developer', 'system'];
const TUNABLE = new Set(Object.keys(DEFAULTS));

function intFromEnv(env, name, min, max, errors) {
  const raw = env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) { errors.push(`${name} must be an integer from ${min} to ${max}`); return undefined; }
  return n;
}

export function resolveConfig(env = {}, overrides = {}) {
  const errors = [];
  const rawKey = env[ENV.API_KEY];
  const apiKey = typeof rawKey === 'string' && rawKey.trim() !== '' ? new Secret(rawKey) : null;

  const merged = { ...DEFAULTS };
  for (const [k, v] of Object.entries(overrides)) {
    if (k === 'modelId') continue;
    if (!TUNABLE.has(k)) { errors.push(`unknown config key: ${k}`); continue; }
    merged[k] = v;
  }
  const t = intFromEnv(env, ENV.TIMEOUT_MS, BOUNDS.timeoutMs.min, BOUNDS.timeoutMs.max, errors); if (t !== undefined) merged.timeoutMs = t;
  const m = intFromEnv(env, ENV.MAX_COMPLETION_TOKENS, BOUNDS.maxCompletionTokens.min, BOUNDS.maxCompletionTokens.max, errors); if (m !== undefined) merged.maxCompletionTokens = m;
  if (env[ENV.REASONING_EFFORT] !== undefined && env[ENV.REASONING_EFFORT] !== '') merged.reasoningEffort = env[ENV.REASONING_EFFORT];
  for (const [name, b] of Object.entries(BOUNDS)) {
    const v = merged[name];
    if (!Number.isInteger(v) || v < b.min || v > b.max) errors.push(`${name} must be an integer from ${b.min} to ${b.max}`);
  }
  if (!EFFORTS.includes(merged.reasoningEffort)) errors.push(`reasoningEffort must be one of ${EFFORTS.join(', ')}`);
  if (!ROLES.includes(merged.instructionRole)) errors.push(`instructionRole must be one of ${ROLES.join(', ')}`);

  // The model ID comes from configuration ONLY. There is no default here, on purpose.
  const modelId = Object.hasOwn(overrides, 'modelId') ? overrides.modelId : env[ENV.MODEL_ID];

  // Feature flag for real-derived TCC snapshots: "1" enables, unset / "" / "0" disables, anything else is a configuration error.
  const flag = env[ENV.TCC_SNAPSHOTS_ENABLED];
  let tccSnapshotsEnabled = false;
  if (flag === '1') tccSnapshotsEnabled = true;
  else if (flag !== undefined && flag !== '' && flag !== '0') errors.push(`${ENV.TCC_SNAPSHOTS_ENABLED} must be "1" or "0"`);
  return Object.freeze({ ...merged, modelId, apiKey, tccSnapshotsEnabled, errors: Object.freeze(errors) });
}

export function checkBaseUrl(url, allowLoopbackForTests = false) {
  let u;
  try { u = new URL(url); } catch { return fail(ErrorCode.BASE_URL_BLOCKED, 'Base URL is not a valid URL.'); }
  if (u.username || u.password || u.search || u.hash) return fail(ErrorCode.BASE_URL_BLOCKED, 'Base URL must not contain credentials, a query or a fragment.');
  const path = u.pathname.replace(/\/+$/, '');
  if (path !== '/v1') return fail(ErrorCode.BASE_URL_BLOCKED, 'Base URL path must be /v1.');
  const meta = u.protocol === 'https:' && u.hostname === 'api.meta.ai' && u.port === '';
  const loop = allowLoopbackForTests === true && u.protocol === 'http:' && u.hostname === '127.0.0.1';
  if (!meta && !loop) return fail(ErrorCode.BASE_URL_BLOCKED, 'Only https://api.meta.ai/v1 is permitted.');
  return ok(`${u.origin}/v1`);
}

// Fail-closed preflight. Runs before any snapshot is looked at or any request is built.
export function preflight(cfg, { allowLoopbackForTests = false, requireKey = true } = {}) {
  if (cfg.errors.length) return fail(ErrorCode.CONFIG_INVALID, `Invalid configuration: ${cfg.errors.join('; ')}`);
  const model = checkModelId(cfg.modelId);
  if (!model.ok) return model;
  if (!requireKey) {   // offline preparation (dry run) only: nothing is sent, so no credential is needed or read
    const b = checkBaseUrl(cfg.baseUrl, allowLoopbackForTests);
    return b.ok ? ok({ modelId: model.value.modelId, tier: model.value.tier, baseUrl: b.value }) : b;
  }
  if (!cfg.apiKey) {
    return fail(ErrorCode.API_KEY_MISSING, `Muse integration unavailable: no API credential is configured (set ${ENV.API_KEY}). No request was sent.`);
  }
  const key = cfg.apiKey.reveal();
  if (key.length < 8 || /\s/.test(key) || /[\u0000-\u001f\u007f]/.test(key)) {
    return fail(ErrorCode.API_KEY_MALFORMED, 'Muse integration unavailable: the configured credential is malformed. No request was sent.');
  }
  const base = checkBaseUrl(cfg.baseUrl, allowLoopbackForTests);
  if (!base.ok) return base;
  return ok({ modelId: model.value.modelId, tier: model.value.tier, baseUrl: base.value });
}
