# ADR 0004: Strict read-only broker gateway

Status: accepted (2026-09-23)

## Decision
* Only `tcc.gateway` may import the MCP SDK (import-linter contract).
* `ReadOnlyMcpGateway` wraps an MCP client session and is the only object handed to the
  rest of the app. Every call passes `tool_policy.decide()`:
  1. explicit allowlist of read tools (default deny, including unknown/future tools);
  2. write-verb denylist (`place`, `cancel`, `exercise`, `review`, `preview`, `submit`,
     `create`, `update`, `delete`, …) applied even to allowlisted names, checked at import;
  3. minimisation: sensitive read tools the app doesn't need (e.g. tax lots) stay off.
  Blocked calls raise `BrokerWriteBlocked` *before* anything is sent and are audited.
* No configuration flag or API can widen the policy at runtime.
* Automated tests (`tests/unit/test_broker_read_only.py`) fail if any Robinhood write tool
  becomes reachable: per-tool denial, a real in-memory MCP server exposing every Robinhood
  tool name (asserting write handlers are never invoked), static scans that no application
  code references write tools or calls non-allowlisted tools, and that no execution module
  or order route exists.
* MCP tool error results raise; they are never returned as data.

## Robinhood connectivity status (superseded by ADR 0007: data-only Claude bridge)
The Robinhood MCP server is available to Claude sessions as a connector and its read
path was verified from there (SPY/QQQ/IWM quotes matched Cboe). Whether the backend can
reach it directly (URL + auth) is unverified; set `TCC_ROBINHOOD_MCP_URL`/`_TOKEN` when
known. Until then account state comes from the labelled dev profile.

## Future execution (not in scope)
Would be a separate service with its own credentials, accepting only orders carrying a
signed, time-limited risk-engine approval plus explicit human confirmation. Requires a
new ADR.
