// The isolated Muse adapter. Flow (M2):
//   synthetic snapshot -> config preflight -> snapshot validation -> cache/limits -> Muse API client
//   -> response validation -> sanitized structured result -> audit record
//
// This module has NO import of, reference to, or path toward: a broker, Robinhood, order tools, the Trade Gate,
// the six agents, Decision Records, the learning engine, Sentinel, or any account state. It accepts one input
// (a synthetic snapshot object) and returns plain data. Every failure is caught and returned; nothing throws out.
import { ErrorCode, MuseError, RETRYABLE } from './errors.js';
import { redactText } from './redact.js';
import { ADAPTER_VERSION, TCC_PATH_VERSION, resolveConfig, preflight } from './config.js';
import { ALLOWED_MODELS, checkReturnedModel } from './allowlist.js';
import { validateSnapshot, assessFreshness, SNAPSHOT_VALIDATOR_VERSION } from './snapshot-schema.js';
import { validateModelContent, RESPONSE_VALIDATOR_VERSION, RESPONSE_SCHEMA_VERSION } from './response-schema.js';
import { PROMPT_VERSIONS, promptSha256, buildMessages } from './prompts.js';
import { ResponseCache, CallGovernor, estimateCostUsd } from './limits.js';
import { createMetaClient, buildRequestBody, extractCompletion, assertBodyAllowed, serializeBody, readEnvelopeDiagnostics, ENDPOINT_PATH } from './client.js';
import { AuditLog, buildAuditRecord, buildTccAuditRecord, canonicalJson, sha256 } from './audit.js';
import { deepFreeze } from './structure.js';
import { isPlainObject } from './detectors.js';
import { isValidIsoUtc } from './validate-kit.js';
import { isTccProfile, validateTccSnapshot, assessTccFreshness, TCC_VALIDATOR_VERSION, TCC_SCHEMA, TCC_SCHEMA_VERSION, TCC_DATA_ORIGIN } from './tcc-snapshot-schema.js';
import { TCC_PROMPT_VERSIONS, tccPromptSha256, buildTccMessages } from './prompts.js';
import { validateTccModelContent, MODEL_JSON_SCHEMA_TCC, TCC_RESPONSE_SCHEMA_VERSION, TCC_RESPONSE_VALIDATOR_VERSION } from './response-schema.js';
import { TCC_TEXT_POLICY_VERSION } from './tcc-text-templates.js';

