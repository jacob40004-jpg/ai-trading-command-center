# Meta Model API compatibility record (M2.5)

Isolated adapter. Synthetic fixtures only. Not connected to the TCC, any broker, or any account.
Reviewed against Meta's first-party documentation on 2026-09-30 (pages opened, not search snippets):

- https://dev.meta.ai/docs/protocols/chat-completions
- https://dev.meta.ai/docs/api-reference/chat-completions/schemas
- https://dev.meta.ai/docs/structured-output
- https://dev.meta.ai/docs/reasoning
- https://dev.meta.ai/docs/prompt-caching
- https://dev.meta.ai/docs/models
- https://dev.meta.ai/docs/error-handling
- https://dev.meta.ai/docs/pricing-rate-limits
- https://dev.meta.ai/docs/api-reference and https://dev.meta.ai/docs/overview

## Privacy stance (deliberately conservative)
- **Standard tier:** Meta states prompts and completions are not used to train Meta models.
- **Not assumed:** confidentiality or zero data retention. The pages reviewed do not describe retention, logging,
  abuse-monitoring or human-review terms for the Standard tier, and no zero-data-retention feature is assumed active.
  Treat anything sent as potentially retained and processed under Meta's current terms.
- **Prompt caching cannot be turned off.** Meta caches repeated prompt prefixes automatically (in memory by default).
  The adapter never asks for extended retention.
- Only the synthetic fixture may cross this boundary in M2 and M2.5.

## Model
`muse-spark-1.3` remains the single allowed, pinned candidate. Meta documents it as the latest version, Standard tier,
"recommended for new work", and the default model in its examples. `muse-spark-1.2` and `muse-spark-1.1` are also documented
Standard models and are deliberately NOT added. Contributor IDs (`muse-spark-1.3-contributor`, `muse-spark-1.2-contributor`)
remain blocked, at configuration time and again on the model ID the API reports.

## Verification matrix
| # | Item | Meta documents | Adapter | Result |
|---|---|---|---|---|
| 1 | Base URL | `https://api.meta.ai/v1` | pinned; loopback only when a test opts in | matches |
| 2 | Authentication | `Authorization: Bearer <key>`; key format `LLM\|id\|secret`; 401 `authentication_error` | Bearer header; key wrapped in `Secret`; redacted everywhere | matches |
| 3 | Endpoint | `POST /v1/chat/completions` | same | matches |
| 4 | Request schema | `model`, `messages` required; roles developer/system/user/assistant/tool; content string or parts | body whitelisted to 6 keys; roles developer + user; string content | matches |
| 5 | Structured output | `response_format: {type:"json_schema", json_schema:{name,schema,strict}}`; strict subset: root object, `additionalProperties:false`, all properties required, no allOf/oneOf, no recursion; depth <= 10 | identical shape; schema verified against every strict rule and size limit by test | matches |
| 6 | Reasoning | top-level `reasoning_effort`; `none` returns HTTP 400 on Muse Spark; `max` exists for 1.3 Standard | `low`; `none` cannot be configured; `max` not enabled | matches |
| 7 | Output-token cap | `max_completion_tokens`; `max_tokens` deprecated; `max_output_tokens` is Responses-only and rejected; cap covers reasoning + visible output | `max_completion_tokens` only (6000 default since M2.6B, hard ceiling 8000) | matches; see the M2.6 section |
| 8 | Response schema | `id, choices[].message{content,refusal,tool_calls?,annotations?,reasoning_content?}, finish_reason, model (required), usage{... details}` | parsed as documented; `reasoning_content` ignored; `reasoning_tokens` and `cached_tokens` captured | **changed** (reasoning tokens) |
| 9 | Errors | `{error:{message,type,param,code}}`; 400/401/402/403/404/413/429/500/503/504 | mapped to explicit codes; provider message text never surfaced | matches |
| 10 | Timeout / retry | 429 retry with backoff; 503 always retryable and carries `Retry-After` (honour it); 504 = non-streaming server time limit, do not simply retry | one retry for timeout/5xx; 429 and 504 never retried | **changed** (Retry-After honoured on 5xx, capped) |
| 11 | Prompt caching | automatic prefix caching; `prompt_cache_key` optional; `prompt_cache_retention` `in_memory`/`24h` hint; default in-memory | neither field is sent; stable instructions first, variable snapshot last | matches |
| 12 | Server-side persistence / state | Chat Completions is stateless; `store` (default false) persists output for distillation/evals; `metadata`, `user`, `safety_identifier`, `service_tier` exist; Responses API adds server-managed state | `store:false` sent explicitly and enforced; none of the others is ever sent; Chat Completions only | **changed** (explicit `store:false`) |
| 13 | Tools / search | `web_search_options` is not available on Chat Completions; search grounding is Responses-only; `annotations` carry citations | no tools, no search; non-empty `annotations` or any tool call is rejected | **changed** (annotations rejected) |
| 14 | Redirects | not documented | `redirect: 'error'` on every request | unchanged |
| 15 | Returned model ID | `model` = "ID of the model that generated the completion"; required | must equal the configured ID or `<id>-<dated suffix>`; missing, different or Contributor IDs are discarded | **changed** (`MODEL_MISMATCH`) |

