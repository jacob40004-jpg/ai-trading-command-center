"""Read-only MCP gateway.

``ReadOnlyMcpGateway`` wraps an MCP client session and is the only object the rest of
the application receives. It:

* filters ``list_tools`` down to allowlisted read tools,
* rejects any non-allowlisted ``call_tool`` *before* anything is sent to the server,
* records every attempted call (allowed or blocked) through an audit callback.

The underlying session is held privately and never returned.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Protocol

from tcc.gateway.tool_policy import decide

log = logging.getLogger(__name__)


class BrokerWriteBlocked(PermissionError):
    """Raised when anything attempts to reach a non-read-only broker tool."""


class McpToolError(RuntimeError):
    pass


class McpSessionLike(Protocol):
    """The subset of ``mcp.ClientSession`` the gateway uses (eases testing)."""

    async def list_tools(self) -> Any: ...

    async def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> Any: ...


@dataclass(frozen=True)
class GatewayCall:
    at: datetime
    server: str
    tool: str
    allowed: bool
    reason: str
    argument_keys: tuple[str, ...]


AuditSink = Callable[[GatewayCall], Awaitable[None] | None]


@dataclass
class ReadOnlyMcpGateway:
    server_name: str
    _session: McpSessionLike = field(repr=False)
    _audit: AuditSink | None = field(default=None, repr=False)

    async def _record(self, tool: str, allowed: bool, reason: str, args: dict[str, Any]) -> None:
        call = GatewayCall(datetime.now(UTC), self.server_name, tool, allowed, reason, tuple(sorted(args)))
        if not allowed:
            log.warning("gateway BLOCKED %s.%s: %s", self.server_name, tool, reason)
        if self._audit is not None:
            res = self._audit(call)
            if res is not None:
                await res

    async def list_tools(self) -> list[str]:
        """Names of tools that are both offered by the server and allowed."""
        result = await self._session.list_tools()
        names = [t.name for t in getattr(result, "tools", result)]
        return sorted(n for n in names if decide(n).allowed)

    async def list_blocked_tools(self) -> list[tuple[str, str]]:
        result = await self._session.list_tools()
        names = [t.name for t in getattr(result, "tools", result)]
        return sorted((n, d.reason) for n in names if not (d := decide(n)).allowed)

    async def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> Any:
        """Call a read-only tool and return its parsed JSON (or text) content."""
        args = dict(arguments or {})
        decision = decide(name)
        await self._record(name, decision.allowed, decision.reason, args)
        if not decision.allowed:
            raise BrokerWriteBlocked(decision.reason)
        result = await self._session.call_tool(name, args)
        # mcp v2 uses ``is_error``; v1 used ``isError``. Never treat an error result as data.
        if getattr(result, "is_error", False) or getattr(result, "isError", False):
            raise McpToolError(f"{self.server_name}.{name} returned an error")
        return _content_to_python(result)


def _content_to_python(result: Any) -> Any:
    """Prefer JSON-decoded text content (what broker servers return); else structured content."""
    texts = [c.text for c in getattr(result, "content", None) or [] if getattr(c, "type", None) == "text"]
    if texts:
        joined = "".join(texts)
        try:
            return json.loads(joined)
        except ValueError:
            return joined
    structured = getattr(result, "structured_content", None)
    return structured if structured is not None else getattr(result, "structuredContent", None)
