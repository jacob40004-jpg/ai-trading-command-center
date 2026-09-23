# ADR 0007: Data-only connector bridge, disabled execution, staged path to autonomy

Status: accepted (2026-09-23). Supersedes the Robinhood-connectivity section of ADR 0004.

## Context

The owner's Claude environment has claude.ai connectors for Robinhood, Bigdata.com, Alpha Vantage
and Twelve Data. Investigation (2026-09-23) found:

* The connectors are **claude.ai account connectors**. Claude sessions reach them through
  Anthropic's MCP proxy, and claude.ai holds their OAuth tokens. They are not configured in this
  repository or container, and they cannot be exported to other software.
* **The standalone backend cannot use them.** The Anthropic API's MCP feature needs the server
  URL plus a token supplied by the caller, and claude.ai connector logins are not usable there.
* **Robinhood has no public endpoint the backend could reach.** It publishes no general
  equity/options API. The connector's endpoint is not publicly documented (`mcp.robinhood.com`
  does not resolve), so `TCC_ROBINHOOD_MCP_URL` is expected to stay empty.
* The Robinhood connector exposes **live execution**: 27 write tools, including
  `place_option_order` ("Place a real options order with real money"), cancel/exercise tools,
  review/preview, and alert/watchlist/scan changes. The owner keeps these enabled in their Claude
  environment for separate testing. **TCC must not expose, proxy, relay or indirectly invoke
  them.**
* Bigdata.com's economic calendar provides the CPI/PPI/NFP/PCE/FOMC schedule, with consensus
  and prior values. That was the gap in the fail-safe event blackouts.

## Decision

### 1. Claude-session connectors act as a bridge for connector-only data
A Claude Code session **running on the owner's computer** (it can reach `127.0.0.1`) reads data
with read-only connector tools and hands normalized snapshots to TCC. It does this through the
local `tcc-bridge` MCP server (`.mcp.json`) or the equivalent HTTP endpoints.

Imports (schema_version 1):

| Operation | Source | Stored as |
|---|---|---|
| `import_account_snapshot` | Robinhood (`get_accounts`, `get_portfolio`) | `account_snapshots` (append-only) |
| `import_positions` | Robinhood (`get_option_positions`, `get_option_quotes`, …) | `position_snapshots` (append-only) |
| `import_orders` | Robinhood (`get_option_orders`, …) | `broker_orders` (current state), reconciled into the journal |
| `import_economic_events` | Bigdata.com (`bigdata_events_calendar`) | `economic_events` + `calendar_coverage` |

### 2. The bridge is strictly data-only (inbound)
* **No bridge operation, endpoint, tool or code path sends anything to a broker.** Each import
  stores data and nothing else.
* TCC never receives connector credentials. The bridge authenticates to TCC with a local shared
  secret (`TCC_BRIDGE_TOKEN`) over the loopback interface.
* The `tcc-bridge` MCP server exposes exactly five tools (four imports plus `bridge_status`).
  It refuses to forward anywhere except a loopback TCC URL.
* Import-linter contract: `tcc.bridge` may not import MCP client code, the broker gateway, the
  Robinhood provider or the execution port.

### 3. TCC execution stays disabled
* The autonomy stage is hard-coded to `A_read_only` (`tcc.autonomy.stages.CURRENT_STAGE`).
  Changing it takes a reviewed code change plus a new ADR, never a flag.
* No class implements `ExecutionPort`, which a test enforces. An exact route manifest test
  lists every HTTP route, and routes with execution verbs are forbidden.
* The backend's own Robinhood allowlist and its tests are unchanged. The bridge reuses the same
  allowlist to vet each payload's `retrieved_with`.

### 4. Security model: every payload is untrusted
Checks run in this order, and any failure rejects the payload:
1. Bridge enabled (token + account-hash salt configured) and a token that matches in constant time.
2. Size limit (2 MB by default). Content-Length is pre-checked.
3. Strict schema: unknown fields rejected; bounded Decimals (no NaN/Infinity); timezone-aware
   timestamps; symbols, refs and tool names matched against narrow patterns; free text
   restricted to an allow-listed character set with no markup, newlines, control characters or
   URL schemes.
