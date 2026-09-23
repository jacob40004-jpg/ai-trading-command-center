"""``tcc-bridge``: a local stdio MCP server exposing ONLY the data-only import operations.

A Claude Code session on the user's computer registers this server (see ``.mcp.json``),
reads data with its claude.ai connectors' read-only tools, and calls these tools to hand
typed snapshots to the local TCC API. This server:

* exposes exactly: import_account_snapshot, import_positions, import_orders,
  import_economic_events, bridge_status;
* forwards only to the TCC API on a loopback address (refuses anything else);
* has no tool, parameter or code path that reaches Robinhood or any broker;
* never sees connector credentials (it only receives the data the session already read).
"""

from __future__ import annotations

import ipaddress
import json
import os
from typing import Any
from urllib.parse import urlparse

import httpx
from mcp.server.mcpserver import MCPServer

BRIDGE_TOOLS = (
    "import_account_snapshot",
    "import_positions",
    "import_orders",
    "import_economic_events",
    "bridge_status",
)


def api_base() -> str:
    base = os.environ.get("TCC_API_URL", "http://127.0.0.1:8000").rstrip("/")
    host = urlparse(base).hostname or ""
    try:
        loopback = host == "localhost" or ipaddress.ip_address(host).is_loopback
    except ValueError:
        loopback = False
    if not loopback:
        raise RuntimeError(f"TCC_API_URL must point to a loopback address, got {host!r}")
    return base


def _post(op: str, payload: dict[str, Any]) -> dict[str, Any]:
    token = os.environ.get("TCC_BRIDGE_TOKEN")
    if not token:
        return {"ok": False, "error": "TCC_BRIDGE_TOKEN is not set for the tcc-bridge server"}
    r = httpx.post(
        f"{api_base()}/api/bridge/v1/{op}",
        content=json.dumps(payload),
        headers={"Content-Type": "application/json", "X-TCC-Bridge-Token": token},
        timeout=30.0,
    )
    try:
        body = r.json()
    except ValueError:
        body = {"detail": r.text[:500]}
    return {
        "ok": r.status_code == 200,
        "status": r.status_code,
        **({"receipt": body} if r.status_code == 200 else {"error": body.get("detail", body)}),
    }


def build_server() -> MCPServer:
    server = MCPServer(
        "tcc-bridge",
        instructions=(
            "Data-only bridge into the local Trading Command Center. Each tool stores a typed snapshot; "
            "none of them can send anything to a broker. Obtain the data with READ-ONLY connector tools "
            "only, "
            "list those tools in `retrieved_with`, and never call broker order/cancel/exercise/review tools "
            "for this workflow. See docs/bridge/claude-bridge-runbook.md for payload shapes."
        ),
    )

    def import_account_snapshot(payload: dict[str, Any]) -> dict[str, Any]:
        """Store a read-only account snapshot (equity, previous-close equity, buying power)."""
        return _post("import_account_snapshot", payload)

    def import_positions(payload: dict[str, Any]) -> dict[str, Any]:
        """Store a read-only snapshot of all open positions (legs with per-share prices)."""
        return _post("import_positions", payload)

    def import_orders(payload: dict[str, Any]) -> dict[str, Any]:
        """Store read-only order history/state; filled orders are reconciled into the journal."""
        return _post("import_orders", payload)

    def import_economic_events(payload: dict[str, Any]) -> dict[str, Any]:
        """Store economic-calendar events (with the exact query used) for fail-safe blackouts."""
        return _post("import_economic_events", payload)

    def bridge_status() -> dict[str, Any]:
        """Read the bridge's status and recent imports."""
        r = httpx.get(f"{api_base()}/api/bridge/v1/status", timeout=15.0)
        return {"status": r.status_code, "body": r.json() if r.status_code == 200 else r.text[:500]}

    for fn in (
        import_account_snapshot,
        import_positions,
        import_orders,
        import_economic_events,
        bridge_status,
    ):
        server.add_tool(fn, name=fn.__name__, description=fn.__doc__)
    return server


def main() -> None:
    api_base()  # fail fast on a non-loopback target
    build_server().run("stdio")


if __name__ == "__main__":
    main()
