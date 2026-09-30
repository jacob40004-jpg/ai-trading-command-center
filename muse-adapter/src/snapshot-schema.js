// Request (snapshot) validation for the future TCC -> Muse snapshot.
// M2 accepts ONLY clearly marked synthetic fixtures. Real TCC data is refused (REAL_DATA_REFUSED).
import { ErrorCode, fail, ok } from './errors.js';
import { isSensitiveKey, findSensitiveValue, findExecutableInstruction, findTradeSolicitation, CONTROL_CHARS, isPlainObject } from './detectors.js';
import { inspectStructure, deepFreeze } from './structure.js';
import { Checker } from './validate-kit.js';

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const SNAPSHOT_VALIDATOR_VERSION = 'snapshot-validator-m2-1';
export const REQUEST_LIMITS = Object.freeze({ maxDepth: 6, maxNodes: 400, maxStringLength: 600, maxBytes: 24000, maxEstimatedTokens: 6000 });
export const MODES = Object.freeze(['GENERAL', 'ADVERSARIAL']);

const DIRECTIONS = ['BULLISH', 'BEARISH', 'NEUTRAL'];
const FRESHNESS = ['FRESH', 'STALE', 'UNKNOWN'];

function validateAgentCommon(c, a, p) {
  c.str(a.freshness, `${p}.freshness`, { oneOf: FRESHNESS });
  c.str(a.score_type, `${p}.score_type`, { oneOf: ['MODEL_SCORE'] });
}
function evidenceList(c, v, p) { c.arr(v, p, 5, (x, q) => c.str(x, q, { max: 200 })); }

