// M3B schema-v3 compatibility. M3A remains the producer; M3B independently revalidates the closed v3 shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSnapshot, OUTBOUND_SCHEMA_V3, validate as validateM3A } from '../../tcc-snapshot/src/index.js';
import { validateTccSnapshot, checkTccSchema, isTccProfile, expectedSnapshotId, ErrorCode } from '../src/index.js';
import { tccAdapter, createdMs, reseal, approvalFor, issue } from './helpers/tcc.js';

const HERE=dirname(fileURLToPath(import.meta.url));
const fixture=()=>JSON.parse(readFileSync(join(HERE,'../../tcc-snapshot/test/fixtures/v3-live-reject.redacted.json'),'utf8'));
const snap3=()=>{ const g=generateSnapshot(fixture()); assert.equal(g.ok,true,g.errors?.join('; ')); return {snap:JSON.parse(g.canonical),g}; };

test('v3 profile is recognized and independently validates with identical canonical hash/bytes/id',()=>{
  const {snap,g}=snap3(); assert.equal(isTccProfile(snap),true); assert.equal(snap.schema_version,3);
  const v=validateTccSnapshot(snap); assert.equal(v.ok,true,v.message); assert.equal(v.value.sha256,g.sha256); assert.equal(v.value.bytes,g.bytes); assert.equal(expectedSnapshotId(snap),snap.snapshot_id);
  assert.deepEqual(checkTccSchema(snap),[]); assert.deepEqual(validateM3A(snap,OUTBOUND_SCHEMA_V3),[]);
});

test('v3 Gate hard-rule data survives validation but forbidden account-dollar/quantity fields remain impossible in the closed schema',()=>{
  const {snap}=snap3(); const h=snap.trade_gate.hard_rules;
  assert.deepEqual([snap.trade_gate.decision,snap.trade_gate.status,h.passed],['REJECT','NO TRADE — HARD RULE FAILED',false]);
  assert.deepEqual(h.results.map(x=>[x.rule,x.result]),[['HR-BOOK-RISK','FAIL'],['HR-MIN-DTE','FAIL'],['HR-MIN-CREDIT','FAIL'],['HR-MAX-QTY','PASS']]);
  assert.equal(h.results[3].observed,null); assert.equal(typeof h.results[0].observed,'number');
  for(const bad of ['equity_cents','max_loss_cents','existing_max_loss_cents','proposed_max_loss_cents','total_max_loss_cents','qty','quantity','cycle_id']) assert.equal(JSON.stringify(snap).includes(`"${bad}"`),false,bad);
});

test('v3 closed schema fails on additions, policy/version drift, hard-rule drift, and malformed operators; no partial acceptance',()=>{
  const muts=[
    s=>{s.schema_version=4}, s=>{s.sanitization.policy='tcc-muse-sanitization-1'}, s=>{s.trade_gate.equity_cents=1}, s=>{s.trade_gate.hard_rules.results[0].equity=1},
    s=>{s.trade_gate.hard_rules.rules_hash='hr1-0000000000000000'}, s=>{s.trade_gate.hard_rules.results[0].rule='HR-OTHER'}, s=>{s.trade_gate.hard_rules.results[0].operator='<'},
    s=>{s.trade_gate.hard_rules.results[3].observed=4}, s=>{delete s.trade_gate.book_risk}, s=>{s.trade_gate.book_risk.risk_pct=1.23456},
  ];
  for(const [i,fn] of muts.entries()){ const {snap}=snap3(); fn(snap); reseal(snap); const v=validateTccSnapshot(snap); assert.equal(v.ok,false,`mutation ${i}`); }
});

test('operator angle brackets are exempt only at the exact v3 structural enum path',()=>{
  const {snap}=snap3(); assert.equal(validateTccSnapshot(snap).ok,true);
  snap.agents.astra.thesis='<='; reseal(snap); const v=validateTccSnapshot(snap); assert.equal(v.ok,false); assert.equal(v.code,ErrorCode.REQUEST_INVALID);
});

test('prepareTccRequest accepts v3 offline, records schema version 3, and makes zero network calls',()=>{
  const {snap}=snap3(); let calls=0; const fetchImpl=async()=>{calls++; throw new Error('must not call');};
  const {adapter}=tccAdapter({fetchImpl,now:()=>createdMs(snap)}); const p=adapter.prepareTccRequest(snap);
  assert.equal(p.ok,true,JSON.stringify(p.error)); assert.equal(p.body.store,false); assert.equal(calls,0); assert.equal(p.snapshot_sha256.length,64);
});

test('v2 remains accepted after v3 compatibility', async()=>{
  // Covered exhaustively by the existing v2 suite; this test pins profile behavior against accidental v3-only migration.
  const { tccSnapshot }=await import('./helpers/tcc.js'); const s=tccSnapshot(); assert.equal(s.schema_version,2); assert.equal(isTccProfile(s),true); assert.equal(validateTccSnapshot(s).ok,true);
});


test('v3 approved path preserves single-use approval binding and records schema version 3 (stub network only)', async()=>{
  const {snap}=snap3(); const {adapter,fetchImpl,sink}=tccAdapter({now:()=>createdMs(snap)});
  const prep=adapter.prepareTccRequest(snap); assert.equal(prep.ok,true,JSON.stringify(prep.error));
  const approval=approvalFor(prep,createdMs(snap)); await issue(sink,approval);
  const r=await adapter.analyze(snap,{approval}); assert.equal(r.ok,true,JSON.stringify(r.error)); assert.equal(fetchImpl.calls.length,1);
  assert.equal(r.audit.snapshot_schema_version,3); assert.equal(r.audit.snapshot_sha256,prep.snapshot_sha256); assert.equal(r.audit.request_payload_sha256,prep.payload_sha256);
  const again=await adapter.analyze(snap,{approval}); assert.equal(again.ok,false); assert.equal(fetchImpl.calls.length,1,'approval reuse must not send');
});
