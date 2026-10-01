// M3B hardening: the ADAPTER proves an approval was issued through its configured durable audit sink. A caller cannot
// construct an approval-shaped object and bypass the approve step. Every refusal happens before any network activity.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCode, createMuseAdapter } from '../src/index.js';
import { createFileAuditSink } from '../scripts/audit-sink.mjs';
import { snapshot, recordingFetch } from './helpers/fixtures.js';
import { tccSnapshot, createdMs, countingFetch, memSink, approvalFor, issue, TCC_ENV } from './helpers/tcc.js';

const snap = tccSnapshot();
const T = createdMs(snap);
const shiftIso = (iso, ms) => new Date(Date.parse(iso) + ms).toISOString();
function mk(sink, now = T + 1000) {
  const f = countingFetch();
  const adapter = createMuseAdapter({ env: TCC_ENV, overrides: { minGapMs: 0 }, fetchImpl: f, now: () => now, auditSink: sink });
  return { adapter, f, prep: adapter.prepareTccRequest(snap) };
}

test('a syntactically valid, hash-correct approval that was never issued through the sink is rejected; zero fetches', async () => {
  const sink = memSink();
  const { adapter, f, prep } = mk(sink);
  const fabricated = approvalFor(prep, T);                 // perfect shape, correct hashes, valid window, NOT persisted
  const r = await adapter.analyze(snap, { approval: fabricated });
  assert.equal(r.error.code, ErrorCode.APPROVAL_MISSING);
  assert.match(r.error.message, /not issued through the audit sink/);
  assert.equal(f.calls.length, 0);
  assert.equal(sink.pre.length, 0, 'no PRE_SEND record: nothing was about to be sent');
  assert.equal(r.audit.outcome, 'BLOCKED_APPROVAL');
  // an approval issued under a DIFFERENT id does not cover the fabricated one
  await issue(sink, approvalFor(prep, T, { id: 'APR-ffffffffffffffff' }));
  assert.equal((await adapter.analyze(snap, { approval: fabricated })).error.code, ErrorCode.APPROVAL_MISSING);
  assert.equal(f.calls.length, 0);
});

test('altered snapshot hash: rejected whether the SUPPLIED copy or the PERSISTED record differs; zero fetches', async () => {
  { // supplied copy altered (persisted one is the real approval)
    const sink = memSink(); const { adapter, f, prep } = mk(sink);
    const real = await issue(sink, approvalFor(prep, T));
    const r = await adapter.analyze(snap, { approval: { ...real, snapshot_sha256: 'a'.repeat(64) } });
    assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH); assert.equal(f.calls.length, 0);
  }
  { // persisted record differs from a supplied approval that is otherwise valid for this snapshot
    const sink = memSink(); const { adapter, f, prep } = mk(sink);
    const supplied = approvalFor(prep, T);
    await issue(sink, { ...supplied, snapshot_sha256: 'a'.repeat(64) });
    const r = await adapter.analyze(snap, { approval: supplied });
    assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH); assert.match(r.error.message, /recorded in the audit sink/); assert.equal(f.calls.length, 0);
  }
});

test('altered payload hash: rejected in both directions; zero fetches', async () => {
  { const sink = memSink(); const { adapter, f, prep } = mk(sink);
    const real = await issue(sink, approvalFor(prep, T));
    assert.equal((await adapter.analyze(snap, { approval: { ...real, payload_sha256: 'b'.repeat(64) } })).error.code, ErrorCode.APPROVAL_MISMATCH);
    assert.equal(f.calls.length, 0); }
  { const sink = memSink(); const { adapter, f, prep } = mk(sink);
    const supplied = approvalFor(prep, T);
    await issue(sink, { ...supplied, payload_sha256: 'b'.repeat(64) });
    const r = await adapter.analyze(snap, { approval: supplied });
    assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH); assert.match(r.error.message, /recorded in the audit sink/); assert.equal(f.calls.length, 0); }
});

test('altered issued_at (still a valid window) is rejected against the persisted approval; zero fetches', async () => {
  // shifting issued_at LATER keeps the window under 10 minutes, so only the sink comparison can catch it
  for (const delta of [1, 1000]) {
    const sink = memSink(); const { adapter, f, prep } = mk(sink, T + 2000);
    const real = await issue(sink, approvalFor(prep, T));
    const forged = { ...real, issued_at: shiftIso(real.issued_at, delta) };
    const r = await adapter.analyze(snap, { approval: forged });
    assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH, `issued_at +${delta} ms`); assert.equal(f.calls.length, 0);
  }
  // shifting it EARLIER stretches the window past 10 minutes: the window rule rejects it first (still before the network)
  const sink = memSink(); const { adapter, f, prep } = mk(sink, T + 2000);
  const real = await issue(sink, approvalFor(prep, T));
  assert.equal((await adapter.analyze(snap, { approval: { ...real, issued_at: shiftIso(real.issued_at, -1) } })).error.code, ErrorCode.APPROVAL_EXPIRED);
  assert.equal(f.calls.length, 0);
});

