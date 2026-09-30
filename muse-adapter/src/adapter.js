// The isolated Muse adapter. Flow (M2):
//   synthetic snapshot -> config preflight -> snapshot validation -> cache/limits -> Muse API client
//   -> response validation -> sanitized structured result -> audit record
//
// This module has NO import of, reference to, or path toward: a broker, Robinhood, order tools, the Trade Gate,
// the six agents, Decision Records, the learning engine, Sentinel, or any account state. It accepts one input
// (a synthetic snapshot object) and returns plain data. Every failure is caught and returned; nothing throws out.
import { ErrorCode, MuseError, RETRYABLE } from './errors.js';
import { redactText } from './redact.js';
import { ADAPTER_VERSION, resolveConfig, preflight } from './config.js';
import { ALLOWED_MODELS, checkReturnedModel } from './allowlist.js';
import { validateSnapshot, assessFreshness, SNAPSHOT_VALIDATOR_VERSION } from './snapshot-schema.js';
import { validateModelContent, RESPONSE_VALIDATOR_VERSION, RESPONSE_SCHEMA_VERSION } from './response-schema.js';
import { PROMPT_VERSIONS, promptSha256, buildMessages } from './prompts.js';
import { ResponseCache, CallGovernor, estimateCostUsd } from './limits.js';
import { createMetaClient, buildRequestBody, extractCompletion } from './client.js';
import { AuditLog, buildAuditRecord, canonicalJson, sha256 } from './audit.js';
import { deepFreeze } from './structure.js';

const OUTCOME = Object.freeze({
  config: 'BLOCKED_CONFIG', request: 'REJECTED_REQUEST', throttle: 'THROTTLED',
  call: 'FAILED_CALL', response: 'REJECTED_RESPONSE', internal: 'FAILED_INTERNAL',
});

const must = res => {
  if (!res.ok) throw new MuseError(res.code, res.message, res.details ?? {});
  return res.value;
};

function safeSnapshotId(s) {
  try { const id = s?.snapshot_id; return typeof id === 'string' && /^SYN-[A-Za-z0-9-]{4,48}$/.test(id) ? id : null; } catch { return null; }
}

