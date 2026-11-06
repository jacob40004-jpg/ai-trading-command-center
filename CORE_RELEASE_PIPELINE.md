# Core Release Pipeline (W1) - Spec v1.1

This document is the W1 pipeline contract for the SPY Trading OS core release.
Branch: core-release-v1. Base commit: 2873c47e77f8ca656c0dfd3a50ad59c61f75cc26.
Step 1 commit (pagination regression tests): 1c7a0824face3d1a4b66cf4c5fc4f283a5937d75.
Proof run: 2026-11-06, Codespace miniature system, repo ai-trading-command-center.

## Contract rules

1. Every stage records input identity, output identity, timestamps, and status.
2. The real Decision Record stays local. Only the sanitized representation crosses
   the adapter boundary (Stage 3). Raw Decision Records, account-dollar values,
   quantities, broker identifiers, and control-plane capabilities never cross it.
3. The Gate result is reproducible independent of any Muse response. The v30 Trade
   Gate is deterministic over market data and the pinned hard-rule vocabulary;
   Muse review is advisory only (see Stage 3).
4. Fail closed: any validation failure at any stage refuses the input entirely;
   no partial output is passed on to the next stage.
5. No stage writes to a broker, places an order, or changes a weight. The M4
   stages are research-only (SHADOW_RESEARCH_ONLY); the Gate opens paper trades only.

## Stage 1 - v30 Trade Gate to schema-3 Decision Record

Code: index.html Trade Gate v3 (v30). Hard rules: En.evaluateHardRules in the
Engine region; canonical book risk: the only book-risk object (HR-BOOK-RISK).
Input identity: live Robinhood chain and quotes for SPY at decision time, plus
account and position state. There is no CLI for this stage; the record is produced
by the production app. In the proof, the record is taken verbatim from
fresh-live-export-155940.json (exported 2026-10-02T19:59:48.838Z).
Output identity: Decision Record schema 3, id DR-20261002-155940-o8k, integrity
VERIFIED, hash 41d5f635f625d8e (fnv1a32x2-canonical-json-v1). Decision: REJECT -
hard rules failed HR-BOOK-RISK (book 91.1205 percent of equity, limit 10.00 percent),
HR-MIN-DTE (0 days, minimum 5), HR-MIN-CREDIT (natural credit -0.01, minimum 0.25).
Timestamps: decision 2026-10-02T19:59:40.472Z; export 2026-10-02T19:59:48.838Z.
Status: PASS (record is authentic and complete; its Gate decision is a REJECT).
Evidence: release-evidence/e2e-proof/00-source-export.json, 01-record.json.

## Stage 2 - tcc-snapshot sanitization and validation

Code: tcc-snapshot/src/build.js (buildSnapshot), src/v3.js (preflightV3),
src/schema.js (validate), src/generate.js (generateSnapshot), src/text.js (redaction).
Command (run from the repo root):
  cd tcc-snapshot && node bin/generate.mjs ../release-evidence/e2e-proof/01-record.json --pretty
Input identity: the Stage 1 Decision Record file (01-record.json, sha256
ae51a92b2bda7384e950c5b92f2b31f6febe218a496f003ec05915d87a4bdbd).
Output identity: sanitized snapshot schema_version 3, snapshot_id TCC-bimchgmcakpmejp,
created_at 2026-10-02T19:59:40.472Z (equal to the decision time; snapshot_age_at_decision_s 4).
Output goes to stdout; a one-line summary goes to stderr, for example:
  ok | bytes=11287 | sha256=08c85e1ca4c19d3d8620d13a9745c61b77f658c97ee5937e00dea7d8fadf0581
Validation (preflightV3): the integrity hash must verify (hash equals drHash of the
decision, fnv1a32x2-canonical-json-v1); the hard-rule set must be exactly the pinned
v30 set (rules_id tcc-new-proposal-hard-rules, version 1, fingerprint
hr1-faf7b17c8eb5788d); canonical book risk must be well formed and consistent.
Any failure refuses the whole record, with no partial output. Status: PASS.
Evidence: release-evidence/e2e-proof/02-snapshot.json, 02-snapshot-summary.txt.

## Stage 3 - muse-adapter M3B-v3 pathway