test('altered expires_at (still within 10 minutes) is rejected against the persisted approval; zero fetches', async () => {
  for (const delta of [-1, -60_000]) {
    const sink = memSink(); const { adapter, f, prep } = mk(sink);
    const real = await issue(sink, approvalFor(prep, T));
    const r = await adapter.analyze(snap, { approval: { ...real, expires_at: shiftIso(real.expires_at, delta) } });
    assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH, `expires_at ${delta} ms`); assert.equal(f.calls.length, 0);
  }
  // extending the window past what was issued (still under 10 minutes) is caught by the sink comparison
  const sink = memSink(); const { adapter, f, prep } = mk(sink);
  const real = await issue(sink, approvalFor(prep, T, { ttlMs: 300_000 }));
  assert.equal((await adapter.analyze(snap, { approval: { ...real, expires_at: shiftIso(real.expires_at, 60_000) } })).error.code, ErrorCode.APPROVAL_MISMATCH);
  assert.equal(f.calls.length, 0);
});

test('a persisted record that is not exactly the five approval fields is not trusted (APPROVAL_MISMATCH); zero fetches', async () => {
  const sink = memSink(); const { adapter, f, prep } = mk(sink);
  const supplied = approvalFor(prep, T);
  sink.approvals.push({ ...supplied, note: 'extra' });
  assert.equal((await adapter.analyze(snap, { approval: supplied })).error.code, ErrorCode.APPROVAL_MISMATCH);
  assert.equal(f.calls.length, 0);
});

test('the actual persisted approval succeeds EXACTLY ONCE; reuse is refused; this survives an adapter restart on the same file sink', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm3b-issue-'));
  try {
    const d = join(dir, 'audit');
    const sink1 = createFileAuditSink({ dir: d, now: () => T });
    const first = mk(sink1);
    const real = await issue(sink1, approvalFor(first.prep, T));
    const ok = await first.adapter.analyze(snap, { approval: real });
    assert.equal(ok.ok, true, JSON.stringify(ok.error)); assert.equal(first.f.calls.length, 1);
    assert.equal((await first.adapter.analyze(snap, { approval: real })).error.code, ErrorCode.APPROVAL_REUSED);
    assert.equal(first.f.calls.length, 1);
    // restart: new adapter, new sink object, same directory
    const sink2 = createFileAuditSink({ dir: d, now: () => T + 2000 });
    const second = mk(sink2, T + 2000);
    assert.deepEqual(await sink2.findApproval(real.approval_id), real, 'the issued approval persists');
    assert.equal((await second.adapter.analyze(snap, { approval: real })).error.code, ErrorCode.APPROVAL_REUSED);
    assert.equal(second.f.calls.length, 0);
    // a fabricated approval is still refused after restart; a newly ISSUED one still works once
    assert.equal((await second.adapter.analyze(snap, { approval: approvalFor(second.prep, T, { id: 'APR-0000000000000abc' }) })).error.code, ErrorCode.APPROVAL_MISSING);
    const fresh = await issue(sink2, approvalFor(second.prep, T + 1500, { id: 'APR-0000000000000def' }));
    assert.equal((await second.adapter.analyze(snap, { approval: fresh })).ok, true);
    assert.equal(second.f.calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sink capability: a sink without findApproval, or whose lookup fails, blocks the request (AUDIT_FAILED); zero fetches', async () => {
  const noFind = memSink(); delete noFind.findApproval;
  const failing = memSink({ failFind: true });
  for (const sink of [noFind, failing]) {
    const { adapter, f, prep } = mk(sink);
    const a = approvalFor(prep, T); sink.approvals.push({ ...a });
    const r = await adapter.analyze(snap, { approval: a });
    assert.equal(r.error.code, ErrorCode.AUDIT_FAILED); assert.equal(f.calls.length, 0); assert.equal(sink.pre.length, 0);
  }
});

test('the caller cannot change the approval after the checks start: the adapter works on a private copy', async () => {
  const sink = memSink(); const { adapter, f, prep } = mk(sink);
  const real = await issue(sink, approvalFor(prep, T));
  const supplied = { ...real };
  const p = adapter.analyze(snap, { approval: supplied });
  supplied.payload_sha256 = 'c'.repeat(64);   // mutate while the sink lookups are pending
  supplied.approval_id = 'APR-9999999999999999';
  const r = await p;
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.audit.approval_id, real.approval_id);
  assert.equal(f.calls.length, 1);
});

test('synthetic M2 behaviour is unchanged: no approval, no sink, and no issuance check are involved', async () => {
  for (const sink of [null, memSink()]) {
    const f = recordingFetch();
    const a = createMuseAdapter({ env: TCC_ENV, overrides: { minGapMs: 0 }, fetchImpl: f, auditSink: sink });
    const r = await a.analyze(snapshot());
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.result.schema_version, 1); assert.equal(r.audit.audit_schema_version, 1);
    assert.equal(f.calls.length, 1);
    if (sink) assert.equal(sink.pre.length + sink.fin.length + sink.approvals.length, 0, 'the M2 path never touches the TCC sink');
  }
});
