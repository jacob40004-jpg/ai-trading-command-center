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
npm test                      # 205 tests (1 opt-in live test is skipped by default); no network needed
npm run coverage              # same, with coverage
npm run inspect:security      # static proof of no path to brokers / orders / gate / agents / records
MUSE_LIVE_SMOKE=1 META_MODEL_API_KEY=... node scripts/live-smoke.mjs   # opt-in live call, synthetic fixture only, ONE request
```

## Files
`src/` adapter code (17 modules) · `fixtures/` synthetic snapshot and example response · `test/` tests ·
`scripts/security-inspect.mjs` static inspector · `scripts/live-smoke.mjs` opt-in live harness ·
`COMPATIBILITY.md` Meta API verification record.

## M3B: sanitized TCC snapshots (implemented; live use NOT yet authorized)

The adapter can accept one additional input: a `TCC_MUSE_SNAPSHOT` v2 produced by the M3A generator
(`data_origin: TCC_LOCAL_SANITIZED`, `synthetic: false`). This path is **off by default** and cannot be reached unless
`MUSE_TCC_SNAPSHOTS_ENABLED=1` is set in the environment (exactly `"1"`; `""`/`"0"`/unset = off; any other value is a
configuration error; no override can set it). With the flag off, TCC snapshots take the unchanged M2 path and are refused
exactly as before. Synthetic M2 fixtures behave identically with the flag on or off.

**Independent validation (the snapshot is untrusted).** `src/tcc-snapshot-schema.js` re-checks everything itself: limits
(1,000 nodes, depth 6, strings 240, 24,000 bytes), sensitive key names, every string (control characters, `<`/`>`, fence
markers, secrets, trade instructions), a closed schema, `created_at` cross-check, ADVERSARIAL-only mode, and the
content-addressed `snapshot_id`. `src/tcc-text-templates.js` is the adapter's **own copy** of the 87 approved text
templates (design option B); `test/12-tcc-parity.test.js` proves it and the closed schema stay identical to M3A's.

**Gates, all before any network activity:** freshness (created at most 1,800 s ago and at most 60 s ahead, inclusive;
a STALE quote blocks) · explicit approval bound to the snapshot SHA-256 **and** the exact payload SHA-256, single use,
at most 10 minutes · durable audit sink present and readable · daily cap of 3 real-derived requests (UTC day, counted
from the sink) · governor · write-ahead PRE_SEND audit record. The client re-hashes the exact bytes immediately before
`fetch` and refuses if they differ from the approved hash.

**Request:** one attempt (retries 0), no cache, stateless, `store: false`, no tool/search/state fields, low reasoning
effort, 6,000-token completion cap, prompt `muse-m3-adversarial-v1` (the snapshot's own `request.prompt_version` is kept
as a legacy marker and both are audited), snapshot inside a SHA-256-labelled data fence, response schema v2 (no
`sources`, no `evidence_type`). Output stays untrusted, display-only research text; URLs, probability claims, trade
decisions and control-plane changes (Trade Gate, weights, Decision Records, vetoes) are rejected.

**Privacy status, stated precisely:** `store: false` is enforced request-side. It is **not** Zero Data Retention. Under
Meta's Standard terms, content and usage information may be retained for service operation, legal compliance, policy
enforcement, security, safety and abuse review. This account has not been established as ZDR-enabled.

### Audit sink
`scripts/audit-sink.mjs`: append-only JSONL outside the repository. Path `$MUSE_AUDIT_DIR`, default `~/.muse-audit`
(refused if it resolves inside the repo, including via symlink). Directory 0700, files 0600, `open(O_APPEND)` + `fsync`
per record. **Rotation:** one file per UTC month, `muse-audit-YYYY-MM.jsonl`; code never rewrites or deletes. **Retention:**
manual (archive or delete old months). Records hold metadata and hashes only — never the snapshot, prompt, completion,
API key, credentials or account/broker identifiers. A PRE_SEND write failure blocks the request; a FINAL write failure
withholds the result. Audit records are never committed (`.gitignore` backstop).

### Controlled verification script (three separate steps)
```
node scripts/tcc-live-verify.mjs dry-run <snapshot.json> [--show-payload]   # offline: exact request, hashes, bytes
node scripts/tcc-live-verify.mjs approve --snapshot-sha <hex> --payload-sha <hex>   # offline: single-use, 10 minutes
MUSE_LIVE_TCC_REQUEST=1 MUSE_TCC_SNAPSHOTS_ENABLED=1 \
  node scripts/tcc-live-verify.mjs run <snapshot.json> --approval-id APR-...        # ONE request. NOT YET AUTHORIZED.
```
`dry-run --as-of <ISO>` exists only to show the request for an older snapshot; `run` always uses the real clock.
The API key is read from the environment only and is never printed, persisted, hashed into an artifact or audited.
