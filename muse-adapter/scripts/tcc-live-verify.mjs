#!/usr/bin/env node
// M3B controlled verification for ONE real-derived Muse request. THREE separate steps; the first two never touch the network.
//
//   1. dry-run  <snapshot.json> [--show-payload] [--as-of <ISO>]   exact request that WOULD be sent, its hashes and size. Offline.
//   2. approve  --snapshot-sha <hex64> --payload-sha <hex64>        records a single-use approval valid for 10 minutes. Offline.
//   3. run      <snapshot.json> --approval-id <APR-...>             sends ONE request. Requires MUSE_LIVE_TCC_REQUEST=1,
//                                                                    MUSE_TCC_SNAPSHOTS_ENABLED=1 and META_MODEL_API_KEY.
//
// "run" is NOT authorized yet. It exists so the eventual approved verification uses reviewed, tested code.
// --as-of is accepted by dry-run ONLY (to show the request for an older snapshot); "run" always uses the real clock.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createMuseAdapter } from '../src/index.js';
import { createFileAuditSink, DEFAULT_AUDIT_DIR } from './audit-sink.mjs';

const PASSED_ENV = ['META_MODEL_API_KEY', 'MUSE_MODEL_ID', 'MUSE_TIMEOUT_MS', 'MUSE_MAX_COMPLETION_TOKENS', 'MUSE_REASONING_EFFORT', 'MUSE_TCC_SNAPSHOTS_ENABLED'];
const pick = env => Object.fromEntries(PASSED_ENV.filter(k => env[k] !== undefined).map(k => [k, env[k]]));
const HEX64 = /^[0-9a-f]{64}$/;
const sha = s => (typeof s === 'string' ? s : '');

export function dryRun({ snapshot, env = {}, asOfMs = null }) {
  let attempts = 0;
  const trap = async () => { attempts++; throw new Error('dry run: network is disabled'); };
  // The dry run never needs or reads a credential. The flag is enabled for preparation only; preparation cannot send.
  const cfgEnv = { ...pick(env), MUSE_TCC_SNAPSHOTS_ENABLED: '1' };
  delete cfgEnv.META_MODEL_API_KEY;
  if (cfgEnv.MUSE_MODEL_ID === undefined) cfgEnv.MUSE_MODEL_ID = 'muse-spark-1.3';
  const adapter = createMuseAdapter({ env: cfgEnv, fetchImpl: trap, now: asOfMs == null ? undefined : () => asOfMs });
  const p = adapter.prepareTccRequest(snapshot);
  if (!p.ok) return { ok: false, error: p.error, snapshot_sha256: p.snapshot_sha256, freshness_age_s: p.freshness_age_s, network_attempts: attempts };
  const b = p.body;
  return {
    ok: true, mode: 'DRY_RUN', as_of: asOfMs == null ? 'real clock' : new Date(asOfMs).toISOString(),
    endpoint: p.endpoint, method: 'POST', redirect: 'error', model: p.model,
    snapshot_sha256: p.snapshot_sha256, snapshot_bytes: p.snapshot_bytes, payload_sha256: p.payload_sha256, payload_bytes: p.payload_bytes,
    body_keys: Object.keys(b), store: b.store, tool_fields: Object.keys(b).filter(k => /tool|function|search|mcp|file/i.test(k)),
    max_completion_tokens: b.max_completion_tokens, reasoning_effort: b.reasoning_effort,
    response_format: { type: b.response_format.type, name: b.response_format.json_schema.name, strict: b.response_format.json_schema.strict },
    messages: b.messages.map(m => ({ role: m.role, bytes: Buffer.byteLength(m.content) })),
    declared_prompt_version: p.declared_prompt_version, prompt_version_used: p.prompt_version_used, prompt_sha256: p.prompt_sha256,
    retries_allowed: p.retries_allowed, cache_used: p.cache_used, store_false_status: p.store_false_status, freshness_age_s: p.freshness_age_s,
    network_attempts: attempts, body: b,
  };
}

