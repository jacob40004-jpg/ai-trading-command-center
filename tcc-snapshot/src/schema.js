// The CLOSED outbound schema. This is the explicit allowlist: an object is valid only if it has exactly these keys,
// with values of exactly these kinds. The builder (build.js) constructs the object; this independently re-validates it.
import { deepFreeze, ENUMS, LABEL_RE, LIMITS, FRESHNESS_INPUTS, GATE_GROUPS, SCHEMA, SCHEMA_VERSION, DATA_ORIGIN, POLICY_VERSION } from './constants.js';
import { num, int, iso, date, label } from './coerce.js';
import { sanitizeText, sanitizeEventName } from './text.js';

const N = (min, max, dp = 2) => ({ k: 'num', min, max, dp });
const I = (min, max) => ({ k: 'int', min, max });
const E = list => ({ k: 'enum', list });
const C = v => ({ k: 'const', v });
const NUL = of => ({ k: 'nul', of });
const O = props => ({ k: 'obj', props });
const A = (of, max) => ({ k: 'arr', of, max });
const TXT = { k: 'text' }, EVN = { k: 'event' }, ISO = { k: 'iso' }, DATE = { k: 'date' }, BOOL = { k: 'bool' }, LBL = { k: 'label' };
const ID = re => ({ k: 'id', re });

export const MISSING_VOCAB = deepFreeze(['price', 'chain', '20-day average', '50-day average', 'VWAP', '10Y yield', 'dollar', 'oil', 'news']);
export const GATE_LABELS = deepFreeze(Object.fromEntries(Object.values(GATE_GROUPS).map(g => [g.out, g.titles.flatMap(t => [t, `CALL ${t}`, `PUT ${t}`])])));
const ALL_GATE_LABELS = [...new Set(Object.values(GATE_LABELS).flat())];

const evidence = O({ text: TXT, sign: NUL(N(-3, 3)), weight: NUL(N(0, 100, 3)), category: NUL(E(ENUMS.evidenceCategory)), level: NUL(N(0, 10000)) });
const directional = O({ status: NUL(E(ENUMS.agentStatus)), direction: NUL(E(ENUMS.direction)), score: NUL(N(0, 100, 1)), score_scale_max: NUL(I(1, 100)), score_type: C('MODEL_SCORE'),
  thesis: NUL(TXT), evidence: A(evidence, 12), missing: A(E(MISSING_VOCAB), 6) });
const nyx = O({ status: NUL(E(ENUMS.agentStatus)), target: NUL(E(ENUMS.direction)), attack: NUL(N(0, 100, 1)), score_scale_max: NUL(I(1, 100)), score_type: C('MODEL_SCORE'),
  verdict: NUL(TXT), strongest_attack: NUL(TXT), counter: NUL(TXT), could_invalidate: O({ council_invalidation: NUL(TXT), strongest_points: A(TXT, 3) }), evidence: A(evidence, 8) });
const tallyDir = E([...ENUMS.direction, 'NO DATA']);
const solEvidence = O({ agent: NUL(E(ENUMS.agentLabel)), lean: NUL(E(ENUMS.lean)), text: TXT, weight: NUL(N(0, 100, 3)) });
const sol = O({ direction: NUL(E(ENUMS.direction)), score: NUL(N(0, 100, 1)), score_scale_max: NUL(I(1, 100)), score_type: C('MODEL_SCORE'), band: NUL(E(ENUMS.band)),
  agreement: O({ agree: A(E(ENUMS.agentLabel), 3), disagree: A(E(ENUMS.agentLabel), 3), no_data: A(E(ENUMS.agentLabel), 3), nyx_attack: NUL(N(0, 100, 1)) }),
  tally: O({ astra: NUL(tallyDir), lyra: NUL(tallyDir), atlas: NUL(tallyDir), luna: NUL(E(ENUMS.riskLevel)) }),
  key_evidence_for: A(solEvidence, 5), key_evidence_against: A(solEvidence, 5), invalidation: NUL(TXT) });
const luna = O({ risk_level: NUL(E(ENUMS.riskLevel)), book_risk_level: NUL(E(ENUMS.riskLevel)), thesis: NUL(TXT), veto: NUL(E(ENUMS.veto)),
  veto_reasons: A(E(ALL_GATE_LABELS), 10), open_book_risk_pct: NUL(N(0, 1000)) });

const chk = labels => O({ ok: A(E(labels), 12), warn: A(E(labels), 12), bad: A(E(labels), 12) });
const tradeGate = O({ decision: NUL(E(ENUMS.gateDecision)), status: NUL(E(ENUMS.gateStatus)), review_required: NUL(BOOL),
  checks: O(Object.fromEntries(Object.entries(GATE_LABELS).map(([g, labels]) => [g, chk(labels)]))) });

const wing = O({ kind: NUL(E(ENUMS.legKind)), short_delta: NUL(N(0, 1, 4)), distance_points: NUL(N(-1000, 1000)), expected_move: NUL(N(0, 1000)),
  expected_move_basis: NUL(E(ENUMS.expectedMoveBasis)), expected_move_relation: NUL(E(ENUMS.expectedMoveRelation)) });
