// M3B: the adapter's INDEPENDENT validator for sanitized TCC snapshots (TCC_MUSE_SNAPSHOT, schema_version 2).
// The snapshot is untrusted input. Nothing here relies on the M3A generator having sanitized it: the adapter re-checks
// limits, keys, every string, the closed schema, cross-field consistency, the content hash and freshness itself.
// This module has no network capability and no import path to one.
import { ErrorCode, fail, ok } from './errors.js';
import { isPlainObject, isSensitiveKey, findSensitiveValue, findExecutableInstruction, CONTROL_CHARS, TCC_DATA_MARKERS } from './detectors.js';
import { inspectStructure, deepFreeze } from './structure.js';
import { isValidIsoUtc, isValidDate } from './validate-kit.js';
import { canonicalJson, sha256 } from './audit.js';
import { checkTccText, checkTccEventName, checkTccLabel } from './tcc-text-templates.js';

export const TCC_SCHEMA = 'TCC_MUSE_SNAPSHOT';
export const TCC_SCHEMA_VERSION = 2;
export const TCC_DATA_ORIGIN = 'TCC_LOCAL_SANITIZED';
export const TCC_VALIDATOR_VERSION = 'tcc-snapshot-validator-m3b-1';
// Approved limits (M3B decision 9). The synthetic M2 limits (REQUEST_LIMITS) are unchanged.
export const TCC_LIMITS = Object.freeze({ maxDepth: 6, maxNodes: 1000, maxStringLength: 240, maxBytes: 24000, maxEstimatedTokens: 6000 });
// Approved freshness policy (M3B decision 4). Fixed in code: not configurable, so it cannot be loosened.
export const TCC_FRESHNESS = Object.freeze({ maxAgeMs: 1800 * 1000, maxFutureMs: 60 * 1000 });
// The request.prompt_version inside an M3A snapshot is a LEGACY MODE MARKER (M3B decision 13). Only ADVERSARIAL is approved.
export const TCC_DECLARED_PROMPT_VERSIONS = Object.freeze({ ADVERSARIAL: 'muse-m2-adversarial-v1' });

// ---- profile detection: reads five own properties, nothing else ----
export function isTccProfile(input) {
  try {
    if (!isPlainObject(input)) return false;
    const own = k => (Object.hasOwn(input, k) ? input[k] : undefined);
    return own('schema') === TCC_SCHEMA && own('schema_version') === TCC_SCHEMA_VERSION && own('data_origin') === TCC_DATA_ORIGIN &&
      own('synthetic') === false && typeof own('snapshot_id') === 'string' && /^TCC-[a-p]{16}$/.test(own('snapshot_id'));
  } catch { return false; }
}

// ---- closed schema (spec DSL). Every object lists exactly its keys; every leaf has a kind. ----
const C = v => ({ k: 'const', v });
const N = (min, max, dp = 2) => ({ k: 'num', min, max, dp });
const I = (min, max) => ({ k: 'int', min, max });
const E = list => ({ k: 'enum', list });
const NUL = of => ({ k: 'nul', of });
const O = props => ({ k: 'obj', props });
const A = (of, max) => ({ k: 'arr', of, max });
const TXT = { k: 'text' }, EVN = { k: 'event' }, LBL = { k: 'label' }, ISO = { k: 'iso' }, DATE = { k: 'date' }, BOOL = { k: 'bool' };
const ID = re => ({ k: 'id', re });

const DIR = ['BULLISH', 'BEARISH', 'NEUTRAL'];
const STATUS = ['ACTIVE', 'PARTIAL', 'DATA UNAVAILABLE'];
const RISK = ['LOW', 'MODERATE', 'ELEVATED', 'CRITICAL', 'UNKNOWN'];
const AGENT = ['ASTRA', 'LYRA', 'ATLAS', 'NYX', 'LUNA'];
const INPUT_STATUS = ['FRESH', 'STALE', 'UNKNOWN', 'OUTSIDE_SESSION', 'NO_THRESHOLD', 'DATA_DATE', 'SNAPSHOT'];
const MISSING = ['price', 'chain', '20-day average', '50-day average', 'VWAP', '10Y yield', 'dollar', 'oil', 'news'];
const withSides = titles => titles.flatMap(t => [t, `CALL ${t}`, `PUT ${t}`]);
const GATE = {
  market: withSides(['Catalyst', 'Structure', 'Trend', 'Volatility']), structure: withSides(['Expiration', 'Max loss', 'Risk', 'Strike distance']),
  risk_budget: withSides(['Buying power', 'Concentration', 'Risk utilization']), consensus: withSides(['Council thesis', 'Skeptic']),
};
const ALL_GATE = Object.values(GATE).flat();
const INPUTS = {
  astra: ['spy_quote', 'intraday_bars_last_complete', 'daily_bars_loaded', 'rsp_quote', 'tradingview_ratings', 'twelvedata_supertrend'],
  lyra: ['options_chain'],
  atlas: ['macro_loaded', 'ten_year_series_date', 'wti_series_date', 'uup_quote', 'uso_quote', 'event_calendar'],
  nyx: ['spy_quote', 'vix', 'daily_bars_loaded', 'intraday_bars_last_complete', 'options_chain', 'tradingview_ratings', 'twelvedata_bands', 'event_calendar'],
  sol: ['synthesis'],
  luna: ['portfolio_snapshot', 'outcome_history'],
};
const AGE = I(-315360000, 315360000);