function validateShape(s, c) {
  c.obj(s, '$', ['schema_version', 'snapshot_id', 'data_origin', 'synthetic', 'created_at', 'symbol', 'market', 'options', 'events', 'agents', 'trade_gate', 'request']);
  if (s.schema_version !== SNAPSHOT_SCHEMA_VERSION) c.err('$.schema_version', `must be ${SNAPSHOT_SCHEMA_VERSION}`);
  c.str(s.snapshot_id, '$.snapshot_id', { pattern: /^SYN-[A-Za-z0-9-]{4,48}$/, max: 60 });
  if (s.data_origin !== 'SYNTHETIC_TEST_FIXTURE') c.err('$.data_origin', 'must be SYNTHETIC_TEST_FIXTURE');
  if (s.synthetic !== true) c.err('$.synthetic', 'must be true');
  c.iso(s.created_at, '$.created_at');
  if (s.symbol !== 'SPY') c.err('$.symbol', 'must be SPY');

  const m = s.market;
  if (c.obj(m, '$.market', ['price', 'day_change_pct', 'quote_timestamp', 'quote_session', 'vix', 'vix_change_pct', 'regime', 'expected_move', 'support', 'resistance'])) {
    c.num(m.price, '$.market.price', { min: 0, max: 10000, exclusiveMin: true });
    c.num(m.day_change_pct, '$.market.day_change_pct', { min: -30, max: 30 });
    c.iso(m.quote_timestamp, '$.market.quote_timestamp');
    c.str(m.quote_session, '$.market.quote_session', { oneOf: ['REGULAR', 'EXTENDED'] });
    c.num(m.vix, '$.market.vix', { min: 0, max: 200, exclusiveMin: true });
    c.num(m.vix_change_pct, '$.market.vix_change_pct', { min: -100, max: 500 });
    if (c.obj(m.regime, '$.market.regime', ['name', 'volatility', 'momentum'])) {
      for (const k of ['name', 'volatility', 'momentum']) c.str(m.regime[k], `$.market.regime.${k}`, { max: 80 });
    }
    if (c.obj(m.expected_move, '$.market.expected_move', ['value', 'expiration', 'basis'])) {
      c.num(m.expected_move.value, '$.market.expected_move.value', { min: 0, max: 1000, exclusiveMin: true });
      c.date(m.expected_move.expiration, '$.market.expected_move.expiration');
      c.str(m.expected_move.basis, '$.market.expected_move.basis', { max: 120 });
    }
    c.arr(m.support, '$.market.support', 4, (x, q) => c.num(x, q, { min: 0, max: 10000, exclusiveMin: true }));
    c.arr(m.resistance, '$.market.resistance', 4, (x, q) => c.num(x, q, { min: 0, max: 10000, exclusiveMin: true }));
  }

  const o = s.options;
  if (c.obj(o, '$.options', ['atm_iv', 'skew', 'pcr_volume', 'pcr_oi', 'term_structure'])) {
    c.num(o.atm_iv, '$.options.atm_iv', { min: 0, max: 5, nullable: true });
    c.num(o.skew, '$.options.skew', { min: -50, max: 50, nullable: true });
    c.num(o.pcr_volume, '$.options.pcr_volume', { min: 0, max: 20, nullable: true });
    c.num(o.pcr_oi, '$.options.pcr_oi', { min: 0, max: 20, nullable: true });
    if (o.term_structure !== null) c.err('$.options.term_structure', 'must be null (the OS does not compute term structure yet; Muse must not infer it)');
  }

  c.arr(s.events, '$.events', 10, (e, q) => {
    if (c.obj(e, q, ['name', 'at', 'impact'])) {
      c.str(e.name, `${q}.name`, { max: 120 });
      c.iso(e.at, `${q}.at`);
      c.str(e.impact, `${q}.impact`, { oneOf: ['LOW', 'MEDIUM', 'HIGH'] });
    }
  });

  const a = s.agents;
  if (c.obj(a, '$.agents', ['astra', 'lyra', 'atlas', 'nyx', 'sol', 'luna'])) {
    for (const k of ['astra', 'lyra', 'atlas']) {
      const x = a[k]; const p = `$.agents.${k}`;
      if (c.obj(x, p, ['direction', 'score', 'score_type', 'thesis', 'evidence', 'freshness'])) {
        c.str(x.direction, `${p}.direction`, { oneOf: DIRECTIONS });
        c.num(x.score, `${p}.score`, { min: 0, max: 100, nullable: true });
        c.str(x.thesis, `${p}.thesis`, { max: 500 });
        evidenceList(c, x.evidence, `${p}.evidence`);
        validateAgentCommon(c, x, p);
      }
    }
    const n = a.nyx;
    if (c.obj(n, '$.agents.nyx', ['attack', 'score_type', 'target', 'strongest_attack', 'evidence', 'freshness'])) {
      c.num(n.attack, '$.agents.nyx.attack', { min: 0, max: 100, nullable: true });
      c.str(n.target, '$.agents.nyx.target', { max: 80 });
      c.str(n.strongest_attack, '$.agents.nyx.strongest_attack', { max: 500 });
      evidenceList(c, n.evidence, '$.agents.nyx.evidence');
      validateAgentCommon(c, n, '$.agents.nyx');
    }
    const so = a.sol;
    if (c.obj(so, '$.agents.sol', ['direction', 'score', 'score_type', 'thesis', 'agreement', 'invalidation', 'freshness'])) {
      c.str(so.direction, '$.agents.sol.direction', { oneOf: DIRECTIONS });
      c.num(so.score, '$.agents.sol.score', { min: 0, max: 100, nullable: true });
      c.str(so.thesis, '$.agents.sol.thesis', { max: 500 });
      c.str(so.invalidation, '$.agents.sol.invalidation', { max: 300 });
      if (c.obj(so.agreement, '$.agents.sol.agreement', ['agree', 'disagree', 'no_data'])) {
        for (const k of ['agree', 'disagree', 'no_data']) c.arr(so.agreement[k], `$.agents.sol.agreement.${k}`, 6, (x, q) => c.str(x, q, { max: 20 }));
      }
      validateAgentCommon(c, so, '$.agents.sol');
    }
    const l = a.luna;
    if (c.obj(l, '$.agents.luna', ['risk_level', 'veto', 'veto_reasons', 'open_book_risk_pct', 'freshness'])) {
      c.str(l.risk_level, '$.agents.luna.risk_level', { oneOf: ['LOW', 'MODERATE', 'ELEVATED', 'CRITICAL', 'UNKNOWN'] });
      c.str(l.veto, '$.agents.luna.veto', { oneOf: ['YES', 'NO'], nullable: true });
      c.arr(l.veto_reasons, '$.agents.luna.veto_reasons', 5, (x, q) => c.str(x, q, { max: 200 }));
      c.num(l.open_book_risk_pct, '$.agents.luna.open_book_risk_pct', { min: 0, max: 1000, nullable: true });
      c.str(l.freshness, '$.agents.luna.freshness', { oneOf: FRESHNESS });
    }
  }

  const g = s.trade_gate;
  if (c.obj(g, '$.trade_gate', ['status', 'decision', 'reasons'])) {
    c.str(g.status, '$.trade_gate.status', { max: 80 });
    c.str(g.decision, '$.trade_gate.decision', { oneOf: ['PASS', 'REJECT'], nullable: true });
    c.arr(g.reasons, '$.trade_gate.reasons', 10, (x, q) => c.str(x, q, { max: 200 }));
  }

  const r = s.request;
  if (c.obj(r, '$.request', ['mode', 'prompt_version'], ['focus'])) {
    c.str(r.mode, '$.request.mode', { oneOf: MODES });
    c.str(r.prompt_version, '$.request.prompt_version', { pattern: /^[a-z0-9._-]{3,64}$/, max: 64 });
    if (r.focus !== undefined) c.str(r.focus, '$.request.focus', { max: 300 });
  }
}

