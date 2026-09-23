"""Opening MCP client connections. Only the gateway package imports ``mcp``.

Connections are handed out exclusively wrapped in ``ReadOnlyMcpGateway``.

Status of Robinhood connectivity from the backend: the Robinhood MCP server is available
to Claude sessions as a connector. Whether it is reachable by this backend directly (its
URL and authentication scheme) is unverified; configure ``TCC_ROBINHOOD_MCP_URL`` and
``TCC_ROBINHOOD_MCP_TOKEN`` once known. Until then the backend runs without broker data
and says so -- it never fabricates it.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx2
from mcp import Client
from mcp.client.streamable_http import streamable_http_client
from pydantic import SecretStr

from tcc.gateway.mcp_gateway import AuditSink, ReadOnlyMcpGateway


@asynccontextmanager
async def open_streamable_http_gateway(
    server_name: str, url: str, token: SecretStr | None, audit: AuditSink | None = None
) -> AsyncIterator[ReadOnlyMcpGateway]:
    headers = {"Authorization": f"Bearer {token.get_secret_value()}"} if token else {}
    http = httpx2.AsyncClient(headers=headers, timeout=httpx2.Timeout(30.0, read=300.0))
    async with http, Client(streamable_http_client(url, http_client=http)) as client:
        yield ReadOnlyMcpGateway(server_name, client, audit)
