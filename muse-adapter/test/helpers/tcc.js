// M3B test helpers. Snapshots come from the approved M3A generator run on SYNTHETIC records (dates in 2099). No real data.
import { createMuseAdapter, expectedSnapshotId } from '../../src/index.js';
import { generateSnapshot } from '../../../tcc-snapshot/src/index.js';
import { makeRecord, mutated } from '../../../tcc-snapshot/test/helpers/record.js';
import { ENV_OK, jsonResponse } from './fixtures.js';

export const TCC_ENV = Object.freeze({ ...ENV_OK, MUSE_TCC_SNAPSHOTS_ENABLED: '1' });
export const PINNED_URL = 'https://api.meta.ai/v1/chat/completions';

export function genFrom(record) {
  const g = generateSnapshot(record);
  if (!g.ok) throw new Error(`M3A generation failed: ${g.errors.join('; ')}`);
  return { snap: JSON.parse(g.canonical), m3a: g };
}
export const tccSnapshot = (fn) => genFrom(fn ? mutated(fn) : makeRecord()).snap;
export const createdMs = snap => Date.parse(snap.created_at);
// Re-derive snapshot_id after a deliberate edit, so a test reaches the check it targets instead of the integrity check.
export const reseal = snap => { snap.snapshot_id = expectedSnapshotId(snap); return snap; };
export { makeRecord, mutated };

export function memSink({ failPreSend = false, failFinal = false, failRead = false, failFind = false } = {}) {
  const pre = [], fin = [], approvals = [];
  return {
    pre, fin, approvals,
    async appendApproval(a) { approvals.push({ ...a }); },
    async findApproval(id) { if (failRead || failFind) throw new Error('unreadable'); return approvals.filter(a => a.approval_id === id).map(a => ({ ...a })).pop() ?? null; },
    async appendPreSend(r) { if (failPreSend) throw new Error('disk full'); pre.push(r); },
    async appendFinal(r) { if (failFinal) throw new Error('disk full'); fin.push(r); },
    async isApprovalUsed(id) { if (failRead) throw new Error('unreadable'); return pre.some(r => r.approval_id === id); },
    async countPreSendOnDay(day) { if (failRead) throw new Error('unreadable'); return pre.filter(r => r.request_timestamp.startsWith(day)).length; },
  };
}

export function countingFetch(respond) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url: String(url), init }); return respond ? respond(calls.length, url, init) : jsonResponse(tccCompletion(validReview(JSON.parse(extractSnapshotJson(init.body))))); };
  fn.calls = calls;
  return fn;
}
// The snapshot inside a sent request body (between the markers). Used only by the default stub to answer consistently.
export function extractSnapshotJson(bodyText) {
  const user = JSON.parse(bodyText).messages[1].content.split('\n');
  return user[2];
}

export function tccAdapter({ fetchImpl = countingFetch(), now, sink = memSink(), env = TCC_ENV, overrides = {} } = {}) {
  const adapter = createMuseAdapter({ env, overrides: { minGapMs: 0, ...overrides }, fetchImpl, now, sleep: async () => {}, auditSink: sink });
  return { adapter, fetchImpl, sink };
}

// Models the operator's "approve" step: the approval is recorded in the sink, which is what the adapter checks against.
export async function issue(sink, approval) { await sink.appendApproval(approval); return approval; }

export function approvalFor(prep, issuedMs, { ttlMs = 600000, id = 'APR-00112233aabbccdd', snapshotSha, payloadSha } = {}) {
  return { approval_id: id, snapshot_sha256: snapshotSha ?? prep.snapshot_sha256, payload_sha256: payloadSha ?? prep.payload_sha256,
    issued_at: new Date(issuedMs).toISOString(), expires_at: new Date(issuedMs + ttlMs).toISOString() };
}

export function validReview(snap) {
  return {
    snapshot_id: snap.snapshot_id, mode: 'ADVERSARIAL',
    market_assessment: { summary: 'The council leans on trend evidence while macro inputs are neutral.', scenarios: [{ name: 'RANGE', description: 'Price holds between support and resistance.' }], limits: 'Only the supplied snapshot was reviewed.' },
    supporting_evidence: [{ claim: 'Volatility is moderate.', reference: 'market.vix', as_of: null }],
    contradictions: [{ description: 'Trend evidence is bullish while breadth is weak.', between: ['agents.astra.direction', 'market.context.breadth_rsp_vs_spy'] }],
    missing_information: [{ item: 'Intraday volume profile', why_it_matters: 'It would show whether the move had participation.' }],
    event_risks: [{ event: 'Scheduled data release', time: null, note: 'A release falls inside the review window.', source: 'events[0].name' }],
    thesis_challenges: [{ claim: 'Downside: resistance sits close to the current price and could cap the move.', evidence_ref: 'agents.nyx.strongest_attack', severity: 'MEDIUM', does_not_prove: 'That resistance will hold.' }],
    review_flags: [], uncertainty: { overall: 'MEDIUM', sections: { market_assessment: 'MEDIUM', contradictions: 'LOW', event_risks: 'MEDIUM', thesis_challenges: 'MEDIUM' }, reason: 'A single snapshot.' },
  };
}
export function tccCompletion(content, extra = {}) {
  return { id: 'cmpl-tcc', object: 'chat.completion', model: 'muse-spark-1.3',
    choices: [{ index: 0, message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content), tool_calls: null }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5400, completion_tokens: 900, completion_tokens_details: { reasoning_tokens: 400 } }, ...extra };
}