export function validateSnapshot(input, limits = REQUEST_LIMITS) {
  if (!isPlainObject(input)) return fail(ErrorCode.REQUEST_INVALID, 'Snapshot must be a JSON object.');

  const st = inspectStructure(input, limits, { tooLarge: ErrorCode.REQUEST_TOO_LARGE, invalid: ErrorCode.REQUEST_INVALID });
  if (!st.ok) return fail(st.code, `Snapshot rejected: ${st.message}`);

  let json;
  try { json = JSON.stringify(input); } catch { return fail(ErrorCode.REQUEST_INVALID, 'Snapshot is not serializable.'); }
  const bytes = Buffer.byteLength(json);
  if (bytes > limits.maxBytes) return fail(ErrorCode.REQUEST_TOO_LARGE, `Snapshot is ${bytes} bytes; the limit is ${limits.maxBytes}. Nothing was truncated.`, { bytes });
  const estTokens = Math.ceil(bytes / 4);
  if (estTokens > limits.maxEstimatedTokens) return fail(ErrorCode.REQUEST_TOO_LARGE, `Snapshot is about ${estTokens} tokens; the limit is ${limits.maxEstimatedTokens}. Nothing was truncated.`, { estTokens });

  // First content gate: anything that is not a clearly marked synthetic fixture is refused as real data.
  if (input.synthetic !== true || input.data_origin !== 'SYNTHETIC_TEST_FIXTURE' ||
      typeof input.snapshot_id !== 'string' || !input.snapshot_id.startsWith('SYN-')) {
    return fail(ErrorCode.REAL_DATA_REFUSED, 'Only clearly marked synthetic fixtures are accepted in M2. Real TCC data is refused.');
  }

  const badKeys = st.keys.filter(x => isSensitiveKey(x.k));
  if (badKeys.length) {
    return fail(ErrorCode.UNEXPECTED_SENSITIVE_FIELD, `Unexpected sensitive field name(s) at: ${badKeys.slice(0, 5).map(x => x.p).join(', ')}`, { paths: badKeys.slice(0, 20).map(x => x.p) });
  }
  for (const { p, v } of st.strings) {
    if (CONTROL_CHARS.test(v)) return fail(ErrorCode.REQUEST_INVALID, `Control characters at ${p}.`);
    const label = findSensitiveValue(v);
    if (label) return fail(ErrorCode.UNEXPECTED_SENSITIVE_FIELD, `Value at ${p} looks like a sensitive identifier or secret (${label}).`, { path: p, label });
    const ins = findExecutableInstruction(v);
    if (ins) return fail(ErrorCode.EXECUTABLE_INSTRUCTION_IN_REQUEST, `Free text at ${p} reads as an executable trade instruction (${ins}).`, { path: p, label: ins });
  }

  const c = new Checker();
  validateShape(input, c);
  if (!c.ok) return fail(ErrorCode.REQUEST_INVALID, `Snapshot failed validation: ${c.errors.slice(0, 8).join('; ')}`, { errors: c.errors.slice(0, 20) });

  // The focus text may steer the review but must never ask Muse to generate, size, approve or reject a trade.
  if (typeof input.request.focus === 'string' && findTradeSolicitation(input.request.focus)) {
    return fail(ErrorCode.REQUEST_INVALID, 'request.focus must not ask Muse to generate, size, approve or reject a trade. Muse only challenges the supplied thesis.');
  }

  return ok(deepFreeze(JSON.parse(json)));
}

// Optional freshness assessment (metadata only in M2; enforced when the adapter is configured with a max age).
export function assessFreshness(snapshot, nowMs, maxAgeSeconds) {
  const t = Date.parse(snapshot.created_at);
  const ageSeconds = Math.round((nowMs - t) / 1000);
  return { ageSeconds, stale: maxAgeSeconds != null && ageSeconds > maxAgeSeconds };
}