export function createMuseAdapter({
  env = {}, overrides = {}, fetchImpl, now = () => Date.now(), sleep, auditLog, allowLoopbackForTests = false,
} = {}) {
  const cfg = resolveConfig(env, overrides);
  const secrets = cfg.apiKey ? [cfg.apiKey.reveal()] : [];
  const log = auditLog ?? new AuditLog();
  const cache = new ResponseCache({ ttlMs: cfg.cacheTtlMs, now });
  const governor = new CallGovernor({ ...cfg, now });
  const doSleep = sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  let client = null;
  let seq = 0;

  function conclude(ctx, outcome, err) {
    const t1 = now();
    return log.append(buildAuditRecord({
      ...ctx,
      outcome,
      failure_code: err ? err.code : null,
      failure_reason: err ? redactText(err.message, secrets) : null,
      response_timestamp: new Date(t1).toISOString(),
      latency_ms: t1 - ctx.t0,
    }, secrets));
  }

  async function analyze(snapshot) {
    const t0 = now();
    const ctx = {
      t0, request_timestamp: new Date(t0).toISOString(), adapter_version: ADAPTER_VERSION, data_origin: 'SYNTHETIC_TEST_FIXTURE',
      provider: cfg.provider, api: cfg.api, tier: null, model_id_configured: cfg.modelId, model_id_returned: null,
      attempts: 0, cache_hit: false, schema_version: RESPONSE_SCHEMA_VERSION,
      validator_versions: { snapshot: SNAPSHOT_VALIDATOR_VERSION, response: RESPONSE_VALIDATOR_VERSION },
      validation_result: { request_valid: false, response_valid: false, forbidden_keys_found: [], unsupported_claims_removed: 0, external_sources_dropped: 0, stale_data_flag: false },
    };
    let stage = 'config';
    try {
      // 1. configuration preflight: model allowlist, credential, base URL. Nothing else runs if this fails.
      const pf = must(preflight(cfg, { allowLoopbackForTests }));
      ctx.tier = pf.tier;

      // 2. snapshot validation (synthetic-only, closed schema, no sensitive fields, no instructions, size limits)
      stage = 'request';
      const snap = must(validateSnapshot(snapshot));
      const mode = snap.request.mode;
      if (snap.request.prompt_version !== PROMPT_VERSIONS[mode]) {
        throw new MuseError(ErrorCode.REQUEST_INVALID, `Unknown prompt_version for mode ${mode}.`);
      }
      ctx.validation_result.request_valid = true;
      ctx.snapshot_id = snap.snapshot_id;
      ctx.snapshot_hash = sha256(canonicalJson(snap));
      ctx.mode = mode;
      ctx.prompt_version = PROMPT_VERSIONS[mode];
      ctx.prompt_sha256 = promptSha256(mode);
      if (cfg.maxSnapshotAgeSeconds != null) {
        const f = assessFreshness(snap, now(), cfg.maxSnapshotAgeSeconds);
        ctx.validation_result.stale_data_flag = f.stale;
        if (f.stale) throw new MuseError(ErrorCode.STALE_SNAPSHOT, `Snapshot is ${f.ageSeconds}s old; the limit is ${cfg.maxSnapshotAgeSeconds}s. Not sent.`);
      }

      // 3. cache (a hit costs nothing and makes no API call)
      const cacheKey = sha256(canonicalJson({ snap, mode, pv: ctx.prompt_sha256, model: cfg.modelId, e: cfg.reasoningEffort, m: cfg.maxCompletionTokens }));
      const hit = cache.get(cacheKey);
      if (hit) {
        ctx.cache_hit = true; ctx.cache_age_ms = hit.ageMs; ctx.validation_result.response_valid = true;
        ctx.model_id_returned = hit.value.model_metadata.model_id_returned;
        const audit = conclude(ctx, 'CACHE_HIT', null);
        return { ok: true, result: deepFreeze({ ...hit.value, cache: { hit: true, age_ms: hit.ageMs } }), audit };
      }

      // 4. limits: circuit breaker, provider cooldown, minimum gap, daily cap, budget
      stage = 'throttle';
      const g = governor.check();
      if (!g.ok) throw new MuseError(g.code, g.message, { retryAfterMs: g.retryAfterMs });

      // 5. Muse API client (text-only, structured output, no tools). One retry for transient faults only.
      stage = 'call';
      client ??= createMetaClient({
        apiKey: cfg.apiKey, baseUrl: pf.baseUrl, fetchImpl, timeoutMs: cfg.timeoutMs,
        maxRequestBodyBytes: cfg.maxRequestBodyBytes, maxHttpResponseBytes: cfg.maxHttpResponseBytes, allowLoopbackForTests,
      });
      const body = buildRequestBody({
        modelId: pf.modelId, messages: buildMessages(snap, mode, cfg.instructionRole),
        maxCompletionTokens: cfg.maxCompletionTokens, reasoningEffort: cfg.reasoningEffort,
      });
      let comp;
      for (let attempt = 0; attempt <= cfg.retries; attempt++) {
        governor.recordCall();
        ctx.attempts++;
        try { comp = await client.createChatCompletion(body); break; }
        catch (e) {
          if (e instanceof MuseError && RETRYABLE.has(e.code) && e.details?.noRetry !== true && attempt < cfg.retries) {
            const wait = Math.max(cfg.retryDelayMs, e.details?.retryAfterMs ?? 0);   // honour Meta's Retry-After before retrying
            if (wait > cfg.maxRetryWaitMs) throw e;                                  // asked to wait longer than we will block: fail closed
            await doSleep(wait);
            continue;
          }
          throw e;
        }
      }
      ctx.request_bytes = comp.requestBytes;
      ctx.response_bytes = comp.responseBytes;

      // 6. response validation (secondary defense; the boundary is the absence of any trading capability)
      stage = 'response';
      const ex = extractCompletion(comp.json);
      ctx.model_id_returned = ex.returnedModel;
      ctx.token_usage = ex.usage;
      ctx.estimated_cost_usd = estimateCostUsd(ex.usage, cfg.pricing);
      if (ctx.estimated_cost_usd != null) governor.recordSpend(ctx.estimated_cost_usd);
      must(checkReturnedModel(pf.modelId, ex.returnedModel));   // the reported model must be the configured one; never Contributor
      const vr = validateModelContent(ex.content, { snapshot: snap, mode });
      if (!vr.ok) {
        ctx.validation_result.forbidden_keys_found = vr.details?.forbidden_keys_found ?? [];
        throw new MuseError(vr.code, vr.message, vr.details ?? {});
      }
      ctx.validation_result.response_valid = true;
      ctx.validation_result.unsupported_claims_removed = vr.unsupported_claims_removed;
      ctx.validation_result.external_sources_dropped = vr.external_sources_dropped;
      ctx.response_hash = sha256(canonicalJson(vr.value));

      // 7. sanitized structured result
      const result = deepFreeze({
        schema_version: RESPONSE_SCHEMA_VERSION,
        request_id: `REQ-${ctx.snapshot_hash.slice(0, 8)}-${++seq}`,
        ...vr.value,
        model_metadata: {
          provider: cfg.provider, api: cfg.api, tier: pf.tier,
          model_id_configured: pf.modelId, model_id_returned: ex.returnedModel,
          prompt_version: ctx.prompt_version, prompt_sha256: ctx.prompt_sha256,
          reasoning_effort: cfg.reasoningEffort, max_completion_tokens: cfg.maxCompletionTokens,
          token_usage: ex.usage, tools_enabled: [],
        },
        validation: {
          schema_valid: true, forbidden_keys_found: [],
          unsupported_claims_removed: vr.unsupported_claims_removed, external_sources_dropped: vr.external_sources_dropped,
          stale_data_flag: false, validator_version: RESPONSE_VALIDATOR_VERSION,
        },
        cache: { hit: false },
        advisory_notice: 'ADVISORY RESEARCH ONLY. Not a trade instruction. Not an approval or rejection of any trade.',
      });
      cache.set(cacheKey, result);
      governor.recordSuccess();
      const audit = conclude(ctx, 'ACCEPTED', null);
      return { ok: true, result, audit };
    } catch (e) {
      const err = e instanceof MuseError ? e : new MuseError(ErrorCode.INTERNAL_ERROR, 'Unexpected internal error. The request failed closed.');
      try {
        if (stage === 'call') {
          if (err.code === ErrorCode.RATE_LIMITED) governor.imposeCooldown(err.details?.retryAfterMs ?? 60000);
          else {
            governor.recordFailure();
            if (err.details?.retryAfterMs) governor.imposeCooldown(err.details.retryAfterMs);   // 5xx with Retry-After: do not hammer the service
          }
        } else if (stage === 'response') governor.recordFailure();
      } catch { /* the governor must never mask the original failure */ }
      // A rejected reply still says which model answered and what the call cost. Record that (never the content).
      try {
        if (stage === 'response' && err.details) {
          if (ctx.model_id_returned == null && err.details.returnedModel !== undefined) ctx.model_id_returned = err.details.returnedModel;
          if (ctx.token_usage == null && err.details.usage) {
            ctx.token_usage = err.details.usage;
            ctx.estimated_cost_usd = estimateCostUsd(err.details.usage, cfg.pricing);
            if (ctx.estimated_cost_usd != null) governor.recordSpend(ctx.estimated_cost_usd);
          }
        }
      } catch { /* diagnostics must never mask the original failure */ }
      ctx.snapshot_id ??= safeSnapshotId(snapshot);
      const outcome = err.code === ErrorCode.INTERNAL_ERROR ? OUTCOME.internal : OUTCOME[stage];
      const audit = conclude(ctx, outcome, err);
      const out = { ok: false, error: { code: err.code, message: redactText(err.message, secrets) }, audit };
      if (err.details?.retryAfterMs != null) out.error.retry_after_ms = err.details.retryAfterMs;
      return out;
    }
  }

  function describe() {
    return Object.freeze({
      adapter_version: ADAPTER_VERSION, provider: cfg.provider, api: cfg.api,
      model_id_configured: typeof cfg.modelId === 'string' ? cfg.modelId.slice(0, 64) : null,
      tier: typeof cfg.modelId === 'string' && Object.hasOwn(ALLOWED_MODELS, cfg.modelId) ? ALLOWED_MODELS[cfg.modelId].tier : null,
      base_url: cfg.baseUrl, credential_configured: cfg.apiKey !== null, credential: cfg.apiKey ? '[REDACTED]' : null,
      tools_enabled: [], accepted_data_origin: 'SYNTHETIC_TEST_FIXTURE',
    });
  }

  return Object.freeze({ analyze, describe, auditLog: log });
}
