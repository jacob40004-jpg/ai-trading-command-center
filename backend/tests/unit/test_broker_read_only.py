"""Broker write capability must be unreachable.

These tests are the automated guarantee requested for this phase: they FAIL if any
Robinhood write/execution tool becomes reachable through the gateway, or if application
code gains a path to one.
"""

from __future__ import annotations

import ast
import json
import re
from datetime import UTC, datetime
from pathlib import Path

import pytest
from mcp import Client
from mcp.server.mcpserver import MCPServer

from tcc.gateway.mcp_gateway import BrokerWriteBlocked, GatewayCall, McpToolError, ReadOnlyMcpGateway
from tcc.gateway.tool_policy import ROBINHOOD_READ_ALLOWLIST, WRITE_VERB_PATTERN, decide
from tcc.providers.robinhood import RobinhoodMcpProvider, parse_equity_quotes

FX = Path(__file__).resolve().parents[1] / "fixtures"
SRC = Path(__file__).resolve().parents[2] / "src" / "tcc"
ALL_TOOLS: list[str] = json.loads((FX / "robinhood_tool_names.json").read_text())["tools"]

# Tools that change broker state or are part of the order/execution flow. Hand-maintained
# on purpose (independent of the regex) so a regex regression is caught.
KNOWN_WRITE_TOOLS = {
    "place_option_order",
    "place_equity_order",
    "place_crypto_order",
    "cancel_option_order",
    "cancel_equity_order",
    "cancel_crypto_order",
    "cancel_option_exercise",
    "exercise_option",
    "review_option_order",
    "review_equity_order",
    "preview_crypto_order",
    "create_alert",
    "update_alert",
    "delete_alert",
    "mark_alerts_read",
    "create_watchlist",
    "update_watchlist",
    "follow_watchlist",
    "unfollow_watchlist",
    "add_to_watchlist",
    "remove_from_watchlist",
    "add_option_to_watchlist",
    "remove_option_from_watchlist",
    "create_scan",
    "run_scan",
    "update_scan_config",
    "update_scan_filters",
}


def test_snapshot_contains_all_known_write_tools():
    assert set(ALL_TOOLS) >= KNOWN_WRITE_TOOLS


@pytest.mark.parametrize("tool", sorted(KNOWN_WRITE_TOOLS))
def test_every_write_tool_is_denied(tool):
    d = decide(tool)
    assert not d.allowed, f"{tool} must never be allowed"
    assert WRITE_VERB_PATTERN.search(tool), f"{tool} should also be caught by the verb denylist"


def test_allowlist_is_read_only_and_minimal():
    assert not (ROBINHOOD_READ_ALLOWLIST & KNOWN_WRITE_TOOLS)
    for name in ROBINHOOD_READ_ALLOWLIST:
        assert name.startswith("get_") or name == "search", name
        assert not WRITE_VERB_PATTERN.search(name), name
    assert set(ALL_TOOLS) >= ROBINHOOD_READ_ALLOWLIST, "allowlist names must exist on the server"
    # data minimization: sensitive read tools the app doesn't need stay off
    assert "get_equity_tax_lots" not in ROBINHOOD_READ_ALLOWLIST


@pytest.mark.parametrize(
    "tool",
    [
        "submit_order",
        "place_spread",
        "get_order_then_place",
        "execute_trade",
        "new_unknown_tool",
        "Place_Option_Order",
        "cancel_all",
        "transfer_funds",
        "trade_execute",
    ],
)
def test_unknown_or_future_tools_denied_by_default(tool):
    assert not decide(tool).allowed


def test_only_allowlisted_tools_pass():
    allowed = {t for t in ALL_TOOLS if decide(t).allowed}
    assert allowed == set(ROBINHOOD_READ_ALLOWLIST)


# ------------------------------------------------------------ end-to-end over real MCP protocol


