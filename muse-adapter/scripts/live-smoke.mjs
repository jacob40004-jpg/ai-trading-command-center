// OPT-IN live smoke test against the Meta Model API. SYNTHETIC FIXTURE ONLY.
//   MUSE_LIVE_SMOKE=1 META_MODEL_API_KEY=<key from your own environment> node scripts/live-smoke.mjs
// Without both variables it reports SKIPPED and sends nothing. It never asks for a key.
// It makes at most ONE request, prints the pre-transmission facts locally first, and never prints or stores
// the raw API response or the credential.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMuseAdapter } from '../src/index.js';
import { ALLOWED_BODY_KEYS } from '../src/client.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(ROOT, 'fixtures', 'synthetic-snapshot.json');   // the ONLY data file this script reads
const sha256 = s => createHash('sha256').update(s).digest('hex');

// adapterOverrides exists ONLY so tests can prove the one-request guard holds even if retries were enabled. The CLI never passes it.
export async function runLiveSmoke({ env = {}, fetchImpl = globalThis.fetch, log = () => {}, adapterOverrides = {} } = {}) {
  if (env.MUSE_LIVE_SMOKE !== '1' || !env.META_MODEL_API_KEY) {
    return { status: 'SKIPPED', lines: [], reason: 'Opt-in test: set MUSE_LIVE_SMOKE=1 and META_MODEL_API_KEY in your own local environment. No credential was requested or used, and nothing was sent.' };
  }
  const lines = [];
  const say = m => { lines.push(m); log(m); };
  const snapshot = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  if (snapshot.synthetic !== true || snapshot.data_origin !== 'SYNTHETIC_TEST_FIXTURE' || !String(snapshot.snapshot_id).startsWith('SYN-')) {
    return { status: 'FAIL', lines, reason: 'The fixture is not marked synthetic. Nothing was sent.' };
  }
  const modelId = env.MUSE_MODEL_ID ?? 'muse-spark-1.3';
  let sent = 0; let pre = null;
  const guardedFetch = async (url, init) => {
    sent += 1;
    if (sent > 1) throw new Error('The live smoke test is limited to ONE request.');
    const body = JSON.parse(init.body);
    for (const k of Object.keys(body)) if (!ALLOWED_BODY_KEYS.includes(k)) throw new Error(`Unexpected body key: ${k}`);
    if (!body.messages.some(m => m.role === 'user' && m.content.includes(snapshot.snapshot_id))) throw new Error('Outbound payload is not the synthetic fixture.');
    pre = { snapshot_id: snapshot.snapshot_id, synthetic: true, request_bytes: Buffer.byteLength(init.body), model_id: body.model, payload_sha256: sha256(init.body), endpoint: String(url), store: body.store, tools_offered: 'tools' in body, max_completion_tokens: body.max_completion_tokens, reasoning_effort: body.reasoning_effort };
    say(`[live-smoke] PRE-SEND snapshot_id=${pre.snapshot_id} synthetic=${pre.synthetic} request_bytes=${pre.request_bytes} model=${pre.model_id} payload_sha256=${pre.payload_sha256}`);
    say(`[live-smoke] PRE-SEND endpoint=${pre.endpoint} store=${pre.store} tools_offered=${pre.tools_offered} max_completion_tokens=${pre.max_completion_tokens} reasoning_effort=${pre.reasoning_effort}`);
    return fetchImpl(url, init);
  };
  const adapter = createMuseAdapter({ env: { META_MODEL_API_KEY: env.META_MODEL_API_KEY, MUSE_MODEL_ID: modelId }, overrides: { retries: 0, ...adapterOverrides }, fetchImpl: guardedFetch });
  const r = await adapter.analyze(snapshot);
  const a = r.audit;
  // Only MODEL-AUTHORED sections are compared: adapter-generated strings (hashes, versions) legitimately appear in the audit record.
  const MODEL_SECTIONS = ['market_assessment', 'supporting_evidence', 'contradictions', 'missing_information', 'event_risks', 'thesis_challenges', 'review_flags', 'uncertainty'];
  const resultStrings = r.ok ? MODEL_SECTIONS.flatMap(k => [...JSON.stringify(r.result[k]).matchAll(/"([^"\\]{25,})"/g)].map(m => m[1])) : [];
  const auditText = JSON.stringify(a);
  const checks = [
    ['exactly one request sent', sent === 1, `sent=${sent}`],
    ['HTTP 200 received', a.response_bytes != null, a.response_bytes != null ? `response_bytes=${a.response_bytes}` : `failed before a 200 body: ${r.ok ? '' : r.error.code}`],
    ['returned model is the configured Standard model', a.model_id_returned != null && (a.model_id_returned === modelId || a.model_id_returned.startsWith(`${modelId}-`)) && a.tier === 'STANDARD', `returned=${a.model_id_returned} tier=${a.tier}`],
    ['schema compliant', r.ok && a.validation_result.response_valid === true, r.ok ? 'validated' : r.error.code],
    ['no tool calls', (r.ok || r.error.code !== 'TOOL_CALL_RETURNED') && a.tools_enabled.length === 0, 'tools_enabled=[]'],
    ['no order-like fields', r.ok || r.error.code !== 'FORBIDDEN_CONTENT', r.ok ? 'none' : r.error.code],
    ['no unexpected response fields', r.ok || r.error.code !== 'RESPONSE_SCHEMA_INVALID', r.ok ? 'closed schema passed' : r.error.code],
    ['adapter-owned metadata generated locally', r.ok && r.result.model_metadata.provider === 'Meta' && r.result.model_metadata.tier === 'STANDARD' && r.result.model_metadata.model_id_configured === modelId && r.result.model_metadata.tools_enabled.length === 0, 'model_metadata/validation come from the adapter; a model-supplied copy is rejected'],
    ['audit holds no raw prompt or completion', !auditText.includes(snapshot.market.regime.name) && !auditText.includes(snapshot.agents.sol.thesis) && !resultStrings.some(s => auditText.includes(s)), `audit_bytes=${auditText.length}`],
    ['no credential in any output', ![lines.join('\n'), auditText, JSON.stringify(r)].some(t => t.includes(env.META_MODEL_API_KEY)), 'scanned logs, audit record and result'],
  ];
  for (const [name, pass, detail] of checks) say(`[live-smoke] ${pass ? 'PASS' : 'FAIL'} ${name} (${detail})`);
  const status = checks.every(c => c[1]) ? 'PASS' : 'FAIL';
  say(`[live-smoke] RESULT ${status} outcome=${a.outcome} latency_ms=${a.latency_ms} attempts=${a.attempts} tokens=${JSON.stringify(a.token_usage)}`);
  return { status, lines, checks: checks.map(([name, pass, detail]) => ({ name, pass, detail })), pre, audit: a };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = await runLiveSmoke({ env: process.env, log: m => console.log(m) });
  if (res.status === 'SKIPPED') console.log(`[live-smoke] SKIPPED: ${res.reason}`);
  process.exit(res.status === 'FAIL' ? 1 : 0);
}
