// Meta Model API client (Chat Completions). POST https://api.meta.ai/v1/chat/completions with a Bearer key.
// This client can only do ONE thing: send a text-only chat completion with a structured-output schema.
// It has no tool, function, MCP, file, computer-use or web-search capability, and it never follows redirects.
import { createHash } from 'node:crypto';
import { ErrorCode, MuseError } from './errors.js';
import { checkBaseUrl } from './config.js';
import { isPlainObject } from './detectors.js';
import { MODEL_JSON_SCHEMA } from './response-schema.js';

// WHITELIST of request-body keys. Anything else (tools, tool_choice, functions, mcp, files, web_search_options, ...) is refused.
export const ALLOWED_BODY_KEYS = Object.freeze(['model', 'messages', 'max_completion_tokens', 'reasoning_effort', 'response_format', 'store']);
const ALLOWED_ROLES = new Set(['developer', 'system', 'user']);
export const ENDPOINT_PATH = '/chat/completions';

export function buildRequestBody({ modelId, messages, maxCompletionTokens, reasoningEffort, schema = MODEL_JSON_SCHEMA, schemaName = 'muse_review' }) {
  return {
    model: modelId,
    messages,
    max_completion_tokens: maxCompletionTokens,
    reasoning_effort: reasoningEffort,
    response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
    store: false,   // documented default is false; sent explicitly so no request or output is stored for Meta's distillation/evals products
  };
}

export function assertBodyAllowed(body) {
  if (!isPlainObject(body)) throw new MuseError(ErrorCode.INTERNAL_ERROR, 'Request body must be an object.');
  for (const k of Object.keys(body)) {
    if (!ALLOWED_BODY_KEYS.includes(k)) throw new MuseError(ErrorCode.INTERNAL_ERROR, `Request body key "${k}" is not permitted (no tools, functions, MCP, files or web search).`);
  }
  if (!Array.isArray(body.messages) || body.messages.some(m => !isPlainObject(m) || !ALLOWED_ROLES.has(m.role) || typeof m.content !== 'string')) {
    throw new MuseError(ErrorCode.INTERNAL_ERROR, 'Messages must be plain text with developer, system or user roles only.');
  }
  if (body.store !== false) throw new MuseError(ErrorCode.INTERNAL_ERROR, 'store must be explicitly false (no server-side storage of requests or outputs).');
  if (!isPlainObject(body.response_format) || body.response_format.type !== 'json_schema') {
    throw new MuseError(ErrorCode.INTERNAL_ERROR, 'response_format must be a json_schema.');
  }
}

// M3B: the exact bytes that go on the wire, and their hash. Approval binds to this hash; the client re-checks it before fetch.
export const serializeBody = body => JSON.stringify(body);
export const payloadSha256 = body => createHash('sha256').update(serializeBody(body)).digest('hex');

function parseRetryAfter(v) {
  if (v == null) return undefined;
  const n = Number(v);
  if (Number.isFinite(n) && n >= 0) return Math.min(n * 1000, 3600000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.min(Math.max(0, t - Date.now()), 3600000) : undefined;
}
const SAFE_TOKEN = /^[A-Za-z0-9_.-]{1,48}$/;
function providerErrorInfo(text) {
  try {
    const e = JSON.parse(text)?.error;
    if (!isPlainObject(e)) return {};
    return {
      provider_error_type: typeof e.type === 'string' && SAFE_TOKEN.test(e.type) ? e.type : undefined,
      provider_error_code: typeof e.code === 'string' && SAFE_TOKEN.test(e.code) ? e.code : undefined,
    };
  } catch { return {}; }
}

async function readCapped(res, maxBytes) {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new MuseError(ErrorCode.RESPONSE_TOO_LARGE, `Provider response exceeds ${maxBytes} bytes.`);
  if (!res.body) return { text: '', bytes: 0 };
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { try { await reader.cancel(); } catch { /* ignore */ } throw new MuseError(ErrorCode.RESPONSE_TOO_LARGE, `Provider response exceeds ${maxBytes} bytes.`); }
    chunks.push(Buffer.from(value));
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes: total };
}