4. The source must match the import kind (Robinhood can't supply the calendar and vice versa).
5. `retrieved_with` may name only read-only allowlisted tools. Any write verb is rejected
   outright.
6. Timestamps: not in the future, not older than 24 h, and `as_of` ≤ `captured_at`.
7. Broker imports:
   - the profile must exist and be a `broker_snapshot` profile;
   - its environment must match the payload's (`live`/`paper`) and it must accept this source;
   - if the profile is pinned, the account's last four characters must match;
   - **development profiles can never receive imports.**
8. Idempotency: an identical payload returns the original receipt.
9. **Raw account numbers are never stored.** They are replaced by an HMAC-SHA256 key (salted
   with `TCC_ACCOUNT_HASH_SALT`) plus a `****1234` label. A test scans every table for the raw
   number.
10. Classification is server-side. TCC decides what an event means (CPI, FOMC, …) from its name,
    category and country using fixed rules. Coverage comes from the *query* the bridge declares
    it made (countries/impacts/categories/window), not from the bridge's opinion.
11. Audit: every accepted import (`bridge_import`) and rejection (`bridge_rejected`) is
    audit-logged. A rejection records the payload hash and reasons, never the payload.
    Validation errors never echo input values.

### 5. Polling, not streaming
The bridge runs when a Claude session runs it: on demand, or on a schedule from a local Claude
Code session. Its data is minutes old at best.
* Freshness is enforced: the risk engine rejects a live-account evaluation when the account
  snapshot is older than `account.max_snapshot_age_seconds` (900 s by default). Freshness is
  judged by the older of the account and positions snapshots.
* Calendar coverage must be refreshed within `calendar.max_coverage_age_hours` (36 h). Missing
  or stale coverage **rejects** proposals (policy v2, `require_coverage: true`). An unknown
  calendar is never treated as "no events".
* A broker profile that has never been synced cannot be evaluated at all (HTTP 409).

### 6. Market data stays backend-direct
Quotes, chains and bars need scheduled polling independent of any Claude session, plus
provenance and freshness for every snapshot, so they are not routed through the bridge. Cboe
delayed data remains the market-data source. Buying a real-time feed later means adding one
provider adapter (see ADR 0006).

## Alternatives considered (future)

* **Backend-direct Robinhood**: only possible if Robinhood publishes an API or MCP endpoint with
  its own credentials. The read-only gateway (ADR 0004) already exists for that case.
* **Broker with a public API** (Schwab, Tradier, IBKR, Tastytrade): gives backend-direct
  positions and orders and, much later, an isolated executor with its own credentials.
* **Bigdata.com API key**: would let the backend pull the calendar directly on a schedule.
* **Paid calendar or market-data vendors**: new adapters with no core changes. Purchases are
  deferred.

## Path toward autonomous execution (designed, not implemented)

| Stage | Flow | Status |
|---|---|---|
| A. Read-only | market/account data → analytics → AI analysis → risk engine → journal | **current** |
| B. AI proposals | agents → proposal → deterministic risk engine → human executes manually | next (agents) |
| C. Shadow trading | proposals the engine approves are recorded as hypothetical trades (`TradeOrigin.SHADOW`) and scored | designed |
| D. Gated execution | AI → risk engine → broker preview → explicit human confirmation → isolated executor | designed |
| E. Autonomous | AI → risk engine → constrained isolated executor → broker → monitoring | designed |

Interfaces in `tcc/autonomy/` (pure, no I/O, import-linter enforced):

* `approval.py`: **signed, time-limited approvals**. The HMAC key would be held by the risk
  service, and the AI layer never sees it. An approval is bound to:
  - the decision id and the input and policy fingerprints;
  - the exact structure hash;
  - the quantity, capped by engine sizing;
  - the account profile and environment;
  - a nonce, with a TTL of at most 5 minutes.

  Only APPROVED decisions can be signed. Development-profile approvals can never verify for
  execution.
* `execution_port.py`: the `ExecutionPort` protocol (`preview`, `submit`), `OrderIntent`,
  `HumanConfirmation`, **idempotent `client_order_id`** (uuid5 of the decision and attempt), and
  `EXECUTOR_HARD_CHECKS`. The executor must re-verify every one of these against *fresh* account
  state before each submission:
  - kill switch;
  - approval signature and expiry;
  - structure match;
  - approved strategies;
  - max risk per trade;
  - max daily loss;
  - max open positions;
  - position size within the approval;
  - no averaging down;
  - cooldown and consecutive-loss stop;
  - event blackouts and calendar coverage;
  - account freshness;
  - the idempotency ledger.
* The executor will be a **separate process with its own broker credentials**, isolated from
  the AI reasoning layer, agents and bridge. It will keep an append-only ledger (refusing reused
  order ids and nonces) and honour the global kill switch before every call.
* The AI can never modify, bypass or override these controls:
  - policies are versioned and fingerprinted, with no override parameters;
  - proposals cannot carry verdicts or context;
  - approvals are unforgeable without the risk service's key;
  - the executor re-checks everything independently.

## Consequences
+ The owner's real account data and a reliable economic calendar reach TCC without TCC ever
  holding broker credentials or any path to execution.
+ Development and real data cannot be confused. Environment comes from the profile, and dev
  profiles can't be imported into. Every decision, trade and analytic carries its profile and
  environment.
− Live data depends on the owner running the bridge sync. Stale data fails safe (rejections),
  which is visible in the UI.
− ~~Robinhood position/order payload mapping is documented in the runbook but not yet validated
  against captured real payloads.~~ Validated and corrected by the first real sync: see ADR 0008
  (bridge schema v2).