def _fake_robinhood_server(invoked: list[str]) -> MCPServer:
    """An in-memory MCP server exposing every Robinhood tool name. Records invocations."""
    server = MCPServer("fake-robinhood")
    fixture = json.loads((FX / "robinhood_equity_quotes.json").read_text())

    def make(name: str):
        def handler(
            symbols: list[str] | None = None, account_number: str | None = None, quantity: int | None = None
        ) -> str:
            invoked.append(name)
            if name == "get_indexes":
                raise RuntimeError("upstream failure")
            if name == "get_equity_quotes":
                return json.dumps(fixture)
            return json.dumps({"ok": True, "tool": name})

        handler.__name__ = name
        return handler

    for name in ALL_TOOLS:
        server.add_tool(make(name), name=name, description=f"fake {name}")
    return server


async def test_gateway_blocks_writes_over_real_mcp_session():
    invoked: list[str] = []
    audit: list[GatewayCall] = []
    server = _fake_robinhood_server(invoked)
    async with Client(server) as client:
        gw = ReadOnlyMcpGateway("robinhood", client, audit.append)

        visible = await gw.list_tools()
        assert set(visible) == set(ROBINHOOD_READ_ALLOWLIST)
        assert not set(visible) & KNOWN_WRITE_TOOLS
        blocked = dict(await gw.list_blocked_tools())
        assert set(blocked) >= KNOWN_WRITE_TOOLS

        for tool in sorted(KNOWN_WRITE_TOOLS):
            with pytest.raises(BrokerWriteBlocked):
                await gw.call_tool(tool, {"account_number": "X", "quantity": 1})
        assert invoked == [], f"write tools reached the server: {invoked}"
        assert all(not c.allowed for c in audit) and len(audit) == len(KNOWN_WRITE_TOOLS)

        # the read path works through the same gateway
        quotes = await RobinhoodMcpProvider(gw).get_quotes(["SPY", "QQQ"])
        assert invoked == ["get_equity_quotes"]
        assert {q.symbol for q in quotes} == {"SPY", "QQQ"}
        assert audit[-1].allowed and audit[-1].tool == "get_equity_quotes"

        # a server-side error is raised, never returned as if it were data
        with pytest.raises(McpToolError):
            await gw.call_tool("get_indexes", {})


def test_gateway_does_not_expose_session():
    gw = ReadOnlyMcpGateway("robinhood", object())  # type: ignore[arg-type]
    public = {a for a in dir(gw) if not a.startswith("_")}
    assert public == {"call_tool", "list_tools", "list_blocked_tools", "server_name"}


# ------------------------------------------------------------ static guarantees on the codebase


def _source_files() -> list[Path]:
    return list(SRC.rglob("*.py"))


def test_no_application_code_references_write_tools():
    """Write tool names may not appear anywhere in src/ except the policy module's docs."""
    pattern = re.compile("|".join(sorted(KNOWN_WRITE_TOOLS)))
    offenders = []
    for p in _source_files():
        if p.name == "tool_policy.py":
            continue
        if pattern.search(p.read_text()):
            offenders.append(str(p.relative_to(SRC)))
    assert offenders == []


def test_call_tool_only_invoked_with_literal_allowlisted_names():
    """Every ``.call_tool(...)`` in src/ (outside the gateway) uses a literal allowlisted name."""
    for p in _source_files():
        if p.parent.name == "gateway":
            continue
        tree = ast.parse(p.read_text())
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "call_tool"
            ):
                first = node.args[0] if node.args else None
                assert isinstance(first, ast.Constant) and isinstance(first.value, str), (
                    f"{p}: call_tool must use a literal tool name"
                )
                assert first.value in ROBINHOOD_READ_ALLOWLIST, f"{p}: {first.value} not allowlisted"


def test_no_execution_module_exists():
    names = {p.stem for p in _source_files()} | {p.name for p in SRC.rglob("*") if p.is_dir()}
    assert not names & {"execution", "executor", "orders", "order_router", "broker_write", "trading"}


def test_robinhood_quote_parsing_real_fixture():
    payload = json.loads((FX / "robinhood_equity_quotes.json").read_text())
    quotes = parse_equity_quotes(payload, datetime.now(UTC))
    spy = next(q for q in quotes if q.symbol == "SPY")
    assert spy.prev_close == 773.38
    assert spy.provenance.source == "robinhood_mcp"
    assert spy.provenance.notes == "extended-hours trade"  # 11:23Z non-reg trade is newer than close
    assert spy.last == 773.31