## Changes made in M2.5 (isolated adapter only)
1. `store:false` is sent explicitly and the whitelist guard requires exactly `false`.
2. The model ID the API reports must match the configured model (new `MODEL_MISMATCH`); previously only Contributor was blocked, so a different Standard model would have been accepted silently.
3. `Retry-After` is honoured before the single retry (bounded by `maxRetryWaitMs`, default 15 s); a longer request fails closed and puts the adapter into a cooldown.
4. Non-empty `annotations` (search citations) are rejected.
5. `reasoning_tokens` is recorded in usage and the audit record.
6. Opt-in live smoke harness `scripts/live-smoke.mjs` (SKIPPED unless `MUSE_LIVE_SMOKE=1` and `META_MODEL_API_KEY` are set locally).

## Deliberately NOT sent
`safety_identifier` and `user` (user identifiers), `metadata`, `prompt_cache_key`, `prompt_cache_retention`, `service_tier`, `temperature`, `top_p`, `stop`, `logprobs`, `n`, `tools`, `tool_choice`, `web_search_options`, files, and anything Responses-API-specific.
Consequence of withholding `safety_identifier`: any Meta usage-policy enforcement cannot be scoped to an individual end user.

## Unresolved uncertainty
- **U1** No live call has been made from this environment (no credential, egress blocked). Wire compatibility is verified against documentation only.
- **U2** The exact non-streaming server time limit that triggers HTTP 504 is not stated in the pages reviewed.
- **U3** Whether the strict schema check accepts `"type": ["string","null"]` unions is not stated (the documented rules do not forbid them).
- **U4** Standard-tier retention, logging and human-review terms were not found in the pages reviewed.
- **U5** RESOLVED by the live run: at `low` effort, reasoning consumed the entire 2,500-token cap and the visible answer was empty (see the M2.6 section). The cap is now 6,000; whether that is enough is still empirical. Truncation fails closed (`RESPONSE_TRUNCATED`).
- **U6** Meta does not document whether the reported `model` can differ from the requested ID (aliases or snapshots). The adapter fails closed on any difference other than a dated suffix.
- **U7** Whether Chat Completions rejects unrecognized top-level fields is not stated; the adapter only sends documented fields.

## M2.6 live observation and the M2.6B change
**Observed (first and only live call, run from GitHub Codespaces, synthetic fixture only):** HTTP 200 in ~37.5 s; request 7,776 bytes;
response 427 bytes; `finish_reason` was `length`, so the adapter rejected it (`RESPONSE_TRUNCATED`) and the audit showed the returned model as null.

**Root cause:** Meta counts reasoning tokens against `max_completion_tokens` ("set the limit high enough to accommodate both").
At `reasoning_effort: low` the model spent the whole 2,500-token cap on reasoning before writing any JSON. A 427-byte response is
within ~18 bytes of an empty-content envelope (409 bytes in a local reproduction), while the smallest schema-valid reply alone is
410 bytes, so the visible answer was empty. The null model was an adapter artifact: the parser threw on `length` before reading the
envelope's `model` and `usage`.

**Change (smallest that addresses the cause):**
1. `max_completion_tokens` default 2,500 -> **6,000**, with hard bounds 100-8,000 enforced for every config source (previously only the environment was validated).
2. `timeoutMs` default 45 s -> **120 s** (bounds 100 ms-120 s). Observed speed is at least ~67 tokens/s, so a full 6,000-token generation is ~90 s; the old timeout would have cut it off first.
3. A rejected reply now still records the returned model, token usage (including reasoning tokens) and estimated cost in the audit record, and counts that spend. Never the content.

**Deliberately unchanged:** `reasoning_effort` (`low`), the response schema, both prompts, the allowlist, `store:false`, no tools, all validation. Tests pin the schema and prompt hashes.

**Why not the alternatives:** a smaller schema cannot help (the schema is ~3.4 KB of input and the smallest valid reply is ~125 tokens; the failure happened before any output). Lowering effort to `minimal` is the documented next lever but changes analysis depth that M4 will depend on, and there is no evidence yet of how much `low` actually needs; the retry's audit record will now provide that. Streaming is the documented remedy for the non-streaming time limit but is a larger design change.

**New uncertainty U8:** Meta documents a non-streaming server time limit (HTTP 504) without stating its value. 37.5 s succeeded. A reply that needs ~90 s may hit it; if so, the next options are `reasoning_effort: minimal` (config only) or streaming (code change).

## M3B additions (2026-09-30)

- No new provider parameters. The request body is still limited to `model`, `messages`, `max_completion_tokens`,
  `reasoning_effort`, `response_format`, `store` (whitelist enforced by the client for both paths).
- TCC requests use a second strict JSON schema, `muse_review_tcc` (response schema v2), which follows the same Meta
  structured-output rules as v1 (every object closed, every property required; checked by `test/14`).
- Captured from the response when Meta returns them: HTTP status, `x-request-id`, `finish_reason`, tool-call count,
  `usage` (prompt, completion, cached, reasoning tokens). Missing values are recorded as `null`, never estimated.
- M2.6C historical note: finish_reason `stop`, ~42.6 s latency; token counts were not reliably saved in that evidence.
- `store: false` remains mandatory and is **not** Zero Data Retention (see README, M3B section).


## M3B TCC snapshot schema v3 compatibility

The TCC acceptance path supports the closed `TCC_MUSE_SNAPSHOT` schema versions 2 and 3. Version 2 remains unchanged. Version 3 is accepted only with `tcc-muse-sanitization-2` and the pinned v30 hard-rule vocabulary/rule-set fingerprint. M3B independently validates the v3 closed schema and hard-rule semantics; it does not trust M3A merely because M3A produced the snapshot. Account-dollar values, quantity, raw Decision Records, broker identifiers, and control-plane capabilities remain outside the accepted v3 schema. Unknown future snapshot versions fail closed.