// M3B policy for real-derived TCC snapshots (approved decisions 5 and 11). Fixed in code: no configuration can loosen it.
export const TCC_POLICY = Object.freeze({ retries: 0, cacheEnabled: false, dailyCap: 3, approvalTtlMs: 10 * 60 * 1000 });
const APPROVAL_KEYS = Object.freeze(['approval_id', 'expires_at', 'issued_at', 'payload_sha256', 'snapshot_sha256']);
const TCC_OUTCOME = Object.freeze({
  config: 'BLOCKED_CONFIG', request: 'REJECTED_REQUEST', approval: 'BLOCKED_APPROVAL', audit: 'BLOCKED_AUDIT',
  throttle: 'THROTTLED', call: 'FAILED_CALL', response: 'REJECTED_RESPONSE',
});
const utcDay = ms => new Date(ms).toISOString().slice(0, 10);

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
  env = {}, overrides = {}, fetchImpl, now = () => Date.now(), sleep, auditLog, auditSink = null, allowLoopbackForTests = false,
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

  async function analyze(snapshot, options = {}) {
    // M3B: a sanitized TCC snapshot takes its own, stricter path, and ONLY when the environment flag is exactly "1".
    // With the flag off, TCC snapshots go down the unchanged M2 path below and are refused exactly as before.
    if (cfg.tccSnapshotsEnabled === true && isTccProfile(snapshot)) return analyzeTcc(snapshot, options);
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

  // ------------------------------------------------------------------------------------------------------------------
  // M3B: sanitized TCC snapshots.
  const tccUsedApprovals = new Set();
  const tccSentByDay = new Map();

  // Validation, freshness and exact request construction. No network, no credential. Used by the dry run and by analyzeTcc.
  function buildTcc(snapshot, pf, ctx) {
    const v = validateTccSnapshot(snapshot);
    if (!v.ok) throw new MuseError(v.code, v.message, v.details ?? {});
    const { snapshot: snap, canonical, sha256: snapSha, bytes, declaredPromptVersion } = v.value;
    Object.assign(ctx, { snapshot_id: snap.snapshot_id, snapshot_sha256: snapSha, snapshot_bytes: bytes, snapshot_schema_version: snap.schema_version, declared_prompt_version: declaredPromptVersion });
    const f = assessTccFreshness(snap, now());
    if (Number.isFinite(f.details?.ageMs ?? f.value?.ageMs)) ctx.freshness_age_s = Math.round((f.details?.ageMs ?? f.value.ageMs) / 1000);
    if (!f.ok) throw new MuseError(f.code, f.message);
    ctx.validation_result.request_valid = true;
    const mode = 'ADVERSARIAL';
    const body = buildRequestBody({
      modelId: pf.modelId, messages: buildTccMessages(canonical, snapSha, mode, cfg.instructionRole),
      maxCompletionTokens: cfg.maxCompletionTokens, reasoningEffort: cfg.reasoningEffort, schema: MODEL_JSON_SCHEMA_TCC, schemaName: 'muse_review_tcc',
    });
    // Privacy controls are verified on the finished body, not assumed: exactly false store, no tool/search/state fields.
    try { assertBodyAllowed(body); } catch (e) { throw new MuseError(ErrorCode.PRIVACY_CONTROL_FAILED, `Required privacy controls could not be enforced: ${e.message}`); }
    if (body.store !== false || ['tools', 'tool_choice', 'functions', 'function_call', 'web_search_options', 'parallel_tool_calls', 'previous_response_id', 'metadata', 'user'].some(k => Object.hasOwn(body, k))) {
      throw new MuseError(ErrorCode.PRIVACY_CONTROL_FAILED, 'Required privacy controls could not be enforced. Nothing was sent.');
    }
    const payload = serializeBody(body);
    const payloadBytes = Buffer.byteLength(payload);
    if (payloadBytes > cfg.maxRequestBodyBytes) throw new MuseError(ErrorCode.REQUEST_TOO_LARGE, `Request body is ${payloadBytes} bytes; the limit is ${cfg.maxRequestBodyBytes}.`);
    const payloadSha = sha256(payload);
    Object.assign(ctx, { mode, prompt_version_used: TCC_PROMPT_VERSIONS[mode], prompt_sha256: tccPromptSha256(mode), request_payload_sha256: payloadSha, request_bytes: payloadBytes,
      store_false_sent: true, store_false_status: 'REQUEST_SIDE_ENFORCED' });
    return { snap, snapSha, body, payloadSha, payloadBytes, mode };
  }

  function tccContext(t0) {
    return {
      t0, request_timestamp: new Date(t0).toISOString(), adapter_version: ADAPTER_VERSION, tcc_path_version: TCC_PATH_VERSION, data_origin: TCC_DATA_ORIGIN,
      snapshot_schema: TCC_SCHEMA, snapshot_schema_version: TCC_SCHEMA_VERSION, provider: cfg.provider, api: cfg.api, tier: null,
      model_id_configured: cfg.modelId, model_id_returned: null, endpoint: `${cfg.baseUrl}${ENDPOINT_PATH}`,
      approval_id: null, approval_bound: false, store_false_sent: false, store_false_status: 'NOT_REACHED',
      retries_allowed: TCC_POLICY.retries, attempts: 0, cache_used: false,
      validator_versions: { snapshot: TCC_VALIDATOR_VERSION, text_policy: TCC_TEXT_POLICY_VERSION, response: TCC_RESPONSE_VALIDATOR_VERSION },
      validation_result: { request_valid: false, response_valid: false, forbidden_keys_found: [], unsupported_claims_removed: 0 },
    };
  }

  function checkApproval(a, snapSha, paySha, t) {
    if (!isPlainObject(a) || Object.keys(a).sort().join(',') !== APPROVAL_KEYS.join(',')) throw new MuseError(ErrorCode.APPROVAL_MISSING, 'An explicit approval is required for this exact snapshot and payload. Nothing was sent.');
    const hex64 = /^[0-9a-f]{64}$/;
    if (typeof a.approval_id !== 'string' || !/^APR-[0-9a-f]{16}$/.test(a.approval_id) || !hex64.test(a.snapshot_sha256) || !hex64.test(a.payload_sha256) ||
        !isValidIsoUtc(a.issued_at) || !isValidIsoUtc(a.expires_at)) {
      throw new MuseError(ErrorCode.APPROVAL_MISSING, 'The approval is malformed. Nothing was sent.');
    }
    if (a.snapshot_sha256 !== snapSha) throw new MuseError(ErrorCode.APPROVAL_MISMATCH, 'The approval is for a different snapshot. Nothing was sent.');
    if (a.payload_sha256 !== paySha) throw new MuseError(ErrorCode.APPROVAL_MISMATCH, 'The approval is for a different request payload. Nothing was sent.');
    const iss = Date.parse(a.issued_at), exp = Date.parse(a.expires_at);
    if (!(exp > iss) || exp - iss > TCC_POLICY.approvalTtlMs) throw new MuseError(ErrorCode.APPROVAL_EXPIRED, 'The approval window is invalid (it must be at most 10 minutes). Nothing was sent.');
    if (t < iss) throw new MuseError(ErrorCode.APPROVAL_EXPIRED, 'The approval is not valid yet. Nothing was sent.');
    if (t > exp) throw new MuseError(ErrorCode.APPROVAL_EXPIRED, 'The approval has expired. Nothing was sent.');
  }

  // The sink must be able to prove an approval was issued (findApproval), detect reuse, count sends, and append records.
  const sinkOk = s => s && ['appendPreSend', 'appendFinal', 'isApprovalUsed', 'countPreSendOnDay', 'findApproval'].every(m => typeof s[m] === 'function');
  // Private snapshot of the caller's approval (own enumerable fields only), so it cannot change between checks.
  const copyApproval = a => (isPlainObject(a) ? Object.freeze(Object.fromEntries(Object.keys(a).map(k => [k, a[k]]))) : a);

  async function analyzeTcc(snapshot, options) {
    const t0 = now();
    const ctx = tccContext(t0);
    let stage = 'config';
    let preSendWritten = false;
    const record = (outcome, err) => {
      const t1 = now();
      return buildTccAuditRecord({ ...ctx, audit_phase: 'FINAL', outcome, failure_code: err ? err.code : null, failure_reason: err ? redactText(err.message, secrets) : null,
        response_timestamp: new Date(t1).toISOString(), latency_ms: t1 - t0 }, secrets);
    };
    try {
      const pf = must(preflight(cfg, { allowLoopbackForTests }));
      ctx.tier = pf.tier;
      if (!cfg.tccSnapshotsEnabled) throw new MuseError(ErrorCode.REAL_DATA_REFUSED, 'TCC snapshots are disabled.');

      stage = 'request';
      const b = buildTcc(snapshot, pf, ctx);

      stage = 'approval';
      const approval = copyApproval(options?.approval);
      checkApproval(approval, b.snapSha, b.payloadSha, now());
      ctx.approval_id = approval.approval_id;
      ctx.approval_bound = true;

      stage = 'audit';
      if (!sinkOk(auditSink)) throw new MuseError(ErrorCode.AUDIT_FAILED, 'No durable audit sink is configured. Nothing was sent.');
      let persisted, used, sentToday;
      try {
        persisted = await auditSink.findApproval(ctx.approval_id);
        used = await auditSink.isApprovalUsed(ctx.approval_id);
        sentToday = await auditSink.countPreSendOnDay(utcDay(t0));
      } catch { throw new MuseError(ErrorCode.AUDIT_FAILED, 'The audit sink could not be read. Nothing was sent.'); }
      stage = 'approval';
      // The approval must have been ISSUED through the durable audit sink, not merely constructed by the caller.
      if (persisted === null || persisted === undefined) {
        throw new MuseError(ErrorCode.APPROVAL_MISSING, 'This approval was not issued through the audit sink. Nothing was sent.');
      }
      if (!isPlainObject(persisted) || Object.keys(persisted).sort().join(',') !== APPROVAL_KEYS.join(',') || APPROVAL_KEYS.some(k => persisted[k] !== approval[k])) {
        throw new MuseError(ErrorCode.APPROVAL_MISMATCH, 'The supplied approval does not match the approval recorded in the audit sink. Nothing was sent.');
      }
      if (used === true || tccUsedApprovals.has(ctx.approval_id)) throw new MuseError(ErrorCode.APPROVAL_REUSED, 'This approval has already been used. A new request needs a fresh approval. Nothing was sent.');
      stage = 'throttle';
      const today = Math.max(Number.isInteger(sentToday) ? sentToday : Infinity, tccSentByDay.get(utcDay(t0)) ?? 0);
      if (!(today < TCC_POLICY.dailyCap)) throw new MuseError(ErrorCode.DAILY_CAP_REACHED, `The daily limit of ${TCC_POLICY.dailyCap} real-derived Muse requests has been reached. Nothing was sent.`);
      const g = governor.check();
      if (!g.ok) throw new MuseError(g.code, g.message, { retryAfterMs: g.retryAfterMs });

      stage = 'audit';   // write-ahead: the PRE_SEND record must be durable before any byte leaves
      try { await auditSink.appendPreSend(buildTccAuditRecord({ ...ctx, audit_phase: 'PRE_SEND', outcome: 'PENDING_SEND' }, secrets)); }
      catch { throw new MuseError(ErrorCode.AUDIT_FAILED, 'The pre-send audit record could not be written. Nothing was sent.'); }
      preSendWritten = true;
      tccUsedApprovals.add(ctx.approval_id);
      tccSentByDay.set(utcDay(t0), (tccSentByDay.get(utcDay(t0)) ?? 0) + 1);

      stage = 'call';   // exactly ONE attempt: retries are 0 for real-derived snapshots, and there is no cache
      client ??= createMetaClient({
        apiKey: cfg.apiKey, baseUrl: pf.baseUrl, fetchImpl, timeoutMs: cfg.timeoutMs,
        maxRequestBodyBytes: cfg.maxRequestBodyBytes, maxHttpResponseBytes: cfg.maxHttpResponseBytes, allowLoopbackForTests,
      });
      governor.recordCall();
      ctx.attempts = 1;
      const comp = await client.createChatCompletion(b.body, { expectedPayloadSha256: b.payloadSha });
      Object.assign(ctx, { response_bytes: comp.responseBytes, http_status: comp.status, provider_request_id: comp.providerRequestId });

      stage = 'response';
      const diag = readEnvelopeDiagnostics(comp.json);
      Object.assign(ctx, { finish_reason: diag.finishReason, tool_calls_count: diag.toolCallsCount });
      const ex = extractCompletion(comp.json);
      ctx.model_id_returned = ex.returnedModel;
      ctx.token_usage = ex.usage;
      ctx.estimated_cost_usd = estimateCostUsd(ex.usage, cfg.pricing);
      if (ctx.estimated_cost_usd != null) governor.recordSpend(ctx.estimated_cost_usd);
      must(checkReturnedModel(pf.modelId, ex.returnedModel));
      const vr = validateTccModelContent(ex.content, { snapshot: b.snap, mode: b.mode });
      if (!vr.ok) { ctx.validation_result.forbidden_keys_found = vr.details?.forbidden_keys_found ?? []; throw new MuseError(vr.code, vr.message, vr.details ?? {}); }
      ctx.validation_result.response_valid = true;
      ctx.validation_result.unsupported_claims_removed = vr.unsupported_claims_removed;
      ctx.response_hash = sha256(canonicalJson(vr.value));

      const result = deepFreeze({
        schema_version: TCC_RESPONSE_SCHEMA_VERSION,
        ...vr.value,
        model_metadata: { provider: cfg.provider, api: cfg.api, tier: pf.tier, model_id_configured: pf.modelId, model_id_returned: ex.returnedModel,
          prompt_version: ctx.prompt_version_used, prompt_sha256: ctx.prompt_sha256, reasoning_effort: cfg.reasoningEffort, max_completion_tokens: cfg.maxCompletionTokens,
          token_usage: ex.usage, tools_enabled: [] },
        provenance: { snapshot_sha256: b.snapSha, request_payload_sha256: b.payloadSha, approval_id: ctx.approval_id },
        validation: { schema_valid: true, unsupported_claims_removed: vr.unsupported_claims_removed, validator_version: TCC_RESPONSE_VALIDATOR_VERSION },
        advisory_notice: 'ADVISORY RESEARCH ONLY. Untrusted model output. Not a trade instruction. Not an approval or rejection of any trade.',
      });
      governor.recordSuccess();
      const audit = record('ACCEPTED', null);
      log.append(audit);
      try { await auditSink.appendFinal(audit); }
      catch {   // post-response audit failure withholds the result
        const err = new MuseError(ErrorCode.AUDIT_FAILED, 'The final audit record could not be written. The result is withheld.');
        return { ok: false, error: { code: err.code, message: err.message }, audit };
      }
      return { ok: true, result, audit };
    } catch (e) {
      const err = e instanceof MuseError ? e : new MuseError(ErrorCode.INTERNAL_ERROR, 'Unexpected internal error. The request failed closed.');
      try {
        if (stage === 'call') { if (err.code === ErrorCode.RATE_LIMITED) governor.imposeCooldown(err.details?.retryAfterMs ?? 60000); else governor.recordFailure(); }
        else if (stage === 'response') governor.recordFailure();
        if (err.details) {
          if (err.details.status !== undefined && ctx.http_status == null) ctx.http_status = err.details.status;
          if (err.details.providerRequestId !== undefined && ctx.provider_request_id == null) ctx.provider_request_id = err.details.providerRequestId;
          if (err.details.responseBytes !== undefined && ctx.response_bytes == null) ctx.response_bytes = err.details.responseBytes;
          if (stage === 'response' && ctx.model_id_returned == null && err.details.returnedModel !== undefined) ctx.model_id_returned = err.details.returnedModel;
          if (stage === 'response' && ctx.token_usage == null && err.details.usage) {
            ctx.token_usage = err.details.usage;
            ctx.estimated_cost_usd = estimateCostUsd(err.details.usage, cfg.pricing);
            if (ctx.estimated_cost_usd != null) governor.recordSpend(ctx.estimated_cost_usd);
          }
        }
      } catch { /* diagnostics must never mask the original failure */ }
      const outcome = err.code === ErrorCode.INTERNAL_ERROR ? OUTCOME.internal : TCC_OUTCOME[stage];
      const audit = record(outcome, err);
      log.append(audit);
      if (sinkOk(auditSink) && (preSendWritten || stage !== 'audit')) { try { await auditSink.appendFinal(audit); } catch { /* the request already failed closed */ } }
      const out = { ok: false, error: { code: err.code, message: redactText(err.message, secrets) }, audit };
      if (err.details?.retryAfterMs != null) out.error.retry_after_ms = err.details.retryAfterMs;
      return out;
    }
  }

  // Offline preparation for the dry run: validates, checks freshness and returns the exact request that WOULD be sent.
  // It never sends, never needs a credential, and never reads the environment beyond the resolved configuration.
  function prepareTccRequest(snapshot) {
    const ctx = tccContext(now());
    try {
      const pf = must(preflight(cfg, { allowLoopbackForTests, requireKey: false }));
      if (!cfg.tccSnapshotsEnabled) throw new MuseError(ErrorCode.REAL_DATA_REFUSED, 'TCC snapshots are disabled.');
      if (!isTccProfile(snapshot)) throw new MuseError(ErrorCode.REAL_DATA_REFUSED, 'Not an approved TCC_MUSE_SNAPSHOT v2/v3 profile.');
      const b = buildTcc(snapshot, pf, ctx);
      return deepFreeze({ ok: true, endpoint: ctx.endpoint, model: pf.modelId, snapshot_sha256: b.snapSha, snapshot_bytes: ctx.snapshot_bytes,
        payload_sha256: b.payloadSha, payload_bytes: b.payloadBytes, body: JSON.parse(serializeBody(b.body)), freshness_age_s: ctx.freshness_age_s,
        declared_prompt_version: ctx.declared_prompt_version, prompt_version_used: ctx.prompt_version_used, prompt_sha256: ctx.prompt_sha256,
        retries_allowed: TCC_POLICY.retries, cache_used: false, store_false_status: ctx.store_false_status });
    } catch (e) {
      const err = e instanceof MuseError ? e : new MuseError(ErrorCode.INTERNAL_ERROR, 'Unexpected internal error.');
      return deepFreeze({ ok: false, error: { code: err.code, message: redactText(err.message, secrets) }, snapshot_sha256: ctx.snapshot_sha256 ?? null, freshness_age_s: ctx.freshness_age_s ?? null });
    }
  }

  function describe() {
    return Object.freeze({
      adapter_version: ADAPTER_VERSION, provider: cfg.provider, api: cfg.api,
      model_id_configured: typeof cfg.modelId === 'string' ? cfg.modelId.slice(0, 64) : null,
      tier: typeof cfg.modelId === 'string' && Object.hasOwn(ALLOWED_MODELS, cfg.modelId) ? ALLOWED_MODELS[cfg.modelId].tier : null,
      base_url: cfg.baseUrl, credential_configured: cfg.apiKey !== null, credential: cfg.apiKey ? '[REDACTED]' : null,
      tools_enabled: [], accepted_data_origin: 'SYNTHETIC_TEST_FIXTURE',
      tcc_snapshots_enabled: cfg.tccSnapshotsEnabled === true, tcc_path_version: TCC_PATH_VERSION,
      tcc_policy: { retries: TCC_POLICY.retries, cache: TCC_POLICY.cacheEnabled, daily_cap: TCC_POLICY.dailyCap, approval_ttl_ms: TCC_POLICY.approvalTtlMs },
    });
  }

  return Object.freeze({ analyze, prepareTccRequest, describe, auditLog: log });
}