const proposal = O({ strategy: NUL(E(ENUMS.strategy)), expiration: NUL(DATE), dte: NUL(I(0, 400)), width_points: NUL(N(0, 100)), credit_per_share: NUL(N(0, 100)),
  credit_basis: NUL(E(ENUMS.creditBasis)), risk_reward: NUL(N(0, 1000)), risk_pct: NUL(N(0, 1000)), book_risk_after_pct: NUL(N(0, 1000)),
  breakeven_distance_pct: A(N(-50, 50), 2), wings: A(wing, 2) });

const oi = O({ level: NUL(N(0, 10000)), oi: NUL(I(0, 1e9)) });
const options = O({ expiration: NUL(DATE), hours_left: NUL(N(0, 10000)), expected_move: NUL(N(0, 1000)), atm_iv: NUL(N(0, 5, 4)), put_call_volume: NUL(N(0, 100)), put_call_oi: NUL(N(0, 100)),
  skew_vol_pts: NUL(N(-100, 100)), max_call_oi: NUL(oi), max_put_oi: NUL(oi),
  unusual: A(O({ level: NUL(N(0, 10000)), kind: NUL(E(ENUMS.legKind)), volume: NUL(I(0, 1e9)), oi: NUL(I(0, 1e9)) }), 4), loaded_at: NUL(ISO) });
const market = O({ price: N(0.01, 10000), day_change_pct: NUL(N(-30, 30)), quote_timestamp: NUL(ISO), quote_session: NUL(E(ENUMS.quoteSession)), vix: NUL(N(0, 200)), vix_change_pct: NUL(N(-100, 500)),
  regime: O({ name: NUL(LBL), base: NUL(LBL), secondary: NUL(LBL), volatility: NUL(LBL), momentum: NUL(LBL), trend_strength: NUL(N(0, 100, 1)), event: NUL(O({ name: NUL(EVN), at: NUL(ISO) })) }),
  expected_move: O({ value: NUL(N(0, 1000)), expiration: NUL(DATE), atm_iv: NUL(N(0, 5, 4)) }),
  context: O({ vwap: NUL(N(0, 10000)), day_high: NUL(N(0, 10000)), day_low: NUL(N(0, 10000)), atr: NUL(N(0, 1000)), sma20: NUL(N(0, 10000)), sma50: NUL(N(0, 10000)),
    rsi_daily: NUL(N(0, 100)), roc5: NUL(N(-100, 100)), breadth_rsp_vs_spy: NUL(N(-100, 100)), trend_efficiency: NUL(N(0, 100)),
    support: A(N(0, 10000), 2), resistance: A(N(0, 10000), 2), range20: NUL(O({ lo: NUL(N(0, 10000)), hi: NUL(N(0, 10000)) })) }),
  macro: O({ ten_year: NUL(O({ value: NUL(N(0, 100)), prev: NUL(N(0, 100)), date: NUL(DATE) })), wti: NUL(O({ value: NUL(N(0, 1000)), date: NUL(DATE) })),
    news_tone: NUL(O({ avg: NUL(N(-10, 10)), n: NUL(I(0, 100000)) })), proxies_pct: O({ uup: NUL(N(-100, 100)), uso: NUL(N(-100, 100)), tlt: NUL(N(-100, 100)) }), event_risk_24h: NUL(BOOL) }) });

const inputEntry = O({ ts: NUL(ISO), date: NUL(DATE), age_s: NUL(I(-315360000, 315360000)), status: NUL(E(ENUMS.inputStatus)) });
const agentFresh = name => O({ overall: NUL(E(ENUMS.freshness)), inputs: O(Object.fromEntries(FRESHNESS_INPUTS[name].map(([, out]) => [out, inputEntry]))) });
const freshness = O({ decision_created_at: ISO, data_snapshot_timestamp: NUL(ISO), snapshot_age_at_decision_s: NUL(I(-315360000, 315360000)), snapshot_age_status: NUL(E(ENUMS.snapshotAgeStatus)),
  quote: O({ timestamp: NUL(ISO), session: NUL(E(ENUMS.quoteSession)), age_s: NUL(I(-315360000, 315360000)), status: NUL(E(ENUMS.quoteStatus)) }),
  agents: O(Object.fromEntries(Object.keys(FRESHNESS_INPUTS).map(n => [n, agentFresh(n)]))) });

export const OUTBOUND_SCHEMA = deepFreeze(O({
  schema: C(SCHEMA), schema_version: C(SCHEMA_VERSION), snapshot_id: ID(/^TCC-[a-p]{16}$/), data_origin: C(DATA_ORIGIN), synthetic: C(false), created_at: ISO, symbol: C('SPY'),
  decision_ref: ID(/^DRREF-[a-p]{16}$/), request: O({ mode: E(['ADVERSARIAL', 'GENERAL']), prompt_version: E(['muse-m2-adversarial-v1', 'muse-m2-general-v1']) }),
  market, options: NUL(options), events: A(O({ name: NUL(EVN), at: NUL(ISO), impact: NUL(E(ENUMS.impact)) }), 6),
  agents: O({ astra: directional, lyra: directional, atlas: directional, nyx, sol, luna }), trade_gate: tradeGate, proposal: NUL(proposal), freshness,
  sanitization: O({ policy: C(POLICY_VERSION), text_withheld: I(0, 1000), values_nulled: I(0, 1000), items_capped: I(0, 1000) }),
}));