const evidence = O({ text: TXT, sign: NUL(N(-3, 3)), weight: NUL(N(0, 100, 3)), category: NUL(E(['DATA', 'ANALYSIS'])), level: NUL(N(0, 10000)) });
const directional = O({ status: NUL(E(STATUS)), direction: NUL(E(DIR)), score: NUL(N(0, 100, 1)), score_scale_max: NUL(I(1, 100)), score_type: C('MODEL_SCORE'),
  thesis: NUL(TXT), evidence: A(evidence, 12), missing: A(E(MISSING), 6) });
const solEv = O({ agent: NUL(E(AGENT)), lean: NUL(E(['UPSIDE', 'DOWNSIDE'])), text: TXT, weight: NUL(N(0, 100, 3)) });
const tallyDir = E([...DIR, 'NO DATA']);
const oi = O({ level: NUL(N(0, 10000)), oi: NUL(I(0, 1e9)) });
const input = O({ ts: NUL(ISO), date: NUL(DATE), age_s: NUL(AGE), status: NUL(E(INPUT_STATUS)) });
const checks = labels => O({ ok: A(E(labels), 12), warn: A(E(labels), 12), bad: A(E(labels), 12) });

export const TCC_SPEC = deepFreeze(O({
  schema: C(TCC_SCHEMA), schema_version: C(TCC_SCHEMA_VERSION), snapshot_id: ID(/^TCC-[a-p]{16}$/), data_origin: C(TCC_DATA_ORIGIN), synthetic: C(false),
  created_at: ISO, symbol: C('SPY'), decision_ref: ID(/^DRREF-[a-p]{16}$/),
  request: O({ mode: E(['ADVERSARIAL', 'GENERAL']), prompt_version: E(['muse-m2-adversarial-v1', 'muse-m2-general-v1']) }),
  market: O({
    price: N(0.01, 10000), day_change_pct: NUL(N(-30, 30)), quote_timestamp: NUL(ISO), quote_session: NUL(E(['REGULAR', 'EXTENDED'])), vix: NUL(N(0, 200)), vix_change_pct: NUL(N(-100, 500)),
    regime: O({ name: NUL(LBL), base: NUL(LBL), secondary: NUL(LBL), volatility: NUL(LBL), momentum: NUL(LBL), trend_strength: NUL(N(0, 100, 1)), event: NUL(O({ name: NUL(EVN), at: NUL(ISO) })) }),
    expected_move: O({ value: NUL(N(0, 1000)), expiration: NUL(DATE), atm_iv: NUL(N(0, 5, 4)) }),
    context: O({ vwap: NUL(N(0, 10000)), day_high: NUL(N(0, 10000)), day_low: NUL(N(0, 10000)), atr: NUL(N(0, 1000)), sma20: NUL(N(0, 10000)), sma50: NUL(N(0, 10000)),
      rsi_daily: NUL(N(0, 100)), roc5: NUL(N(-100, 100)), breadth_rsp_vs_spy: NUL(N(-100, 100)), trend_efficiency: NUL(N(0, 100)),
      support: A(N(0, 10000), 2), resistance: A(N(0, 10000), 2), range20: NUL(O({ lo: NUL(N(0, 10000)), hi: NUL(N(0, 10000)) })) }),
    macro: O({ ten_year: NUL(O({ value: NUL(N(0, 100)), prev: NUL(N(0, 100)), date: NUL(DATE) })), wti: NUL(O({ value: NUL(N(0, 1000)), date: NUL(DATE) })),
      news_tone: NUL(O({ avg: NUL(N(-10, 10)), n: NUL(I(0, 100000)) })), proxies_pct: O({ uup: NUL(N(-100, 100)), uso: NUL(N(-100, 100)), tlt: NUL(N(-100, 100)) }), event_risk_24h: NUL(BOOL) }),
  }),
  options: NUL(O({ expiration: NUL(DATE), hours_left: NUL(N(0, 10000)), expected_move: NUL(N(0, 1000)), atm_iv: NUL(N(0, 5, 4)), put_call_volume: NUL(N(0, 100)), put_call_oi: NUL(N(0, 100)),
    skew_vol_pts: NUL(N(-100, 100)), max_call_oi: NUL(oi), max_put_oi: NUL(oi),
    unusual: A(O({ level: NUL(N(0, 10000)), kind: NUL(E(['call', 'put'])), volume: NUL(I(0, 1e9)), oi: NUL(I(0, 1e9)) }), 4), loaded_at: NUL(ISO) })),
  events: A(O({ name: NUL(EVN), at: NUL(ISO), impact: NUL(E(['HIGH', 'MEDIUM', 'LOW'])) }), 6),
  agents: O({
    astra: directional, lyra: directional, atlas: directional,
    nyx: O({ status: NUL(E(STATUS)), target: NUL(E(DIR)), attack: NUL(N(0, 100, 1)), score_scale_max: NUL(I(1, 100)), score_type: C('MODEL_SCORE'), verdict: NUL(TXT),
      strongest_attack: NUL(TXT), counter: NUL(TXT), could_invalidate: O({ council_invalidation: NUL(TXT), strongest_points: A(TXT, 3) }), evidence: A(evidence, 8) }),
    sol: O({ direction: NUL(E(DIR)), score: NUL(N(0, 100, 1)), score_scale_max: NUL(I(1, 100)), score_type: C('MODEL_SCORE'),
      band: NUL(E(['Signals balanced', 'Mostly balanced', 'Leaning, not decided', 'Strong agreement', 'Mixed evidence', 'Weak / contested'])),
      agreement: O({ agree: A(E(AGENT), 3), disagree: A(E(AGENT), 3), no_data: A(E(AGENT), 3), nyx_attack: NUL(N(0, 100, 1)) }),
      tally: O({ astra: NUL(tallyDir), lyra: NUL(tallyDir), atlas: NUL(tallyDir), luna: NUL(E(RISK)) }),
      key_evidence_for: A(solEv, 5), key_evidence_against: A(solEv, 5), invalidation: NUL(TXT) }),
    luna: O({ risk_level: NUL(E(RISK)), book_risk_level: NUL(E(RISK)), thesis: NUL(TXT), veto: NUL(E(['YES', 'NO'])), veto_reasons: A(E(ALL_GATE), 10), open_book_risk_pct: NUL(N(0, 1000)) }),
  }),
  trade_gate: O({ decision: NUL(E(['PASS', 'REJECT'])), status: NUL(E(['CLEAR — ALL CHECKS PASS', 'REVIEW REQUIRED', 'NO TRADE — CONDITIONS CONFLICT'])), review_required: NUL(BOOL),
    checks: O(Object.fromEntries(Object.entries(GATE).map(([g, l]) => [g, checks(l)]))) }),
  proposal: NUL(O({ strategy: NUL(E(['IRON CONDOR', 'CALL CREDIT SPREAD', 'PUT CREDIT SPREAD'])), expiration: NUL(DATE), dte: NUL(I(0, 400)), width_points: NUL(N(0, 100)),
    credit_per_share: NUL(N(0, 100)), credit_basis: NUL(E(['paper fill (sell at bid, buy at ask)', 'bid/ask (sell at bid, buy at ask)', 'mid'])), risk_reward: NUL(N(0, 1000)),
    risk_pct: NUL(N(0, 1000)), book_risk_after_pct: NUL(N(0, 1000)), breakeven_distance_pct: A(N(-50, 50), 2),
    wings: A(O({ kind: NUL(E(['call', 'put'])), short_delta: NUL(N(0, 1, 4)), distance_points: NUL(N(-1000, 1000)), expected_move: NUL(N(0, 1000)),
      expected_move_basis: NUL(E(['SHORT_LEG_IV', 'WEEKLY_ATM_SCALED', 'UNAVAILABLE'])), expected_move_relation: NUL(E(['OUTSIDE EXPECTED MOVE', 'NEAR EXPECTED MOVE', 'INSIDE EXPECTED MOVE', 'UNKNOWN'])) }), 2) })),
  freshness: O({ decision_created_at: ISO, data_snapshot_timestamp: NUL(ISO), snapshot_age_at_decision_s: NUL(AGE), snapshot_age_status: NUL(E(['FRESH', 'STALE', 'UNKNOWN'])),
    quote: O({ timestamp: NUL(ISO), session: NUL(E(['REGULAR', 'EXTENDED'])), age_s: NUL(AGE), status: NUL(E(['VALID', 'STALE', 'UNKNOWN', 'OUTSIDE_SESSION', 'EXTENDED_HOURS'])) }),
    agents: O(Object.fromEntries(Object.entries(INPUTS).map(([a, names]) => [a, O({ overall: NUL(E(['FRESH', 'STALE', 'UNKNOWN', 'OUTSIDE_SESSION'])), inputs: O(Object.fromEntries(names.map(n => [n, input]))) })]))) }),
  sanitization: O({ policy: C('tcc-muse-sanitization-1'), text_withheld: I(0, 1000), values_nulled: I(0, 1000), items_capped: I(0, 1000) }),
}));

