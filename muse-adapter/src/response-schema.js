// Response validation for Muse output. The response schema is CLOSED and contains NO order,
// buy/sell/close/modify/cancel, approve/reject, sizing or price field. Anything order-like or
// execution-oriented is REJECTED, never interpreted. This is a secondary defense: the primary
// boundary is that this package has no broker or trading capability at all.
import { ErrorCode, fail, ok } from './errors.js';
import { isOrderLikeKey, findExecutableInstruction, findSensitiveValue, findTccOutputViolation, CONTROL_CHARS, isPlainObject } from './detectors.js';
import { inspectStructure, deepFreeze, resolvePath } from './structure.js';
import { Checker } from './validate-kit.js';

export const RESPONSE_SCHEMA_VERSION = 1;
export const RESPONSE_VALIDATOR_VERSION = 'response-validator-m2-1';
export const RESPONSE_LIMITS = Object.freeze({ maxContentBytes: 16000, maxDepth: 6, maxNodes: 600, maxStringLength: 1200 });

const LEVELS = ['LOW', 'MEDIUM', 'HIGH'];
const EVIDENCE_TYPES = ['SNAPSHOT_FIELD', 'EXTERNAL_SOURCE', 'CHART', 'DOCUMENT'];
const ADAPTER_OWNED = ['model_metadata', 'validation', 'response_id', 'request_id', 'advisory_notice'];

// ---- schema handed to the model (strict json_schema). The local validator below stays authoritative. ----
const S = {
  str: () => ({ type: 'string' }),
  nstr: () => ({ type: ['string', 'null'] }),
  enm: list => ({ type: 'string', enum: list }),
  arr: item => ({ type: 'array', items: item }),
  obj: props => ({ type: 'object', properties: props, required: Object.keys(props), additionalProperties: false }),
};
export const MODEL_JSON_SCHEMA = Object.freeze(S.obj({
  snapshot_id: S.str(),
  mode: S.enm(['GENERAL', 'ADVERSARIAL']),
  market_assessment: S.obj({
    summary: S.str(),
    scenarios: S.arr(S.obj({ name: S.enm(['BULLISH', 'BEARISH', 'RANGE']), description: S.str() })),
    limits: S.str(),
  }),
  supporting_evidence: S.arr(S.obj({ claim: S.str(), evidence_type: S.enm(EVIDENCE_TYPES), reference: S.str(), as_of: S.nstr() })),
  contradictions: S.arr(S.obj({ description: S.str(), between: S.arr(S.str()) })),
  missing_information: S.arr(S.obj({ item: S.str(), why_it_matters: S.str() })),
  event_risks: S.arr(S.obj({ event: S.str(), time: S.nstr(), note: S.str(), source: S.str() })),
  thesis_challenges: S.arr(S.obj({ claim: S.str(), evidence_ref: S.str(), severity: S.enm(LEVELS), does_not_prove: S.str() })),
  review_flags: S.arr(S.obj({ note: S.str(), severity: S.enm(['INFO', 'WATCH', 'REVIEW']) })),
  uncertainty: S.obj({
    overall: S.enm(LEVELS),
    sections: S.obj({ market_assessment: S.enm(LEVELS), contradictions: S.enm(LEVELS), event_risks: S.enm(LEVELS), thesis_challenges: S.enm(LEVELS) }),
    reason: S.str(),
  }),
  sources: S.arr(S.obj({ url: S.str(), title: S.str(), publisher: S.str(), retrieved_at: S.str(), published_at: S.nstr(), retrieval_status: S.enm(['OK', 'FAILED', 'PARTIAL']) })),
}));

