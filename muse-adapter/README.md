# Muse adapter (M2): ISOLATED, synthetic fixtures only

**Status:** NOT PUBLISHED. NOT CONNECTED to the SPY Trading OS.

This package is a standalone Node.js module (zero dependencies) that can send a *synthetic* test snapshot to
Meta's Muse model (`muse-spark-1.3`, Standard tier, Meta Model API) and return a validated, sanitized result
plus an audit record. It has no connection to Robinhood, any broker, the Trade Gate, the six agents, Decision
Records, the learning engine, Sentinel, or any account state, and it accepts only snapshots that are clearly
marked synthetic (`REAL_DATA_REFUSED` otherwise).

```
synthetic snapshot -> config preflight -> snapshot validation -> cache / limits -> Meta API client
                   -> response validation -> sanitized structured result -> audit record
```

## Configuration (environment variables; nothing else is read)
| Variable | Purpose |
|---|---|
| `META_MODEL_API_KEY` | Meta Model API credential. Never committed, never logged. Missing -> the adapter reports the integration as unavailable and sends nothing. |
| `MUSE_MODEL_ID` | Model ID. No default. Must be on the code-level allowlist. |
| `MUSE_TIMEOUT_MS`, `MUSE_MAX_COMPLETION_TOKENS`, `MUSE_REASONING_EFFORT` | Optional tunables (validated, bounded). |

Note: Meta's own documentation calls its variable `MODEL_API_KEY`; this project deliberately uses `META_MODEL_API_KEY`.

## Model allowlist (fail closed)
`src/allowlist.js` permits exactly one model: `muse-spark-1.3` (Standard tier). Any `-contributor` ID, unknown,
missing or malformed ID is rejected before any request is built. There is no fallback and no automatic newer-model
selection. Changing the list requires an explicit code change.

## Commands
```
npm test                      # 114 tests (1 opt-in live test is skipped by default); no network needed
npm run coverage              # same, with coverage
npm run inspect:security      # static proof of no path to brokers / orders / gate / agents / records
MUSE_LIVE_SMOKE=1 META_MODEL_API_KEY=... node scripts/live-smoke.mjs   # opt-in live call, synthetic fixture only, ONE request
```

## Files
`src/` adapter code (15 modules) · `fixtures/` synthetic snapshot and example response · `test/` tests ·
`scripts/security-inspect.mjs` static inspector · `scripts/live-smoke.mjs` opt-in live harness ·
`COMPATIBILITY.md` Meta API verification record.
