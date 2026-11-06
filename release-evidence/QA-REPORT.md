# QA Report - Core Release Spec v1.1, Steps 2-4

Branch: core-release-v1. Base commit: 2873c47e77f8ca656c0dfd3a50ad59c61f75cc26.
Step 1 commit: 1c7a0824face3d1a4b66cf4c5fc4f283a5937d75 (pagination regression tests).
Run date: 2026-11-06. Environment: Codespace miniature system, repo ai-trading-command-center.
Production code was not modified in Steps 2-4. One constructed test file was added
(tcc-gate-v3/test/20-shadow-gate.test.js, 2 tests); all other files are documentation
and evidence. Verdicts: PASS, FAIL, or NOT VERIFIED.

## Step 2 - W1 pipeline doc and end-to-end proof

Verdict: PASS. Pipeline doc: CORE_RELEASE_PIPELINE.md (116 lines). The end-to-end
proof used the freshest real schema-3 Decision Record in the repo,
fresh-live-export-155940.json, record DR-20261002-155940-o8k. No record was fabricated.

Stage 1 PASS - Gate record DR-20261002-155940-o8k, schema 3, integrity VERIFIED,
hash 41d5f635f625d8e. Gate decision REJECT: HR-BOOK-RISK (91.1205 percent, limit 10),
HR-MIN-DTE (0 days, minimum 5), HR-MIN-CREDIT (-0.01, minimum 0.25).
Stage 2 PASS - snapshot TCC-bimchgmcakpmejp, schema 3, created_at 2026-10-02T19:59:40.472Z,
snapshot sha256 08c85e1ca4c19d3d8620d13a9745c61b77f658c97ee5937e00dea7d8fadf0581, bytes 11287.
Stage 3 PASS at decision time (dry-run, no live call) - request prepared for model
muse-spark-1.3, payload sha256 97bcdd0cf9c7d37b447299d3fea7f32a84e78b50ba7994adc543e2f59c19412e,
freshness_age_s 0, network_attempts 0. At the real clock the same snapshot is refused
STALE_SNAPSHOT (3,019,559 seconds old, limit 1800). Both dry-runs are saved.
Stage 4 PASS - research cycle ok, gate REJECT, regime RANGE / NORMAL / LOW, Sentinel
HALT_NEW_TRADES (book-risk breach), ledger appended: cycles.jsonl seq 1, 4 source
signals. Evidence: release-evidence/e2e-proof/ (hash manifest 05-hashes.txt).

## Step 3a - M3B-v3 live acceptance, positive case

Verdict: NOT ACCEPTED (no live Muse call was made). This is not a production defect.
Attempt 1 (no model ID in the environment): BLOCKED_CONFIG / MODEL_ID_MISSING, attempts 0.
The adapter requires MUSE_MODEL_ID from configuration and has no default, on purpose.
Attempt 2 (MUSE_MODEL_ID=muse-spark-1.3, the model verified in the M3 live closeout):
REJECTED_REQUEST / STALE_SNAPSHOT - Snapshot is 3019686 s old; the limit is 1800 s.
Not sent. Attempts 0, no network traffic, no latency to record.
Root cause: the freshest real schema-3 record in the repo is from 2026-10-02, about 35
days old at run time, and the adapter refuses snapshots older than 1800 seconds
before any network attempt (muse-adapter/src/tcc-snapshot-schema.js freshness check).
No record was re-dated and no clock override was used for a live call; the live-run
script itself forbids --as-of for live runs. Closest positive evidence: the
decision-time dry-run returned ok true with freshness_age_s 0, so the same snapshot
would have been accepted at its decision time. Model for the attempt: muse-spark-1.3
(the model verified in the M3 live closeout); endpoint:
https://api.meta.ai/v1/chat/completions; latency: not applicable (refused preflight).
Remedy for a future ACCEPTED: a same-day Gate decision producing a fresh record.
Evidence: release-evidence/m3b-v3/01a-approve.json, 01b-live-run.json,
01c-live-run-model-set.json (hash manifest 04-hashes.txt). Approval used:
APR-5ed5b660761437c0 (issued 2026-11-06T18:46:58Z, 10-minute single use).

## Step 3b - M3B-v3 live acceptance, negative case