export async function approve({ sink, snapshotSha, payloadSha, now = () => Date.now() }) {
  if (!HEX64.test(sha(snapshotSha)) || !HEX64.test(sha(payloadSha))) throw new Error('Both --snapshot-sha and --payload-sha must be 64 lowercase hex characters.');
  const t = now();
  const approval = { approval_id: `APR-${randomBytes(8).toString('hex')}`, snapshot_sha256: snapshotSha, payload_sha256: payloadSha,
    issued_at: new Date(t).toISOString(), expires_at: new Date(t + 10 * 60 * 1000).toISOString() };
  await sink.appendApproval(approval);
  return approval;
}

export async function run({ snapshot, approvalId, env, sink, fetchImpl }) {
  if (env.MUSE_LIVE_TCC_REQUEST !== '1') return { ok: false, refused: 'MUSE_LIVE_TCC_REQUEST is not "1". The live request was not attempted.' };
  if (env.MUSE_TCC_SNAPSHOTS_ENABLED !== '1') return { ok: false, refused: 'MUSE_TCC_SNAPSHOTS_ENABLED is not "1". The live request was not attempted.' };
  if (typeof approvalId !== 'string' || !/^APR-[0-9a-f]{16}$/.test(approvalId)) return { ok: false, refused: 'A valid --approval-id is required.' };
  const approval = await sink.findApproval(approvalId);
  if (!approval) return { ok: false, refused: 'No approval with that id exists in the audit directory.' };
  const adapter = createMuseAdapter({ env: pick(env), fetchImpl, auditSink: sink });
  return adapter.analyze(snapshot, { approval });
}

// ------------------------------------------------------------------ CLI
const arg = (argv, name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
async function main(argv) {
  const [cmd, file] = argv;
  const readSnapshot = p => JSON.parse(readFileSync(p, 'utf8'));
  if (cmd === 'dry-run') {
    const asOf = arg(argv, '--as-of');
    const asOfMs = asOf === undefined ? null : Date.parse(asOf);
    if (asOf !== undefined && !Number.isFinite(asOfMs)) { console.error('--as-of must be an ISO timestamp'); return 2; }
    const r = dryRun({ snapshot: readSnapshot(file), env: process.env, asOfMs });
    const { body, ...summary } = r;
    console.log(JSON.stringify(summary, null, 2));
    if (r.ok && argv.includes('--show-payload')) console.log(JSON.stringify(body));
    return r.ok ? 0 : 1;
  }
  const sink = createFileAuditSink({ dir: process.env.MUSE_AUDIT_DIR ?? DEFAULT_AUDIT_DIR });
  if (cmd === 'approve') {
    const a = await approve({ sink, snapshotSha: arg(argv, '--snapshot-sha'), payloadSha: arg(argv, '--payload-sha') });
    console.log(JSON.stringify({ approved: a, audit_dir: sink.dir, note: 'Single use. Expires in 10 minutes.' }, null, 2));
    return 0;
  }
  if (cmd === 'run') {
    if (argv.includes('--as-of')) { console.error('--as-of is not permitted for a live run.'); return 2; }
    const r = await run({ snapshot: readSnapshot(file), approvalId: arg(argv, '--approval-id'), env: process.env, sink, fetchImpl: globalThis.fetch });
    console.log(JSON.stringify(r.refused ? r : { ok: r.ok, error: r.error ?? null, audit: r.audit, result: r.ok ? r.result : undefined }, null, 2));
    return r.ok ? 0 : 1;
  }
  console.error('usage: tcc-live-verify.mjs dry-run <snapshot.json> [--show-payload] [--as-of ISO] | approve --snapshot-sha X --payload-sha Y | run <snapshot.json> --approval-id APR-...');
  return 2;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2)).then(c => process.exit(c), () => { console.error('failed closed'); process.exit(1); });