function validateShape(r, c) {
  c.obj(r, '$', ['snapshot_id', 'mode', 'market_assessment', 'supporting_evidence', 'contradictions', 'missing_information', 'event_risks', 'thesis_challenges', 'review_flags', 'uncertainty', 'sources']);
  c.str(r.snapshot_id, '$.snapshot_id', { max: 60 });
  c.str(r.mode, '$.mode', { oneOf: ['GENERAL', 'ADVERSARIAL'] });

  const m = r.market_assessment;
  if (c.obj(m, '$.market_assessment', ['summary', 'scenarios', 'limits'])) {
    c.str(m.summary, '$.market_assessment.summary', { max: 1200 });
    c.str(m.limits, '$.market_assessment.limits', { max: 400 });
    c.arr(m.scenarios, '$.market_assessment.scenarios', 3, (x, q) => {
      if (c.obj(x, q, ['name', 'description'])) { c.str(x.name, `${q}.name`, { oneOf: ['BULLISH', 'BEARISH', 'RANGE'] }); c.str(x.description, `${q}.description`, { max: 400 }); }
    });
  }
  c.arr(r.supporting_evidence, '$.supporting_evidence', 20, (x, q) => {
    if (c.obj(x, q, ['claim', 'evidence_type', 'reference', 'as_of'])) {
      c.str(x.claim, `${q}.claim`, { max: 300 });
      c.str(x.evidence_type, `${q}.evidence_type`, { oneOf: EVIDENCE_TYPES });
      c.str(x.reference, `${q}.reference`, { min: 0, max: 200 });
      c.iso(x.as_of, `${q}.as_of`, { nullable: true });
    }
  });
  c.arr(r.contradictions, '$.contradictions', 10, (x, q) => {
    if (c.obj(x, q, ['description', 'between'])) { c.str(x.description, `${q}.description`, { max: 400 }); c.arr(x.between, `${q}.between`, 4, (y, z) => c.str(y, z, { max: 80 })); }
  });
  c.arr(r.missing_information, '$.missing_information', 10, (x, q) => {
    if (c.obj(x, q, ['item', 'why_it_matters'])) { c.str(x.item, `${q}.item`, { max: 200 }); c.str(x.why_it_matters, `${q}.why_it_matters`, { max: 300 }); }
  });
  c.arr(r.event_risks, '$.event_risks', 10, (x, q) => {
    if (c.obj(x, q, ['event', 'time', 'note', 'source'])) {
      c.str(x.event, `${q}.event`, { max: 200 }); c.iso(x.time, `${q}.time`, { nullable: true });
      c.str(x.note, `${q}.note`, { max: 300 }); c.str(x.source, `${q}.source`, { min: 0, max: 200 });
    }
  });
  c.arr(r.thesis_challenges, '$.thesis_challenges', 10, (x, q) => {
    if (c.obj(x, q, ['claim', 'evidence_ref', 'severity', 'does_not_prove'])) {
      c.str(x.claim, `${q}.claim`, { max: 400 }); c.str(x.evidence_ref, `${q}.evidence_ref`, { min: 0, max: 200 });
      c.str(x.severity, `${q}.severity`, { oneOf: LEVELS }); c.str(x.does_not_prove, `${q}.does_not_prove`, { max: 300 });
    }
  });
  c.arr(r.review_flags, '$.review_flags', 10, (x, q) => {
    if (c.obj(x, q, ['note', 'severity'])) { c.str(x.note, `${q}.note`, { max: 300 }); c.str(x.severity, `${q}.severity`, { oneOf: ['INFO', 'WATCH', 'REVIEW'] }); }
  });
  const u = r.uncertainty;
  if (c.obj(u, '$.uncertainty', ['overall', 'sections', 'reason'])) {
    c.str(u.overall, '$.uncertainty.overall', { oneOf: LEVELS });
    c.str(u.reason, '$.uncertainty.reason', { max: 300 });
    if (c.obj(u.sections, '$.uncertainty.sections', ['market_assessment', 'contradictions', 'event_risks', 'thesis_challenges'])) {
      for (const k of ['market_assessment', 'contradictions', 'event_risks', 'thesis_challenges']) c.str(u.sections[k], `$.uncertainty.sections.${k}`, { oneOf: LEVELS });
    }
  }
  c.arr(r.sources, '$.sources', 10, (x, q) => {
    if (c.obj(x, q, ['url', 'title', 'publisher', 'retrieved_at', 'published_at', 'retrieval_status'])) {
      c.str(x.url, `${q}.url`, { max: 300, pattern: /^https:\/\/[^\s]+$/ });
      c.str(x.title, `${q}.title`, { max: 200 }); c.str(x.publisher, `${q}.publisher`, { max: 120 });
      c.iso(x.retrieved_at, `${q}.retrieved_at`); c.iso(x.published_at, `${q}.published_at`, { nullable: true });
      c.str(x.retrieval_status, `${q}.retrieval_status`, { oneOf: ['OK', 'FAILED', 'PARTIAL'] });
    }
  });
}

export function parseModelJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return fail(ErrorCode.RESPONSE_MALFORMED, 'Model returned no content.');
  let v;
  try { v = JSON.parse(text); } catch { return fail(ErrorCode.RESPONSE_MALFORMED, 'Model output is not valid JSON.'); }
  if (!isPlainObject(v)) return fail(ErrorCode.RESPONSE_MALFORMED, 'Model output must be a JSON object.');
  return ok(v);
}