Verdict: PASS. A deliberately non-conforming v3 snapshot is refused preflight and
no outbound API request is generated (attempts 0 in every run, and the dry-run uses a
fetch trap). Two tamper cases were run:
Case 1 - rule fingerprint, one hex digit changed (hr1-faf7b17c8eb5788d to
hr1-faf7b17c8eb5788e): refused REQUEST_INVALID, constant mismatch, attempts 0.
Shown in the decision-time dry-run and in a live-mode run with approval
APR-cc1e4a44027e1eff. The fingerprint check fires before the freshness check.
Case 2 - profile, schema_version 3 changed to 4: refused REAL_DATA_REFUSED
(Not an approved TCC_MUSE_SNAPSHOT v2/v3 profile), network_attempts 0. This is the
exact code for a non-conforming profile. Observation: an all-zero fingerprint
(hr1-0000000000000000) was first refused as UNEXPECTED_SENSITIVE_FIELD by the
sensitive-identifier detector, also preflight, also attempts 0. Evidence:
release-evidence/m3b-v3/02-tampered-snapshot.json, 02b-tampered-profile.json,
03a-tampered-dryrun-asof.txt, 03b-tampered-profile-dryrun.txt, 03c-tampered-approve.json,
03d-tampered-live-run.json. Code order: adapter.js prepareTccRequest validates the
profile and schema before any fetch is built; the dry-run fetch is a trap.

## Step 4A - Eight tabs of index.html

Verdict: PASS for all eight tabs, by code inspection plus a scripted presence check
(release-evidence/qa/01-tabs-check.txt). Live browser execution of the app was not
possible in this environment (the app needs live broker and Firebase data), so each
tab was verified from its section, router branch, and render function in index.html.
Command PASS - section v-command (line 650); renderCommand (2571): state, decision
summary, regime, risk, council and pulse cards (renderSpyCard, renderWatch, renderRiskCard).
Orbit PASS - section v-orbit (667); renderPlHud, renderHero, renderGauge; THREE.js orbit
model (orbitAt, orbitPos) driven by live position data.
Market PASS - section v-market (657); renderMarket (2644); freshness rules DR_FRESH
(lines 3479-3546): STALE, UNKNOWN, OUTSIDE_SESSION, quote_timestamp and snapshot age.
Positions PASS - section v-positions (672); renderPositions (2713); position and risk
math from canonical book risk (HR-BOOK-RISK) and E.bookRisk.
Agents PASS - section v-agents (679); renderAgentsView (2758); agent availability and
governance from L (learned multipliers) and En.getWeights.
Scenarios PASS - section v-scenarios (687); initScenarios (3320), runScenario (3338),
renderSimPanel and renderThetaPanel; deterministic inputs, reproducible results.
Journal PASS - section v-journal (698); initJournal (3426), renderJournal (3446),
saveJournal to Firestore data/users/uid/journal; auto-journal from Robinhood fills.
Edge PASS - section v-edge (707); renderEdge (4153, guarded by try/catch diag edge:render);
paper expectancy, profit factor, count and drawdown reporting (paperStats, line 1959).
Scripted check: all 8 buttons, 8 sections, and 8 router branches present (01-tabs-check.txt).

## Step 4D - Learning Engine constraints and constructed check

Weight multipliers bounded 0.75-1.25: PASS. index.html learnPanel (line 2055):
bounded 0.75-1.25, small samples shrink toward neutral. m4-intelligence/src/learning.js
proposeAgentWeights clamps the target to 0.75-1.25 with a 5 percent max step per proposal;
agent-probability.js:13 also clamps 1 + 0.5 * skill * shrink to 0.75-1.25.
Five-day minimum before weight changes: PASS (qualified). index.html learnPanel grades a
signal only after it has 5 days of graded calls (needs 5 days, line 2060) and its
guardrails require 5 graded calls before calibration moves weights and 8 or more
closed paper trades before paper results affect weights. No separate calendar-day
lock on weight changes was found; the limits are sample-count based.
Regime memory: PASS. learn() (index.html:1988) stores L.regime; the REGIME MEMORY
panel (line 2038) shows it, and the guardrails state regime statistics are stored
separately and do not change weights yet.
Correct bearish scoring: PASS. paperBias stanceFrom (index.html:2961) maps a score
below minus threshold to BEARISH; council scoring multiplies a BEARISH stance by -1.0
(line 1033) and a BEARISH thesis direction by -1 (line 1039).
Paper trades judged by expectancy and profit factor: PASS. paperStats
(index.html:1959-1962) computes expectancy and profit factor and states they are the
judge, not win rate; m4-intelligence/src/trade-metrics.js and evaluation.js do the same.
Constructed check: PASS. New test file tcc-gate-v3/test/20-shadow-gate.test.js
(2 tests) builds a shadow proposal that favors an agent (SOL, mean Brier 0.05 over 40
graded forecasts: target weight 1.18, proposed 1.05, eligible, auto_apply false) and
evaluates the favored trade through the shipped v30 Gate. Against a book already above
the 10 percent limit (existing max loss 905.90 on 1,000 equity) the Gate still rejects
it (passed false, HR-BOOK-RISK FAIL), before and after the favored weight is applied.
The control (same trade, empty book) passes. No production defect was exposed.