// Validate `v` against `spec`. Returns error strings (paths and kinds only, never values).
export function validate(v, spec, path = '$', errs = []) {
  const bad = why => { errs.push(`${path}: ${why}`); return errs; };
  switch (spec.k) {
    case 'const': return v === spec.v ? errs : bad('constant mismatch');
    case 'nul': return v === null ? errs : validate(v, spec.of, path, errs);
    case 'bool': return typeof v === 'boolean' ? errs : bad('not a boolean');
    case 'num': return num(v, spec) === v ? errs : bad('not a finite number in range / precision');
    case 'int': return int(v, spec) === v ? errs : bad('not an integer in range');
    case 'enum': return typeof v === 'string' && spec.list.includes(v) ? errs : bad('not in the allowed vocabulary');
    case 'iso': return iso(v) === v ? errs : bad('not an ISO-8601 UTC timestamp');
    case 'date': return date(v) === v ? errs : bad('not a YYYY-MM-DD date');
    case 'id': return typeof v === 'string' && spec.re.test(v) ? errs : bad('malformed identifier');
    case 'label': return label(v, LABEL_RE) === v ? errs : bad('not an allowed upper-case label');
    case 'text': { const r = sanitizeText(v); return r.ok && r.value === v ? errs : bad(`text not approved (${r.reason ?? 'changed'})`); }
    case 'event': { const r = sanitizeEventName(v); return r.ok ? errs : bad(`event name not approved (${r.reason})`); }
    case 'arr':
      if (!Array.isArray(v)) return bad('not an array');
      if (v.length > Math.min(spec.max, LIMITS.maxArray)) return bad('too many items');
      v.forEach((x, i) => validate(x, spec.of, `${path}[${i}]`, errs));
      return errs;
    case 'obj': {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return bad('not an object');
      const allowed = Object.keys(spec.props);
      for (const k of Object.keys(v)) if (!allowed.includes(k)) errs.push(`${path}.${k}: unexpected field`);
      for (const k of allowed) {
        if (!Object.hasOwn(v, k)) errs.push(`${path}.${k}: required field is missing`);
        else validate(v[k], spec.props[k], `${path}.${k}`, errs);
      }
      return errs;
    }
    default: return bad('unknown spec');
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Outbound schema for snapshots built from a Decision Record schema v3 (TCC BUILD v30). Derived from the schema-2 spec
// above, which is left untouched. Additions only: trade_gate.context / book_risk / hard_rules, the hard-rule gate status,
// the v3 expected-move basis codes, and hard-rule ids as LUNA veto reasons. No dollar or quantity field exists anywhere.
import { SCHEMA_VERSION_V3, POLICY_VERSION_V3, ENUMS_V3, HARD_RULES_ID, HARD_RULES_VERSION, HARD_RULES_HASH } from './constants.js';
const hardRuleOut = O({ rule: E(ENUMS_V3.hardRuleId), result: E(ENUMS_V3.hardRuleResult), operator: E(ENUMS_V3.hardRuleOperator), threshold: N(0, 100000), unit: E(ENUMS_V3.hardRuleUnit),
  observed: NUL(N(-1000000, 1000000, 4)), reason_code: E(ENUMS_V3.hardRuleReason) });
const hardRulesV3 = O({ rules_id: C(HARD_RULES_ID), rules_version: C(HARD_RULES_VERSION), rules_hash: C(HARD_RULES_HASH), passed: BOOL, results: A(hardRuleOut, 4) });
const bookRiskV3 = O({ status: E(ENUMS_V3.bookRiskStatus), risk_pct: NUL(N(0, 1000000, 4)), risk_basis_points: NUL(I(0, 100000000)) });
const P = OUTBOUND_SCHEMA.props, TG = P.trade_gate.props, PR = P.proposal.of.props, AG = P.agents.props;
const wingV3 = O({ ...PR.wings.of.props, expected_move_basis: NUL(E(ENUMS_V3.expectedMoveBasis)) });
const lunaV3 = O({ ...AG.luna.props, veto_reasons: A(E([...ALL_GATE_LABELS, ...ENUMS_V3.hardRuleId]), 10) });
export const OUTBOUND_SCHEMA_V3 = deepFreeze(O({
  ...P, schema_version: C(SCHEMA_VERSION_V3),
  agents: O({ ...AG, luna: lunaV3 }),
  trade_gate: O({ ...TG, status: NUL(E(ENUMS_V3.gateStatus)), context: NUL(E(ENUMS_V3.context)), book_risk: NUL(bookRiskV3), hard_rules: NUL(hardRulesV3) }),
  proposal: NUL(O({ ...PR, wings: A(wingV3, 2) })),
  sanitization: O({ ...P.sanitization.props, policy: C(POLICY_VERSION_V3) }),
}));
