// M3B isolation: static inspection still passes with the new modules, no broker path exists, and the operator script's
// dry-run and approve steps make no network calls. "run" refuses without the explicit live switch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInspection } from '../scripts/security-inspect.mjs';
import { dryRun, approve, run } from '../scripts/tcc-live-verify.mjs';
import { createFileAuditSink } from '../scripts/audit-sink.mjs';
import { jsonResponse, FAKE_KEY } from './helpers/fixtures.js';
import { tccSnapshot, createdMs, PINNED_URL, validReview, tccCompletion } from './helpers/tcc.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'tcc-live-verify.mjs');
const snap = tccSnapshot();
const T = createdMs(snap);
const tmp = () => mkdtempSync(join(tmpdir(), 'm3b-iso-'));

test('STATIC: the inspector passes with every new module; validators and templates have no import path to the network client', () => {
  const { findings, report } = runInspection();
  assert.deepEqual(findings, []);
  for (const f of ['tcc-snapshot-schema.js', 'tcc-text-templates.js']) {
    assert.ok(report.graph[f], f);
    assert.ok(!report.graph[f].includes('./client.js'), `${f} must not import the client`);
  }
  assert.deepEqual(report.externalImports, ['node:crypto', 'node:util']);
});

test('NO BROKER PATH: no src module names a broker, Robinhood tool, order tool, Trade Gate writer, agent weight or Decision Record writer', () => {
  const src = join(ROOT, 'src');
  for (const f of readdirSync(src).filter(n => n.endsWith('.js') && n !== 'detectors.js')) {
    const code = readFileSync(join(src, f), 'utf8');
    assert.ok(!/place_(equity|option|crypto)_order|cancel_\w*order|mcp__|agent\.robinhood|drCreate|drResolve|setWeights|TradeGate/i.test(code), f);
    assert.ok(!/from ['"](\.\.\/)+(tcc-snapshot|index\.html)/.test(code), `${f} imports outside the adapter`);
  }
});

test('DRY RUN (exported): exact request summary, zero network attempts, no credential needed or read', () => {
  const r = dryRun({ snapshot: snap, env: { META_MODEL_API_KEY: FAKE_KEY }, asOfMs: T + 1000 });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.network_attempts, 0);
  assert.equal(r.endpoint, PINNED_URL); assert.equal(r.method, 'POST'); assert.equal(r.redirect, 'error'); assert.equal(r.model, 'muse-spark-1.3');
  assert.deepEqual(r.body_keys, ['model', 'messages', 'max_completion_tokens', 'reasoning_effort', 'response_format', 'store']);
  assert.equal(r.store, false); assert.deepEqual(r.tool_fields, []);
  assert.equal(r.retries_allowed, 0); assert.equal(r.cache_used, false);
  assert.match(r.snapshot_sha256, /^[0-9a-f]{64}$/); assert.match(r.payload_sha256, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(r).includes(FAKE_KEY));
  const stale = dryRun({ snapshot: snap, env: {}, asOfMs: T + 1_800_001 });
  assert.equal(stale.ok, false); assert.equal(stale.error.code, 'STALE_SNAPSHOT'); assert.equal(stale.network_attempts, 0);
});

test('DRY RUN (CLI subprocess) under a preload that traps every network primitive: zero attempts, exit 0', () => {
  const dir = tmp();
  try {
    const f = join(dir, 'snap.json'), log = join(dir, 'net.log'), guard = join(dir, 'guard.cjs');
    writeFileSync(f, JSON.stringify(snap));
    writeFileSync(guard, `const fs=require('fs');const L=${JSON.stringify(log)};const hit=n=>{fs.appendFileSync(L,n+'\\n');throw new Error('BLOCKED '+n)};
for (const m of ['net','tls','http','https','http2','dns']) { const x=require(m); for (const k of ['connect','createConnection','request','get','lookup','resolve']) if (typeof x[k]==='function') x[k]=()=>hit(m+'.'+k); }
require('net').Socket.prototype.connect=()=>hit('socket.connect'); globalThis.fetch=()=>hit('fetch'); process.on('exit',()=>fs.appendFileSync(L,'<exit>\\n'));`);
    const r = spawnSync(process.execPath, ['--require', guard, SCRIPT, 'dry-run', f, '--as-of', new Date(T + 1000).toISOString()], { encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(log, 'utf8'), '<exit>\n', 'no network attempt of any kind');
    const out = JSON.parse(r.stdout);
    assert.equal(out.network_attempts, 0); assert.equal(out.store, false); assert.equal(out.endpoint, PINNED_URL);
    assert.ok(!r.stdout.includes('"body"'), 'the full payload is only printed on --show-payload');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('APPROVE: writes a single-use, 10-minute approval to the out-of-repo sink; malformed hashes refused', async () => {
  const dir = tmp();
  try {
    const sink = createFileAuditSink({ dir: join(dir, 'a'), now: () => T });
    const a = await approve({ sink, snapshotSha: 'a'.repeat(64), payloadSha: 'b'.repeat(64), now: () => T });
    assert.match(a.approval_id, /^APR-[0-9a-f]{16}$/);
    assert.equal(Date.parse(a.expires_at) - Date.parse(a.issued_at), 600_000);
    assert.deepEqual(await sink.findApproval(a.approval_id), a);
    for (const [s, p] of [['A'.repeat(64), 'b'.repeat(64)], ['a'.repeat(63), 'b'.repeat(64)], [undefined, 'b'.repeat(64)]]) await assert.rejects(approve({ sink, snapshotSha: s, payloadSha: p }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('RUN refuses unless MUSE_LIVE_TCC_REQUEST=1 and the flag are both set, and never touches fetch when refusing', async () => {
  const dir = tmp();
  try {
    const sink = createFileAuditSink({ dir: join(dir, 'a'), now: () => T });
    let calls = 0; const f = async () => { calls++; };
    for (const env of [{}, { MUSE_TCC_SNAPSHOTS_ENABLED: '1' }, { MUSE_LIVE_TCC_REQUEST: '1' }, { MUSE_LIVE_TCC_REQUEST: 'yes', MUSE_TCC_SNAPSHOTS_ENABLED: '1' }]) {
      const r = await run({ snapshot: snap, approvalId: 'APR-0000000000000000', env: { META_MODEL_API_KEY: FAKE_KEY, MUSE_MODEL_ID: 'muse-spark-1.3', ...env }, sink, fetchImpl: f });
      assert.equal(r.ok, false); assert.ok(r.refused, JSON.stringify(env));
    }
    const noApproval = await run({ snapshot: snap, approvalId: 'APR-0000000000000000', env: { MUSE_LIVE_TCC_REQUEST: '1', MUSE_TCC_SNAPSHOTS_ENABLED: '1' }, sink, fetchImpl: f });
    assert.match(noApproval.refused, /No approval/);
    assert.equal(calls, 0);
    // CLI: refusal without the live switch, and --as-of is not allowed for a live run
    const sf = join(dir, 'snap.json'); writeFileSync(sf, JSON.stringify(snap));
    const env = { PATH: process.env.PATH, MUSE_AUDIT_DIR: join(dir, 'a'), MUSE_TCC_SNAPSHOTS_ENABLED: '1' };
    const c1 = spawnSync(process.execPath, [SCRIPT, 'run', sf, '--approval-id', 'APR-0000000000000000'], { encoding: 'utf8', env, timeout: 20000 });
    assert.equal(c1.status, 1); assert.match(JSON.parse(c1.stdout).refused, /MUSE_LIVE_TCC_REQUEST is not "1"/);
    const c2 = spawnSync(process.execPath, [SCRIPT, 'run', sf, '--approval-id', 'APR-0000000000000000', '--as-of', '2099-01-01T00:00:00Z'], { encoding: 'utf8', env: { ...env, MUSE_LIVE_TCC_REQUEST: '1' }, timeout: 20000 });
    assert.equal(c2.status, 2); assert.match(c2.stderr, /--as-of is not permitted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('RUN end to end with a STUB fetch (never the real network): approve -> run makes exactly one call to the pinned URL', async () => {
  const dir = tmp();
  try {
    const now = Date.now();
    // run() always uses the real clock (by design), so this test generates a SYNTHETIC snapshot dated now via the M3A generator.
    const { genFrom, mutated } = await import('./helpers/tcc.js');
    const iso = new Date(now).toISOString();
    const fresh = genFrom(mutated((r, d) => { d.timestamp = iso; d.timing.decision_created_at = iso; })).snap;
    const sink = createFileAuditSink({ dir: join(dir, 'a') });
    const prep = dryRun({ snapshot: fresh, env: { MUSE_MODEL_ID: 'muse-spark-1.3' } });
    assert.equal(prep.ok, true, JSON.stringify(prep.error));
    const a = await approve({ sink, snapshotSha: prep.snapshot_sha256, payloadSha: prep.payload_sha256 });
    const calls = [];
    const stub = async (url, init) => { calls.push({ url: String(url), init }); return jsonResponse(tccCompletion(validReview(fresh))); };
    const r = await run({ snapshot: fresh, approvalId: a.approval_id, env: { META_MODEL_API_KEY: FAKE_KEY, MUSE_MODEL_ID: 'muse-spark-1.3', MUSE_TCC_SNAPSHOTS_ENABLED: '1', MUSE_LIVE_TCC_REQUEST: '1' }, sink, fetchImpl: stub });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(calls.length, 1); assert.equal(calls[0].url, PINNED_URL);
    const second = await run({ snapshot: fresh, approvalId: a.approval_id, env: { META_MODEL_API_KEY: FAKE_KEY, MUSE_MODEL_ID: 'muse-spark-1.3', MUSE_TCC_SNAPSHOTS_ENABLED: '1', MUSE_LIVE_TCC_REQUEST: '1' }, sink, fetchImpl: stub });
    assert.equal(second.error.code, 'APPROVAL_REUSED'); assert.equal(calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
