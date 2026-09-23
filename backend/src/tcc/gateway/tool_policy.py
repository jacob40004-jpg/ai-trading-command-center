"""Broker tool access policy -- STRICT READ-ONLY.

This module is the single place that decides which broker MCP tools the application may
call. Three independent layers, all of which must agree before a call is forwarded:

1. **Explicit allowlist.** Only tools named in ``ROBINHOOD_READ_ALLOWLIST`` are callable.
   Unknown tools (including any a broker adds in the future) are denied by default.
2. **Write-verb denylist.** Any tool whose name matches a mutating verb pattern
   (place/cancel/exercise/review/preview/create/update/delete/...) is denied even if it
   were somehow added to the allowlist. This is checked at import time too.
3. **Minimization.** The allowlist contains only what the application needs; read tools
   that expose unnecessary sensitive data (e.g. tax lots, crypto onboarding) are omitted.

There is intentionally no configuration flag, environment variable, or API that can
widen this policy at runtime. Enabling execution in a later phase requires a code change,
review, and a separate execution service (see docs/adr/0004-read-only-broker-gateway.md).
"""

from __future__ import annotations

import re
from dataclasses import dataclass

ROBINHOOD_READ_ALLOWLIST: frozenset[str] = frozenset(
    {
        # account & portfolio (masked before leaving the backend)
        "get_accounts",
        "get_portfolio",
        "get_equity_positions",
        "get_option_positions",
        "get_equity_orders",
        "get_option_orders",
        "get_pnl_trade_history",
        "get_realized_pnl",
        # market data
        "get_equity_quotes",
        "get_indexes",
        "get_index_quotes",
        "get_equity_historicals",
        "get_index_historicals",
        "get_option_chains",
        "get_option_instruments",
        "get_option_quotes",
        "get_option_historicals",
        "get_equity_technical_indicators",
        # research / news / filings
        "get_equity_news",
        "get_earnings_calendar",
        "get_equity_fundamentals",
        "get_sec_filing",
        "get_sec_filing_index",
        "search",
    }
)

BIGDATA_READ_ALLOWLIST: frozenset[str] = frozenset(
    {
        # connector-bridge use: economic calendar only (bigdata_upload_document is a write)
        "bigdata_events_calendar",
    }
)
"""Bigdata.com tools the Claude bridge may cite as the origin of imported data."""

_WRITE_VERBS = (
    "place",
    "upload",
    "share",
    "cancel",
    "exercise",
    "review",
    "preview",
    "submit",
    "create",
    "update",
    "delete",
    "add",
    "remove",
    "follow",
    "unfollow",
    "mark",
    "run",
    "modify",
    "replace",
    "close",
    "open",
    "buy",
    "sell",
    "transfer",
    "withdraw",
    "deposit",
    "set",
    "enable",
    "disable",
    "execute",
    "send",
    "approve",
    "confirm",
    "liquidate",
    "roll",
    "upgrade",
)
WRITE_VERB_PATTERN = re.compile(rf"(^|_)({'|'.join(_WRITE_VERBS)})(_|$)", re.IGNORECASE)


@dataclass(frozen=True)
class ToolDecision:
    allowed: bool
    reason: str


def decide(tool_name: str) -> ToolDecision:
    if WRITE_VERB_PATTERN.search(tool_name):
        return ToolDecision(
            False, f"'{tool_name}' matches a write/execution verb; broker access is read-only"
        )
    if tool_name not in ROBINHOOD_READ_ALLOWLIST:
        return ToolDecision(False, f"'{tool_name}' is not on the read-only allowlist (default deny)")
    return ToolDecision(True, "read-only allowlisted tool")


def _self_check() -> None:
    bad = sorted(n for n in ROBINHOOD_READ_ALLOWLIST | BIGDATA_READ_ALLOWLIST if WRITE_VERB_PATTERN.search(n))
    if bad:  # pragma: no cover - guarded by tests; fails import if someone edits the allowlist badly
        raise RuntimeError(f"read-only allowlist contains write-like tools: {bad}")


_self_check()
