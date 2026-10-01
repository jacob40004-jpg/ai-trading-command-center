// M3B: the audit record carries metadata and hashes only, and the file sink is append-only, outside the repo, owner-only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync, readdirSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCode, TCC_AUDIT_FIELDS, createMuseAdapter } from '../src/index.js';
import { createFileAuditSink, REPO_ROOT } from '../scripts/audit-sink.mjs';
import { jsonResponse, FAKE_KEY } from './helpers/fixtures.js';
import { tccSnapshot, createdMs, countingFetch, memSink, approvalFor, issue, validReview, tccCompletion, TCC_ENV } from './helpers/tcc.js';

const snap = tccSnapshot();
const T = createdMs(snap);
const COMPLETION_MARKER = 'COMPLETION-MARKER-resistance-sits-close';
const tmp = () => mkdtempSync(join(tmpdir(), 'm3b-audit-'));

async function fullRun(sink, { id = 'APR-00112233aabbccdd', issued = true } = {}) {
  const review = validReview(snap); review.market_assessment.summary = `${COMPLETION_MARKER} and trend evidence is mixed.`;
  const f = countingFetch(() => jsonResponse(tccCompletion(review), 200, { 'x-request-id': 'req_0123' }));
  const a = createMuseAdapter({ env: TCC_ENV, overrides: { minGapMs: 0 }, fetchImpl: f, now: () => T + 1000, auditSink: sink });
  const p = a.prepareTccRequest(snap);
  const approval = approvalFor(p, T, { id });
  if (issued) { try { await issue(sink, approval); } catch { /* a corrupt or refusing sink is what some tests exercise */ } }
  return { r: await a.analyze(snap, { approval }), p, calls: f.calls };
}

test('the TCC audit record has exactly the v2 fields and contains NO snapshot, prompt, completion, credential or identifier', async () => {
  const sink = memSink();
  const { r, p, calls } = await fullRun(sink);
  assert.equal(r.ok, true, JSON.stringify(r.error));
  for (const rec of [...sink.pre, ...sink.fin, r.audit]) {
    assert.deepEqual(Object.keys(rec).sort(), [...TCC_AUDIT_FIELDS].sort());
    const text = JSON.stringify(rec);
    for (const leak of [FAKE_KEY, 'Bearer', COMPLETION_MARKER, 'SNAPSHOT_DATA', 'External Intelligence', 'Above 20-day average', 'Resistance 502', 'JOLTs', 'DR-2099', 'SENTINEL', '"messages"', calls[0].init.body.slice(40, 120)]) {
      assert.ok(!text.includes(leak), `audit ${rec.audit_phase} leaked ${leak.slice(0, 30)}`);
    }
  }
  const fin = r.audit;
  assert.equal(fin.audit_schema_version, 2);
  assert.equal(fin.audit_phase, 'FINAL');
  assert.equal(fin.snapshot_sha256, p.snapshot_sha256);
  assert.equal(fin.request_payload_sha256, p.payload_sha256);
  assert.equal(fin.snapshot_schema, 'TCC_MUSE_SNAPSHOT'); assert.equal(fin.snapshot_schema_version, 2);
  assert.equal(fin.declared_prompt_version, 'muse-m2-adversarial-v1');
  assert.equal(fin.prompt_version_used, 'muse-m3-adversarial-v1');
  assert.equal(fin.model_id_configured, 'muse-spark-1.3'); assert.equal(fin.model_id_returned, 'muse-spark-1.3');
  assert.equal(fin.store_false_sent, true); assert.equal(fin.store_false_status, 'REQUEST_SIDE_ENFORCED');
  assert.deepEqual(fin.tools_enabled, []); assert.equal(fin.tool_fields_sent, false); assert.equal(fin.tool_calls_count, 0);
  assert.equal(fin.retries_allowed, 0); assert.equal(fin.attempts, 1); assert.equal(fin.cache_used, false);
  assert.equal(fin.finish_reason, 'stop'); assert.equal(fin.http_status, 200); assert.equal(fin.provider_request_id, 'req_0123');
  assert.deepEqual(fin.token_usage, { prompt_tokens: 5400, completion_tokens: 900, cached_tokens: null, reasoning_tokens: 400 });
  assert.equal(typeof fin.estimated_cost_usd, 'number');
  assert.equal(fin.approval_id, 'APR-00112233aabbccdd'); assert.equal(fin.approval_bound, true);
  assert.equal(sink.pre.length, 1); assert.equal(sink.pre[0].audit_phase, 'PRE_SEND'); assert.equal(sink.pre[0].outcome, 'PENDING_SEND');
});

test('token usage is recorded as returned, and left null (never invented) when Meta does not return it', async () => {
  const f = countingFetch(() => { const c = tccCompletion(validReview(snap)); delete c.usage; return jsonResponse(c); });
  const sink = memSink();
  const a = createMuseAdapter({ env: TCC_ENV, overrides: { minGapMs: 0 }, fetchImpl: f, now: () => T + 1000, auditSink: sink });
  const r = await a.analyze(snap, { approval: await issue(sink, approvalFor(a.prepareTccRequest(snap), T)) });
  assert.equal(r.ok, true);
  assert.equal(r.audit.token_usage, null); assert.equal(r.audit.estimated_cost_usd, null);
});