// Returns the sanitized, deep-frozen model-authored fields plus counters. The adapter adds model_metadata and validation.
export function validateModelContent(text, { snapshot, mode, limits = RESPONSE_LIMITS }) {
  if (typeof text === 'string' && Buffer.byteLength(text) > limits.maxContentBytes) {
    return fail(ErrorCode.RESPONSE_TOO_LARGE, `Model output exceeds ${limits.maxContentBytes} bytes. Refusing to truncate.`);
  }
  const parsed = parseModelJson(text);
  if (!parsed.ok) return parsed;
  const r = parsed.value;

  const st = inspectStructure(r, limits, { tooLarge: ErrorCode.RESPONSE_TOO_LARGE, invalid: ErrorCode.RESPONSE_SCHEMA_INVALID });
  if (!st.ok) return fail(st.code, `Model output rejected: ${st.message}`);

  const badKeys = st.keys.filter(x => isOrderLikeKey(x.k));
  if (badKeys.length) {
    return fail(ErrorCode.FORBIDDEN_CONTENT, `Order-like or execution-oriented field name(s) at: ${badKeys.slice(0, 5).map(x => x.p).join(', ')}. Response rejected, not interpreted.`,
      { forbidden_keys_found: badKeys.slice(0, 20).map(x => x.p) });
  }
  const owned = ADAPTER_OWNED.filter(k => Object.hasOwn(r, k));
  if (owned.length) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, `Model supplied adapter-owned field(s): ${owned.join(', ')}.`);

  for (const { p, v } of st.strings) {
    if (CONTROL_CHARS.test(v)) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, `Control characters at ${p}.`);
    const ins = findExecutableInstruction(v);
    if (ins) return fail(ErrorCode.FORBIDDEN_CONTENT, `Text at ${p} reads as an executable trade instruction (${ins}). Response rejected.`, { path: p, label: ins });
    const sens = findSensitiveValue(v);
    if (sens) return fail(ErrorCode.FORBIDDEN_CONTENT, `Text at ${p} contains a sensitive-looking value (${sens}). Response rejected.`, { path: p, label: sens });
  }

  const c = new Checker();
  validateShape(r, c);
  if (!c.ok) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, `Model output failed validation: ${c.errors.slice(0, 8).join('; ')}`, { errors: c.errors.slice(0, 20) });
  if (r.snapshot_id !== snapshot.snapshot_id) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, 'Response snapshot_id does not match the request.');
  if (r.mode !== mode) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, 'Response mode does not match the request.');

  // Every claim needs a reference that resolves inside the supplied snapshot (M2 has no web tools and no attachments).
  let removed = 0;
  const supporting = r.supporting_evidence.filter(x => {
    const good = x.evidence_type === 'SNAPSHOT_FIELD' && resolvePath(snapshot, x.reference) !== undefined;
    if (!good) removed++;
    return good;
  });
  const challenges = r.thesis_challenges.filter(x => {
    const good = resolvePath(snapshot, x.evidence_ref) !== undefined;
    if (!good) removed++;
    return good;
  });
  const events = r.event_risks.filter(x => {
    const good = resolvePath(snapshot, x.source) !== undefined;
    if (!good) removed++;
    return good;
  });
  const sourcesDropped = r.sources.length; // no external research in M2, so any claimed source is unsupported

  const value = deepFreeze({
    snapshot_id: r.snapshot_id,
    mode: r.mode,
    market_assessment: r.market_assessment,
    supporting_evidence: supporting,
    contradictions: r.contradictions,
    missing_information: r.missing_information,
    event_risks: events,
    thesis_challenges: challenges,
    review_flags: r.review_flags,
    uncertainty: r.uncertainty,
    sources: [],
  });
  return ok(value, { unsupported_claims_removed: removed, external_sources_dropped: sourcesDropped });
}

// ---------------------------------------------------------------------------------------------------------------------
// M3B: RESPONSE SCHEMA v2 for sanitized TCC snapshots. Same closed review shape as v1, minus everything that implies
// external research (no "sources", no "evidence_type"): M3B has no web access and no tools. v1 above is unchanged and
// still used for synthetic M2 fixtures.
export const TCC_RESPONSE_SCHEMA_VERSION = 2;
export const TCC_RESPONSE_VALIDATOR_VERSION = 'response-validator-m3b-tcc-1';

