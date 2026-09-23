"""Anthropic Messages API adapter (httpx; no SDK dependency).

Each request carries exactly ONE tool (the agent's output schema) and forces it with
``tool_choice``, so the model can only return structured output. No other tools, no MCP
servers and no broker access are ever sent; ``build_payload`` is the single place the request
body is assembled, and a test asserts its shape. The system prompt is marked for prompt caching.
"""

from __future__ import annotations

import contextlib
import time
from typing import Any

import httpx

from tcc.agents.llm import LlmError, LlmRequest, LlmResponse, Usage

API_VERSION = "2023-06-01"
ALLOWED_PAYLOAD_KEYS = frozenset(
    {"model", "max_tokens", "temperature", "system", "messages", "tools", "tool_choice"}
)


def build_payload(req: LlmRequest) -> dict[str, Any]:
    payload = {
        "model": req.model,
        "max_tokens": req.max_tokens,
        "temperature": req.temperature,
        "system": [{"type": "text", "text": req.system, "cache_control": {"type": "ephemeral"}}],
        "messages": [{"role": "user", "content": req.user_content}],
        "tools": [
            {
                "name": req.tool_name,
                "description": req.tool_description,
                "input_schema": req.input_schema,
            }
        ],
        "tool_choice": {"type": "tool", "name": req.tool_name},
    }
    assert set(payload) <= ALLOWED_PAYLOAD_KEYS
    return payload


def parse_response(
    body: dict[str, Any], tool_name: str, latency_ms: int, request_id: str | None
) -> LlmResponse:
    tool_input = None
    for block in body.get("content") or []:
        if block.get("type") == "tool_use" and block.get("name") == tool_name:
            if isinstance(block.get("input"), dict):
                tool_input = block["input"]
            break
    u = body.get("usage") or {}
    return LlmResponse(
        model=str(body.get("model", "")),
        tool_input=tool_input,
        stop_reason=body.get("stop_reason"),
        usage=Usage(
            input_tokens=int(u.get("input_tokens") or 0),
            output_tokens=int(u.get("output_tokens") or 0),
            cache_creation_input_tokens=int(u.get("cache_creation_input_tokens") or 0),
            cache_read_input_tokens=int(u.get("cache_read_input_tokens") or 0),
        ),
        latency_ms=latency_ms,
        request_id=request_id,
    )


class AnthropicClient:
    def __init__(self, http: httpx.AsyncClient, api_key: str, url: str, timeout_s: float = 120.0) -> None:
        self._http = http
        self._key = api_key
        self._url = url
        self._timeout = timeout_s

    async def complete(self, req: LlmRequest) -> LlmResponse:
        t0 = time.perf_counter()
        try:
            r = await self._http.post(
                self._url,
                json=build_payload(req),
                headers={
                    "x-api-key": self._key,
                    "anthropic-version": API_VERSION,
                    "content-type": "application/json",
                },
                timeout=self._timeout,
            )
        except httpx.HTTPError as e:
            raise LlmError(f"anthropic request failed: {type(e).__name__}") from None
        latency = int((time.perf_counter() - t0) * 1000)
        if r.status_code != 200:
            # never echo the request (it contains facts); report status and API error type only
            kind = ""
            with contextlib.suppress(ValueError):
                kind = str((r.json().get("error") or {}).get("type", ""))
            raise LlmError(f"anthropic API returned {r.status_code} {kind}".strip())
        return parse_response(r.json(), req.tool_name, latency, r.headers.get("request-id"))
