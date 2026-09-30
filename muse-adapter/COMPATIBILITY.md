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
| 7 | Output-token cap | `max_completion_tokens`; `max_tokens` deprecated; `max_output_tokens` is Responses-only and rejected; cap covers reasoning + visible output | `max_completion_tokens` only (2500 default) | matches; see uncertainty U5 |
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
- **U5** Reasoning tokens share the 2500-token cap with the visible answer; whether `low` effort fits the full response schema is empirical. Truncation fails closed (`RESPONSE_TRUNCATED`).
- **U6** Meta does not document whether the reported `model` can differ from the requested ID (aliases or snapshots). The adapter fails closed on any difference other than a dated suffix.
- **U7** Whether Chat Completions rejects unrecognized top-level fields is not stated; the adapter only sends documented fields.