Code: muse-adapter/src/adapter.js (createMuseAdapter, prepareTccRequest, analyzeTcc),
src/tcc-snapshot-schema.js (validateTccSnapshot, checkTccSchema, isTccProfile).
Acceptance profile: TCC_MUSE_SNAPSHOT schema versions 2 and 3 only, sanitization
policy tcc-muse-sanitization-2, pinned v30 hard-rule fingerprint
hr1-faf7b17c8eb5788d. Unknown versions fail closed. Freshness: a snapshot older
than 1800 seconds is refused STALE_SNAPSHOT before any network attempt.
Credentials: model ID from the MUSE_MODEL_ID environment variable only (no default,
on purpose); API key from META_MODEL_API_KEY only (never printed, never committed).
Commands (scripts/tcc-live-verify.mjs; audit sink defaults to ~/.muse-audit, outside
the repo): dry-run prints the exact request that would be sent, with hashes and no
network; approve records a single-use approval valid 10 minutes; run sends one
request and needs MUSE_LIVE_TCC_REQUEST=1 and MUSE_TCC_SNAPSHOTS_ENABLED=1.
The --as-of clock override is allowed for dry-run only and is forbidden for a live run.
Input identity: the Stage 2 snapshot (02-snapshot.json). Output identity: the adapter
request (payload_sha256 in the dry-run report) and, on a live call, the Muse review
outcome (ACCEPTED / other). Muse review never changes the Gate decision.

## Stage 4 - m4-intelligence research cycle and ledger

Code: m4-intelligence/src/tcc-v3-adapter.js (validateV3Record, adaptDecisionRecordV3),
src/history.js (runResearchCycleFromDecisionRecordV3WithHistory, appendLedgerEntry).
Command (run from the repo root):
  cd m4-intelligence && node bin/record-cycle.mjs ../release-evidence/e2e-proof/01-record.json 0 ../release-evidence/e2e-proof/history
Input identity: the Stage 1 Decision Record (record id DR-20261002-155940-o8k).
The record must pass validateV3Record first (schema 3, integrity hash verified);
a failure exits TCC_V3_REFUSED and appends nothing. Output identity: the research
cycle result (JSON on stdout: ok, record_id, mode, gate_decision, regime,
research_readiness, sentinel, persistence) and the append-only hash-chained ledger
in the history directory (cycles.jsonl, source-signals.jsonl; entries carry seq,
dedupe_key, recorded_at, prev_hash, entry_hash, payload_sha256). The Sentinel
fails closed on a book-risk breach: HALT_NEW_TRADES, research_only true.
Status: PASS. Evidence: release-evidence/e2e-proof/04-research-cycle.json and history/.

## Stage 5 - release evidence

Every stage output for the 2026-11-06 proof run is saved under release-evidence/:
e2e-proof/ holds the end-to-end proof (record, snapshot, dry-runs, research cycle,
ledger history, hash manifest 05-hashes.txt); m3b-v3/ holds the live acceptance
evidence (approvals, live runs, tampered snapshots and dry-runs, hash manifest
04-hashes.txt); qa/ holds the QA battery evidence (tabs check, security inspection,
secret rescan, clean-room runs). QA-REPORT.md in release-evidence/ summarizes all
verdicts with evidence paths.

## Proof summary (2026-11-06)

Stage 1 PASS - record DR-20261002-155940-o8k, Gate REJECT, hash 41d5f635f625d8e.
Stage 2 PASS - snapshot TCC-bimchgmcakpmejp, schema 3, snapshot sha256
08c85e1ca4c19d3d8620d13a9745c61b77f658c97ee5937e00dea7d8fadf0581, bytes 11287.
Stage 3 PASS at decision time (dry-run, no live call) - request prepared, payload
sha256 97bcdd0cf9c7d37b447299d3fea7f32a84e78b50ba7994adc543e2f59c19412e, model
muse-spark-1.3, network_attempts 0. Live call NOT ACCEPTED in this run: the real
record is 35 days old and the adapter refuses snapshots older than 1800 seconds
(STALE_SNAPSHOT, attempts 0). See release-evidence/QA-REPORT.md Step 3a.
Stage 4 PASS - cycle ok, gate REJECT, regime RANGE / NORMAL / LOW, Sentinel
HALT_NEW_TRADES, ledger appended (cycle seq 1, 4 source signals).

Known limitation: a live ACCEPTED Muse review needs a same-day Gate decision;
the freshest real record in the repo is from 2026-10-02.