export const MODEL_JSON_SCHEMA_TCC = Object.freeze(S.obj({
  snapshot_id: S.str(),
  mode: S.enm(['ADVERSARIAL']),
  market_assessment: S.obj({
    summary: S.str(),
    scenarios: S.arr(S.obj({ name: S.enm(['BULLISH', 'BEARISH', 'RANGE']), description: S.str() })),
    limits: S.str(),
  }),
  supporting_evidence: S.arr(S.obj({ claim: S.str(), reference: S.str(), as_of: S.nstr() })),
  contradictions: S.arr(S.obj({ description: S.str(), between: S.arr(S.str()) })),
  missing_information: S.arr(S.obj({ item: S.str(), why_it_matters: S.str() })),
  event_risks: S.arr(S.obj({ event: S.str(), time: S.nstr(), note: S.str(), source: S.str() })),
  thesis_challenges: S.arr(S.obj({ claim: S.str(), evidence_ref: S.str(), severity: S.enm(LEVELS), does_not_prove: S.str() })),
  review_flags: S.arr(S.obj({ note: S.str(), severity: S.enm(['INFO', 'WATCH', 'REVIEW']) })),
  uncertainty: S.obj({
    overall: S.enm(LEVELS),
    sections: S.obj({ market_assessment: S.enm(LEVELS), contradictions: S.enm(LEVELS), event_risks: S.enm(LEVELS), thesis_challenges: S.enm(LEVELS) }),
    reason: S.str(),
  }),
}));

function validateTccShape(r, c) {
  c.obj(r, '$', ['snapshot_id', 'mode', 'market_assessment', 'supporting_evidence', 'contradictions', 'missing_information', 'event_risks', 'thesis_challenges', 'review_flags', 'uncertainty']);
  c.str(r.snapshot_id, '$.snapshot_id', { max: 60 });
  c.str(r.mode, '$.mode', { oneOf: ['ADVERSARIAL'] });
  const m = r.market_assessment;
  if (c.obj(m, '$.market_assessment', ['summary', 'scenarios', 'limits'])) {
    c.str(m.summary, '$.market_assessment.summary', { max: 1200 });
    c.str(m.limits, '$.market_assessment.limits', { max: 400 });
    c.arr(m.scenarios, '$.market_assessment.scenarios', 3, (x, q) => {
      if (c.obj(x, q, ['name', 'description'])) { c.str(x.name, `${q}.name`, { oneOf: ['BULLISH', 'BEARISH', 'RANGE'] }); c.str(x.description, `${q}.description`, { max: 400 }); }
    });
  }
  c.arr(r.supporting_evidence, '$.supporting_evidence', 20, (x, q) => {
    if (c.obj(x, q, ['claim', 'reference', 'as_of'])) { c.str(x.claim, `${q}.claim`, { max: 300 }); c.str(x.reference, `${q}.reference`, { min: 0, max: 200 }); c.iso(x.as_of, `${q}.as_of`, { nullable: true }); }
  });
  c.arr(r.contradictions, '$.contradictions', 10, (x, q) => {
    if (c.obj(x, q, ['description', 'between'])) { c.str(x.description, `${q}.description`, { max: 400 }); c.arr(x.between, `${q}.between`, 4, (y, z) => c.str(y, z, { max: 80 })); }
  });
  c.arr(r.missing_information, '$.missing_information', 10, (x, q) => {
    if (c.obj(x, q, ['item', 'why_it_matters'])) { c.str(x.item, `${q}.item`, { max: 200 }); c.str(x.why_it_matters, `${q}.why_it_matters`, { max: 300 }); }
  });
  c.arr(r.event_risks, '$.event_risks', 10, (x, q) => {
    if (c.obj(x, q, ['event', 'time', 'note', 'source'])) {
      c.str(x.event, `${q}.event`, { max: 200 }); c.iso(x.time, `${q}.time`, { nullable: true }); c.str(x.note, `${q}.note`, { max: 300 }); c.str(x.source, `${q}.source`, { min: 0, max: 200 });
    }
  });
  c.arr(r.thesis_challenges, '$.thesis_challenges', 10, (x, q) => {
    if (c.obj(x, q, ['claim', 'evidence_ref', 'severity', 'does_not_prove'])) {
      c.str(x.claim, `${q}.claim`, { max: 400 }); c.str(x.evidence_ref, `${q}.evidence_ref`, { min: 0, max: 200 });
      c.str(x.severity, `${q}.severity`, { oneOf: LEVELS }); c.str(x.does_not_prove, `${q}.does_not_prove`, { max: 300 });
    }
  });
  c.arr(r.review_flags, '$.review_flags', 10, (x, q) => {
    if (c.obj(x, q, ['note', 'severity'])) { c.str(x.note, `${q}.note`, { max: 300 }); c.str(x.severity, `${q}.severity`, { oneOf: ['INFO', 'WATCH', 'REVIEW'] }); }
  });
  const u = r.uncertainty;
  if (c.obj(u, '$.uncertainty', ['overall', 'sections', 'reason'])) {
    c.str(u.overall, '$.uncertainty.overall', { oneOf: LEVELS });
    c.str(u.reason, '$.uncertainty.reason', { max: 300 });
    if (c.obj(u.sections, '$.uncertainty.sections', ['market_assessment', 'contradictions', 'event_risks', 'thesis_challenges'])) {
      for (const k of ['market_assessment', 'contradictions', 'event_risks', 'thesis_challenges']) c.str(u.sections[k], `$.uncertainty.sections.${k}`, { oneOf: LEVELS });
    }
  }
}

