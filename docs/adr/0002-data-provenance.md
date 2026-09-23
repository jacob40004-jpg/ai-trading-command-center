# ADR 0002: Every datum carries provenance; no synthetic market data

Status: accepted (2026-09-23)

## Decision
* Every quote, bar, chain and series is stored with `source`, `fetched_at`, `as_of`
  (the market moment it describes), `quality` (`realtime | delayed | end_of_day | computed`)
  and nominal delay.
* The UI shows source, quality and age on every panel; stale data is highlighted.
* When a provider fails, the job reports the error and the API returns 404/empty. Nothing
  is interpolated, simulated or back-filled with invented values.
* Test fixtures are *captured real payloads* (tests/fixtures/README.md) and are never
  served by the application.
* Freshness checks use `as_of`, not fetch time: overnight, a freshly fetched Cboe snapshot
  still describes the prior close and is treated as stale by the risk engine.