test('FILE SINK: outside the repository, directory 0700, file 0600, one line per record, monthly file name', async () => {
  const dir = tmp();
  try {
    const sink = createFileAuditSink({ dir: join(dir, 'audit'), now: () => T + 1000 });
    const { r } = await fullRun(sink);
    assert.equal(r.ok, true);
    const files = sink.files();
    assert.deepEqual(files, ['muse-audit-2099-01.jsonl']);
    if (process.platform !== 'win32') {
      assert.equal(statSync(sink.dir).mode & 0o777, 0o700);
      assert.equal(statSync(join(sink.dir, files[0])).mode & 0o777, 0o600);
    }
    const lines = readFileSync(join(sink.dir, files[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(lines.map(l => l.record_type), ['APPROVAL', 'PRE_SEND', 'FINAL']);   // issued, then sent, then concluded
    assert.ok(!readFileSync(join(sink.dir, files[0]), 'utf8').includes(FAKE_KEY));
    assert.ok(!readFileSync(join(sink.dir, files[0]), 'utf8').includes(COMPLETION_MARKER));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('FILE SINK is append-only and persistent: a restart sees prior approvals (reuse refused) and prior sends (daily cap)', async () => {
  const dir = tmp();
  try {
    const d = join(dir, 'audit');
    const s1 = createFileAuditSink({ dir: d, now: () => T + 1000 });
    assert.equal((await fullRun(s1, { id: 'APR-1111111111111111' })).r.ok, true);
    const before = readFileSync(join(d, 'muse-audit-2099-01.jsonl'), 'utf8');
    const s2 = createFileAuditSink({ dir: d, now: () => T + 2000 });
    const reuse = await fullRun(s2, { id: 'APR-1111111111111111' });
    assert.equal(reuse.r.error.code, ErrorCode.APPROVAL_REUSED); assert.equal(reuse.calls.length, 0);
    const after = readFileSync(join(d, 'muse-audit-2099-01.jsonl'), 'utf8');
    assert.ok(after.startsWith(before), 'existing lines are never rewritten');
    assert.equal(await s2.countPreSendOnDay('2099-01-01'), 1);
    await fullRun(s2, { id: 'APR-2222222222222222' });
    await fullRun(s2, { id: 'APR-3333333333333333' });
    const capped = await fullRun(createFileAuditSink({ dir: d, now: () => T + 3000 }), { id: 'APR-4444444444444444' });
    assert.equal(capped.r.error.code, ErrorCode.DAILY_CAP_REACHED); assert.equal(capped.calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('FILE SINK refuses a directory inside the repository, including through a symlink', () => {
  assert.throws(() => createFileAuditSink({ dir: join(REPO_ROOT, 'muse-adapter', '.muse-audit-test') }), /outside the repository/);
  assert.throws(() => createFileAuditSink({ dir: REPO_ROOT }), /outside the repository/);
  const dir = tmp();
  try {
    const link = join(dir, 'link');
    symlinkSync(join(REPO_ROOT, 'muse-adapter'), link);
    assert.throws(() => createFileAuditSink({ dir: link }), /outside the repository/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(join(REPO_ROOT, 'muse-adapter', '.muse-audit-test'), { recursive: true, force: true }); }
});

test('FILE SINK rejects malformed records, extra fields, and anything that looks like raw content or a credential', async () => {
  const dir = tmp();
  try {
    const sink = createFileAuditSink({ dir: join(dir, 'a'), now: () => T });
    const { r } = await fullRun(memSink());
    const good = { ...r.audit, audit_phase: 'PRE_SEND' };
    await sink.appendPreSend(good);
    for (const bad of [null, [], {}, { ...good, extra: 1 }, (({ snapshot_id, ...x }) => x)(good), { ...good, audit_phase: 'FINAL' },
      { ...good, failure_reason: 'Bearer abcdef' }, { ...good, failure_reason: '<<<SNAPSHOT_DATA' }, { ...good, failure_reason: 'META_MODEL_API_KEY=x' }]) {
      await assert.rejects(sink.appendPreSend(bad));
    }
    await assert.rejects(sink.appendApproval({ approval_id: 'APR-1', extra: 1 }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a corrupt audit file fails closed: the adapter refuses to send (AUDIT_FAILED), no network', async () => {
  const dir = tmp();
  try {
    const d = join(dir, 'a'); mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'muse-audit-2099-01.jsonl'), '{not json\n');
    const { r, calls } = await fullRun(createFileAuditSink({ dir: d, now: () => T + 1000 }));
    assert.equal(r.error.code, ErrorCode.AUDIT_FAILED); assert.equal(calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('blocked attempts are audited too (FINAL record), without consuming the approval', async () => {
  const sink = memSink();
  const f = countingFetch();
  const a = createMuseAdapter({ env: TCC_ENV, overrides: { minGapMs: 0 }, fetchImpl: f, now: () => T + 1000, auditSink: sink });
  const r = await a.analyze(snap, { approval: approvalFor(a.prepareTccRequest(snap), T, { payloadSha: 'e'.repeat(64) }) });
  assert.equal(r.error.code, ErrorCode.APPROVAL_MISMATCH);
  assert.equal(sink.pre.length, 0); assert.equal(sink.fin.length, 1); assert.equal(sink.fin[0].outcome, 'BLOCKED_APPROVAL');
  assert.equal(f.calls.length, 0);
});