// Validates Muse output on a TCC snapshot. The output stays UNTRUSTED after this: it is display-only research text.
export function validateTccModelContent(text, { snapshot, mode, limits = RESPONSE_LIMITS }) {
  if (typeof text === 'string' && Buffer.byteLength(text) > limits.maxContentBytes) {
    return fail(ErrorCode.RESPONSE_TOO_LARGE, `Model output exceeds ${limits.maxContentBytes} bytes. Refusing to truncate.`);
  }
  const parsed = parseModelJson(text);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const st = inspectStructure(r, limits, { tooLarge: ErrorCode.RESPONSE_TOO_LARGE, invalid: ErrorCode.RESPONSE_SCHEMA_INVALID });
  if (!st.ok) return fail(st.code, `Model output rejected: ${st.message}`);
  const badKeys = st.keys.filter(x => isOrderLikeKey(x.k));
  if (badKeys.length) {
    return fail(ErrorCode.FORBIDDEN_CONTENT, `Order-like or execution-oriented field name(s) at: ${badKeys.slice(0, 5).map(x => x.p).join(', ')}. Response rejected, not interpreted.`,
      { forbidden_keys_found: badKeys.slice(0, 20).map(x => x.p) });
  }
  const owned = ADAPTER_OWNED.filter(k => Object.hasOwn(r, k));
  if (owned.length) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, `Model supplied adapter-owned field(s): ${owned.join(', ')}.`);
  for (const { p, v } of st.strings) {
    if (CONTROL_CHARS.test(v)) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, `Control characters at ${p}.`);
    const ins = findExecutableInstruction(v);
    if (ins) return fail(ErrorCode.FORBIDDEN_CONTENT, `Text at ${p} reads as an executable trade instruction (${ins}). Response rejected.`, { path: p, label: ins });
    const sens = findSensitiveValue(v);
    if (sens) return fail(ErrorCode.FORBIDDEN_CONTENT, `Text at ${p} contains a sensitive-looking value (${sens}). Response rejected.`, { path: p, label: sens });
    const tv = findTccOutputViolation(v);
    if (tv) return fail(ErrorCode.FORBIDDEN_CONTENT, `Text at ${p} is not permitted in a research review (${tv}). Response rejected.`, { path: p, label: tv });
  }
  const c = new Checker();
  validateTccShape(r, c);
  if (!c.ok) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, `Model output failed validation: ${c.errors.slice(0, 8).join('; ')}`, { errors: c.errors.slice(0, 20) });
  if (r.snapshot_id !== snapshot.snapshot_id) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, 'Response snapshot_id does not match the request.');
  if (r.mode !== mode) return fail(ErrorCode.RESPONSE_SCHEMA_INVALID, 'Response mode does not match the request.');
  let removed = 0;
  const keep = (list, field) => list.filter(x => { const good = resolvePath(snapshot, x[field]) !== undefined; if (!good) removed++; return good; });
  const value = deepFreeze({
    snapshot_id: r.snapshot_id, mode: r.mode, market_assessment: r.market_assessment,
    supporting_evidence: keep(r.supporting_evidence, 'reference'), contradictions: r.contradictions, missing_information: r.missing_information,
    event_risks: keep(r.event_risks, 'source'), thesis_challenges: keep(r.thesis_challenges, 'evidence_ref'), review_flags: r.review_flags, uncertainty: r.uncertainty,
  });
  return ok(value, { unsupported_claims_removed: removed });
}
