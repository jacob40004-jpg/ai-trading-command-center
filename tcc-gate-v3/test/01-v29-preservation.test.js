// BUILD v29 is the product baseline. Only the regions listed in ALLOWED_CHANGE may differ from it; every other
// top-level region, all HTML/CSS outside <script>, and every intentional v29 addition must stay byte-identical.
// This file (allow-list + feature manifest) was committed BEFORE any edit to index.html.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { regions, readBaseline, readCurrent, outsideScripts, sha256, BASELINE_SHA256, BASELINE_BYTES } from '../lib/source.mjs';

export const ALLOWED_CHANGE = new Set([
  // Engine (deterministic gate)
  's1:gate#0', 's1:ENGINE_EXPORTS#0',
  // account / positions inputs
  's1:loadCore#0', 's1:buildSpreads#0', 's1:demoData#0', 's1:analyze#0',
  // manual gate + its view
  's1:runGate#0', 's1:gateView#0',
  // candidate generation + paper trading
  's1:pickVertical#0', 's1:openPaper#0', 's1:paperEvidence#0', 's1:adaptRules#0',
  // Decision Records
  's1:DR_SCHEMA#0', 's1:drLuna#0', 's1:drGate#0', 's1:drGateMerge#0', 's1:drGateCtx#0', 's1:drTrade#0', 's1:drEmFor#0', 's1:drRel#0',
  's1:drCaptureScheduled#0', 's1:drGateTrade#0', 's1:drRecordPaper#0', 's1:drRecordGate#0', 's1:drDetail#0', 's1:drResolve#0',
  // v30 correction pass (approved): canonical book risk feeds LUNA (watcher) + account-risk card; neutral export header; BUILD label
  's1:watcher#0', 's1:accountRiskBlock#0', 's1:drExport#0', 's1:BUILD#0',
  // v30 quantity UI correction (approved): input max 20 -> 3 (UX only; the Gate remains the enforcement authority)
  's1:initGate#0',
]);
// New top-level declarations the implementation may add (names only; anything else is a failure).
export const ALLOWED_NEW = new Set(['HARD_RULES', 'HARD_RULES_HASH', 'HARD_RULES_POLICY', 'hrFreeze', 'hrHash', 'etDateOf', 'calendarDte', 'toCents',
  'bookRisk', 'hardInputFrom', 'evaluateHardRules', 'finalizeGate', 'advisoryChecks', 'gateCondor', 'canonicalEM', 'classifyEM',
  'hardAcctState', 'loadChainFor', 'eligibleExps', 'loadEligibleChain',
  // v30 correction pass
  'canonicalBookRisk', 'paperAcctState', 'demoStamp', 'PAPER_START_EQUITY'].map(n => `s1:${n}#0`));

const base = readBaseline(), cur = readCurrent();
const B = regions(base), C = regions(cur);
const FEATURES = JSON.parse(readFileSync(new URL('../lib/v29-features.json', import.meta.url), 'utf8'));

test('the pinned baseline is exactly the published BUILD v29', () => {
  assert.equal(sha256(Buffer.from(base, 'utf8')), BASELINE_SHA256);
  assert.equal(Buffer.byteLength(base), BASELINE_BYTES);
  assert.match(base, /BUILD="v29"/);
});

test('the shipped build is v30 (the frozen v29 fingerprint above remains the baseline evidence)', () => {
  assert.match(cur, /const BUILD="v30";/);
  assert.ok(!/BUILD="v29"/.test(cur));
});

test('HTML, CSS and markup outside <script> are byte-identical to v29', () => {
  assert.equal(sha256(outsideScripts(cur)), sha256(outsideScripts(base)));
});

test('every intentional v29 addition (theta panel, futures, landing block, agent positions, freshness/SPY checks) is byte-identical', () => {
  assert.equal(Object.keys(FEATURES).length, 17);
  for (const [k, sha] of Object.entries(FEATURES)) {
    assert.equal(B.get(k).sha, sha, `baseline manifest ${k}`);
    assert.ok(C.has(k), `${k} still exists`);
    assert.equal(C.get(k).sha, sha, `${k} unchanged`);
    assert.ok(!ALLOWED_CHANGE.has(k));
  }
});

test('every v29 region outside the approved change set is byte-identical; none removed; only approved new declarations added', () => {
  const changed = [], removed = [], added = [];
  for (const [k, v] of B) { if (!C.has(k)) removed.push(k); else if (C.get(k).sha !== v.sha && !ALLOWED_CHANGE.has(k)) changed.push(k); }
  for (const k of C.keys()) if (!B.has(k) && !ALLOWED_NEW.has(k)) added.push(k);
  assert.deepEqual(changed, [], 'unapproved changes');
  assert.deepEqual(removed, [], 'removed regions');
  assert.deepEqual(added, [], 'unapproved new declarations');
});
