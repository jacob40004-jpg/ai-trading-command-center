# tcc-snapshot (M3A): sanitized TCC snapshot generator

A deterministic, local, inspectable transformation: **one stored Decision Record in, one sanitized JSON snapshot out.**
It is the exact object a later phase (M3B, not started, not authorized) could hand to the approved Muse adapter.

**M3A has no transmission capability.** `src/` is synchronous and imports only `node:crypto`. It has no network, filesystem,
environment, clock, timer, `eval`, Muse/Meta or broker reference. `bin/generate.mjs` reads one file and prints to stdout.

```
node bin/generate.mjs <decision-record.json> [--pretty]     # snapshot -> stdout, summary -> stderr
npm test                                                    # 91 tests
npm run inspect:isolation                                   # static proof of the isolation claims (+ self-test)
```

## How it stays safe
1. **Explicit allowlist builder** (`src/build.js`): constructs a brand-new object field by field through named getters. It never copies
   a source object, never iterates source keys, reads own properties only. Anything it does not name cannot leave.
2. **Closed schema** (`src/schema.js`): the output must have exactly the schema's keys and value kinds. Enums are closed vocabularies.
3. **Approved text templates** (`src/templates.js`): free text leaves only if, after masking numbers as `#`, it equals a template the OS itself
   generates. Unknown text is withheld and counted; there is no "looks benign" path. `$` is allowed in six market templates only.
4. **Recursive key/value detectors** (`src/detect.js`) over the finished object (defense in depth), plus size/node/depth/string/collection limits.
5. **Fail closed**: any failure returns `{ ok:false, errors }` with no snapshot. Nothing is truncated silently.
6. **Canonical, reproducible**: sorted keys, fixed numeric precision, SHA-256 of the canonical bytes. Identifiers are letters-only (no digit runs).

## Never read (deliberately excluded)
Equity, open max loss, open P/L, open-position count, proposed size, quantity, max loss/profit dollars, strikes of the proposal, greeks, paper-trade id,
revenge-trading data and the revenge check, agent weights and learned multipliers, raw scores, gate-check detail text, gate reasons, LUNA veto detail and basis,
`meta`, `source`, `mode`, the record id and hash, corrections, outcomes, and the learning-weights update time.

## Known limits (see the M3A evidence report)
* A number inside an approved template slot cannot be verified as a market number (tested and documented).
* The M2 adapter still refuses this output (size gate, then `REAL_DATA_REFUSED`). M3B must change that deliberately.
* `risk_pct`, `open_book_risk_pct` and `book_risk_after_pct` are relative, but they do describe the user's risk posture.