export function createMetaClient({ apiKey, baseUrl, fetchImpl, timeoutMs, maxRequestBodyBytes, maxHttpResponseBytes, allowLoopbackForTests = false }) {
  const base = checkBaseUrl(baseUrl, allowLoopbackForTests);
  if (!base.ok) throw new MuseError(base.code, base.message);
  const endpoint = `${base.value}${ENDPOINT_PATH}`;
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') throw new MuseError(ErrorCode.CONFIG_INVALID, 'No fetch implementation is available.');

  async function createChatCompletion(body, { expectedPayloadSha256 } = {}) {
    assertBodyAllowed(body);
    const payload = serializeBody(body);
    const requestBytes = Buffer.byteLength(payload);
    if (requestBytes > maxRequestBodyBytes) throw new MuseError(ErrorCode.REQUEST_TOO_LARGE, `Request body is ${requestBytes} bytes; the limit is ${maxRequestBodyBytes}.`);
    const sentSha = createHash('sha256').update(payload).digest('hex');
    if (expectedPayloadSha256 !== undefined && sentSha !== expectedPayloadSha256) {
      throw new MuseError(ErrorCode.APPROVAL_MISMATCH, 'The request about to be sent is not byte-identical to the approved payload. Nothing was sent.');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const timeoutError = () => new MuseError(ErrorCode.TIMEOUT, `Muse did not respond within ${timeoutMs} ms.`);
    try {
      let res;
      try {
        res = await doFetch(endpoint, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey.reveal()}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: payload,
          redirect: 'error',                 // never follow a redirect: it could carry the credential elsewhere
          signal: controller.signal,
        });
      } catch (e) {
        if (controller.signal.aborted || e?.name === 'AbortError') throw timeoutError();
        throw new MuseError(ErrorCode.SERVICE_UNAVAILABLE, 'Muse service is unreachable.');
      }

      let text, bytes;
      try { ({ text, bytes } = await readCapped(res, maxHttpResponseBytes)); }
      catch (e) {
        if (e instanceof MuseError) throw e;
        if (controller.signal.aborted || e?.name === 'AbortError') throw timeoutError();
        throw new MuseError(ErrorCode.SERVICE_UNAVAILABLE, 'Muse response could not be read.');
      }

      const status = res.status;
      const rid = res.headers.get('x-request-id');
      const providerRequestId = typeof rid === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(rid) ? rid : null;
      if (status === 200) {
        let json;
        try { json = JSON.parse(text); } catch { throw new MuseError(ErrorCode.RESPONSE_MALFORMED, 'Provider response is not valid JSON.', { status, providerRequestId, responseBytes: bytes }); }
        return { status, json, requestBytes, responseBytes: bytes, payloadSha256: sentSha, providerRequestId };
      }
      const info = { ...providerErrorInfo(text), providerRequestId, responseBytes: bytes };
      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
      if (status === 401 || status === 403) throw new MuseError(ErrorCode.AUTH_FAILED, `Muse rejected the credential or permissions (HTTP ${status}).`, { status, ...info });
      if (status === 429) throw new MuseError(ErrorCode.RATE_LIMITED, 'Muse rate limit reached (HTTP 429).', { status, retryAfterMs, ...info });
      if (status === 504) throw new MuseError(ErrorCode.TIMEOUT, 'Muse gateway timeout (HTTP 504). Not retried.', { status, noRetry: true, ...info });
      if (status >= 500) throw new MuseError(ErrorCode.SERVICE_UNAVAILABLE, `Muse service error (HTTP ${status}).`, { status, retryAfterMs, ...info });
      throw new MuseError(ErrorCode.HTTP_ERROR, `Muse returned HTTP ${status}.`, { status, ...info });
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.freeze({ createChatCompletion, endpoint });
}

// Model and usage are read from the envelope FIRST and attached to every rejection, so the audit record can say which model
// answered and what the call cost even when the reply itself is rejected (truncated, refused, ...). The content is never attached.
function readEnvelopeMeta(json) {
  if (!isPlainObject(json)) return { returnedModel: null, usage: null };
  const returnedModel = typeof json.model === 'string' && /^[A-Za-z0-9._\/-]{1,80}$/.test(json.model) ? json.model : null;
  const u = isPlainObject(json.usage) ? json.usage : null;
  const int = v => (Number.isInteger(v) && v >= 0 ? v : null);   // explicit null, so audit JSON keeps the field
  const usage = u ? {
    prompt_tokens: int(u.prompt_tokens), completion_tokens: int(u.completion_tokens),
    cached_tokens: int(u.prompt_tokens_details?.cached_tokens),
    reasoning_tokens: int(u.completion_tokens_details?.reasoning_tokens),   // counts toward max_completion_tokens
  } : null;
  return { returnedModel, usage };
}

// Pull the assistant text and metadata out of a chat.completion payload, refusing anything unexpected.
export function extractCompletion(json) {
  const meta = readEnvelopeMeta(json);
  const reject = (code, message) => new MuseError(code, message, meta);
  if (!isPlainObject(json)) throw reject(ErrorCode.RESPONSE_MALFORMED, 'Provider payload is not an object.');
  const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
  if (!isPlainObject(choice) || !isPlainObject(choice.message)) throw reject(ErrorCode.RESPONSE_MALFORMED, 'Provider payload has no assistant message.');
  const msg = choice.message;
  if ((Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) || (msg.tool_calls != null && !Array.isArray(msg.tool_calls)) || msg.function_call != null) {
    throw reject(ErrorCode.TOOL_CALL_RETURNED, 'Muse returned a tool call although no tools were offered. Rejected.');
  }
  if (Array.isArray(msg.annotations) && msg.annotations.length > 0) {
    throw reject(ErrorCode.TOOL_CALL_RETURNED, 'Muse returned search citations although search is not enabled. Rejected.');
  }
  if (typeof msg.refusal === 'string' && msg.refusal.length > 0) throw reject(ErrorCode.MODEL_REFUSED, 'Muse refused the request.');
  const fr = choice.finish_reason;
  if (fr === 'length') throw reject(ErrorCode.RESPONSE_TRUNCATED, 'Muse output was cut off at the token limit. Rejected.');
  if (fr === 'content_filter') throw reject(ErrorCode.MODEL_REFUSED, 'Muse output was blocked by a content filter.');
  if (fr === 'tool_calls' || fr === 'function_call') throw reject(ErrorCode.TOOL_CALL_RETURNED, 'Muse tried to call a tool. Rejected.');
  if (fr !== 'stop') throw reject(ErrorCode.RESPONSE_MALFORMED, 'Muse finished for an unexpected reason.');
  if (typeof msg.content !== 'string') throw reject(ErrorCode.RESPONSE_MALFORMED, 'Muse message has no text content.');
  return { content: msg.content, ...meta };
}

// M3B diagnostics for the audit record (never content): the finish reason and how many tool calls the reply attempted.
export function readEnvelopeDiagnostics(json) {
  try {
    const choice = isPlainObject(json) && Array.isArray(json.choices) ? json.choices[0] : undefined;
    const msg = isPlainObject(choice) && isPlainObject(choice.message) ? choice.message : {};
    const fr = isPlainObject(choice) && typeof choice.finish_reason === 'string' && /^[a-z_]{1,32}$/.test(choice.finish_reason) ? choice.finish_reason : null;
    const tc = Array.isArray(msg.tool_calls) ? msg.tool_calls.length : msg.tool_calls != null || msg.function_call != null ? 1 : 0;
    return { finishReason: fr, toolCallsCount: tc };
  } catch { return { finishReason: null, toolCallsCount: null }; }
}