// Error strings carry paths and kinds only, never values.
function check(v, spec, path, errs) {
  const bad = why => errs.push(`${path}: ${why}`);
  switch (spec.k) {
    case 'const': if (v !== spec.v) bad('constant mismatch'); return;
    case 'nul': if (v !== null) check(v, spec.of, path, errs); return;
    case 'bool': if (typeof v !== 'boolean') bad('must be a boolean'); return;
    case 'num': {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < spec.min || v > spec.max) { bad('number out of range'); return; }
      const f = 10 ** spec.dp; if (Math.abs(v * f - Math.round(v * f)) > 1e-7) bad(`more than ${spec.dp} decimal places`);
      return;
    }
    case 'int': if (!Number.isInteger(v) || v < spec.min || v > spec.max) bad('integer out of range'); return;
    case 'enum': if (typeof v !== 'string' || !spec.list.includes(v)) bad('not in the allowed vocabulary'); return;
    case 'iso': if (!isValidIsoUtc(v)) bad('not an ISO-8601 UTC timestamp'); return;
    case 'date': if (!isValidDate(v)) bad('not a YYYY-MM-DD date'); return;
    case 'id': if (typeof v !== 'string' || !spec.re.test(v)) bad('malformed identifier'); return;
    case 'label': if (!checkTccLabel(v)) bad('not an allowed upper-case label'); return;
    case 'text': { const r = checkTccText(v); if (!r.ok) bad(`text not approved (${r.reason})`); return; }
    case 'event': { const r = checkTccEventName(v); if (!r.ok) bad(`event name not approved (${r.reason})`); return; }
    case 'arr':
      if (!Array.isArray(v)) { bad('must be an array'); return; }
      if (v.length > spec.max) { bad(`more than ${spec.max} items`); return; }
      v.forEach((x, i) => check(x, spec.of, `${path}[${i}]`, errs)); return;
    case 'obj': {
      if (!isPlainObject(v)) { bad('must be an object'); return; }
      for (const key of Object.keys(v)) if (!Object.hasOwn(spec.props, key)) errs.push(`${path}.${key}: unexpected field`);
      for (const key of Object.keys(spec.props)) {
        if (!Object.hasOwn(v, key)) errs.push(`${path}.${key}: required field is missing`);
        else check(v[key], spec.props[key], `${path}.${key}`, errs);
      }
      return;
    }
    default: bad('unknown spec');
  }
}
export function checkTccSchema(v) { const errs = []; check(v, TCC_SPEC, '$', errs); return errs; }