## Step 4E - Security and read-only review

Secret rescan: PASS. Case-insensitive scan of tracked files (git grep -i) for
secret-shaped values found: sk- prefix 0, AKIA 0, ghp_ 0, github_pat_ 0, xox- 0.
PRIVATE KEY matched 3 times, all inside the secret detectors themselves
(muse-adapter/src/detectors.js:113, tcc-snapshot/src/detect.js:27,
tcc-snapshot/src/text.js:23), not actual keys. Evidence: release-evidence/qa/
03-security-rescan.txt. Disclosed: tcc-snapshot/test/08-isolation.test.js contains
deliberate decoy values (DECOY-KEY-SHOULD-NEVER-APPEAR, DECOY-TOKEN) used to prove
keys never appear in output; they are not real credentials.
No broker write or order pathway: PASS. The order words in the release tree appear
only as can_place_orders false flags (m4-intelligence/src/engine.js:51,
shadow-weighting.js:244) and as forbidden-pattern detectors. The adapter security
inspection (node muse-adapter/scripts/security-inspect.mjs) exits 0: no path to any
broker, order tool, Trade Gate, agent, Decision Record, learning engine, Sentinel, or
account state; the only network module is the Meta API client. Evidence:
release-evidence/qa/02-security-inspect.txt.
Env-only key retrieval: PASS. META_MODEL_API_KEY appears only as an environment
variable name (muse-adapter/src/config.js reads env.META_MODEL_API_KEY; README states
the credential is never committed and never logged). The key value was never printed
or written to any evidence file in this run.
Master-key governance text: NOT VERIFIED. The phrase master key (and the word master
at all) occurs 0 times in tracked files, so there is no master-key governance text to
confirm as intact. The closest governance text in the repo is the adapter
CallGovernor and the write-ahead audit rule (muse-adapter/README.md:60) and the
live-call approval rules in muse-adapter/COMPATIBILITY.md.

## Step 4F - Clean-room

Verdict: PASS. The repo was cloned fresh from origin into /workspaces/clean-room,
branch core-release-v1 checked out at 1c7a0824face3d1a4b66cf4c5fc4f283a5937d75. The
uncommitted Step 2-4 files (release-evidence/ and
tcc-gate-v3/test/20-shadow-gate.test.js) were copied in and verified identical to the
working tree with diff -r (EVIDENCE_IDENTICAL, TEST_IDENTICAL); the clean-room git
status showed only those two untracked paths. Dependencies: all four modules declare
zero dependencies; npm install --no-save reported 0 vulnerabilities in each module.
Normal run in the clean-room: tcc-gate-v3 89 passed, tcc-snapshot 109 passed,
m4-intelligence 65 passed, muse-adapter 217 passed and 1 skipped (pre-existing).
Total: 480 passed, 1 skipped, 0 failures.
No-key run in the clean-room: tcc-gate-v3 89 passed, 0 failed, with META_MODEL_API_KEY
removed from the environment (verified: printenv count 0) and Muse disabled
(MUSE_TCC_SNAPSHOTS_ENABLED=0, MUSE_LIVE_TCC_REQUEST=0). The deterministic Gate
suite does not need the key or Muse. Evidence:
release-evidence/qa/04-cleanroom.txt.

## Final suite counts (main tree and clean-room, identical tree)

tcc-gate-v3: 89 passed, 0 failed (85 baseline, plus 2 Step 1 pagination tests, plus 2
constructed shadow-gate tests). tcc-snapshot: 109 passed, 0 failed. m4-intelligence: 65
passed, 0 failed. muse-adapter: 217 passed, 1 skipped (pre-existing), 0 failed.
Total: 480 passed, 1 skipped, 0 failures. Step 1 total was 478 passed, 1 skipped;
the increase of 2 is the constructed Step 4D test file, and nothing else.

## Open items

1. Step 3a: no live ACCEPTED Muse review in this run, because the freshest real
record is 35 days old and the adapter freshness limit is 1800 seconds. A same-day
Gate decision would unblock it. Not a production defect.
2. Master-key governance text: no such text exists in the repo (NOT VERIFIED).
3. The eight tabs were verified by code inspection and a scripted presence check;
live browser execution of the app was not possible in this environment.
4. No production defect was exposed in any step; no production code was changed.