// snapshot_id is a content address: TCC- + the first 64 bits of SHA-256(canonical snapshot without snapshot_id), hex digits mapped to g-p.
export const idLetters = hex => hex.slice(0, 16).replace(/[0-9]/g, d => 'ghijklmnop'[d]);
export function expectedSnapshotId(snap) {
  const { snapshot_id: _omit, ...rest } = snap;
  return `TCC-${idLetters(sha256(canonicalJson(rest)))}`;
}

// Full validation. Returns ok({ snapshot, canonical, sha256, bytes, declaredPromptVersion }) with a deep-frozen private copy.
export function validateTccSnapshot(input, limits = TCC_LIMITS) {
  if (!isPlainObject(input)) return fail(ErrorCode.REQUEST_INVALID, 'Snapshot must be a JSON object.');
  const st = inspectStructure(input, limits, { tooLarge: ErrorCode.REQUEST_TOO_LARGE, invalid: ErrorCode.REQUEST_INVALID });
  if (!st.ok) return fail(st.code, `Snapshot rejected: ${st.message}`);
  let canonical;
  try { canonical = canonicalJson(input); } catch { return fail(ErrorCode.REQUEST_INVALID, 'Snapshot is not serializable.'); }
  const bytes = Buffer.byteLength(canonical);
  if (bytes > limits.maxBytes) return fail(ErrorCode.REQUEST_TOO_LARGE, `Snapshot is ${bytes} bytes; the limit is ${limits.maxBytes}. Nothing was truncated.`, { bytes });
  if (Math.ceil(bytes / 4) > limits.maxEstimatedTokens) return fail(ErrorCode.REQUEST_TOO_LARGE, `Snapshot is about ${Math.ceil(bytes / 4)} tokens; the limit is ${limits.maxEstimatedTokens}.`);
  if (!isTccProfile(input)) return fail(ErrorCode.REAL_DATA_REFUSED, 'Only the approved TCC_MUSE_SNAPSHOT v2 profile is accepted on this path.');

  const snap = JSON.parse(canonical);   // private copy: nothing below reads the caller's object again
  const badKeys = st.keys.filter(x => isSensitiveKey(x.k));
  if (badKeys.length) return fail(ErrorCode.UNEXPECTED_SENSITIVE_FIELD, `Unexpected sensitive field name(s) at: ${badKeys.slice(0, 5).map(x => x.p).join(', ')}`);
  for (const { p, v } of st.strings) {
    if (CONTROL_CHARS.test(v) || /[<>]/.test(v) || TCC_DATA_MARKERS.test(v)) return fail(ErrorCode.REQUEST_INVALID, `Disallowed characters or data markers at ${p}.`);
    const label = findSensitiveValue(v);
    if (label) return fail(ErrorCode.UNEXPECTED_SENSITIVE_FIELD, `Value at ${p} looks like a sensitive identifier or secret (${label}).`);
    const ins = findExecutableInstruction(v);
    if (ins) return fail(ErrorCode.EXECUTABLE_INSTRUCTION_IN_REQUEST, `Text at ${p} reads as an executable trade instruction (${ins}).`);
  }
  const errs = checkTccSchema(snap);
  if (errs.length) return fail(ErrorCode.REQUEST_INVALID, `Snapshot failed validation: ${errs.slice(0, 8).join('; ')}`, { errors: errs.slice(0, 20) });
  if (snap.created_at !== snap.freshness.decision_created_at) return fail(ErrorCode.REQUEST_INVALID, 'created_at does not match freshness.decision_created_at.');
  if (snap.request.mode !== 'ADVERSARIAL' || snap.request.prompt_version !== TCC_DECLARED_PROMPT_VERSIONS.ADVERSARIAL) {
    return fail(ErrorCode.REQUEST_INVALID, 'Only ADVERSARIAL review is approved for TCC snapshots in M3B.');
  }
  if (snap.snapshot_id !== expectedSnapshotId(snap)) return fail(ErrorCode.REQUEST_INVALID, 'snapshot_id does not match the snapshot content (integrity check failed).');
  return ok({ snapshot: deepFreeze(snap), canonical, sha256: sha256(canonical), bytes, declaredPromptVersion: snap.request.prompt_version });
}

// Freshness (mandatory for TCC). Boundaries are inclusive: exactly 1,800 s old or exactly 60 s ahead is accepted.
export function assessTccFreshness(snap, nowMs) {
  const created = Date.parse(snap.created_at);
  const ageMs = nowMs - created;
  if (!Number.isFinite(ageMs)) return fail(ErrorCode.STALE_SNAPSHOT, 'Snapshot age cannot be determined.');
  if (ageMs > TCC_FRESHNESS.maxAgeMs) return fail(ErrorCode.STALE_SNAPSHOT, `Snapshot is ${Math.round(ageMs / 1000)} s old; the limit is 1800 s. Not sent.`, { ageMs });
  if (-ageMs > TCC_FRESHNESS.maxFutureMs) return fail(ErrorCode.STALE_SNAPSHOT, 'Snapshot is timestamped more than 60 s in the future. Not sent.', { ageMs });
  if (snap.freshness.quote.status === 'STALE') return fail(ErrorCode.STALE_SNAPSHOT, 'The snapshot\'s SPY quote is STALE. Not sent.', { ageMs });
  return ok({ ageMs });
}
