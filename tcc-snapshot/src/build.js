// EXPLICIT BUILDER. Constructs a brand-new outbound object, field by field, from a Decision Record.
// It never copies a source object, never iterates over source keys, and never reads a field it does not name.
// Deliberately NEVER READ (see the review report): equity, open max loss, open P/L, open-position count, proposed size,
// quantity, max loss/profit dollars, strikes, greeks, paper-trade id, revenge-trading data, agent weights and learned
// multipliers, raw gate-check detail text, LUNA veto detail text, the `meta` and `source` fields, mode, and the record id itself.
import { ENUMS, LABEL_RE, GATE_GROUPS, FRESHNESS_INPUTS, AGENT_LABEL_FROM_SOURCE, SCHEMA, SCHEMA_VERSION, DATA_ORIGIN, SOURCE_DECISION_SCHEMA, SOURCE_DECISION_SCHEMAS, SCHEMA_VERSION_V3, ENUMS_V3 } from './constants.js';
import { preflightV3 } from './v3.js';
import { isObj, own, get, num, int, oneOf, bool, label, iso, date, field, text, eventName, cap } from './coerce.js';
import { sha256Hex, idLetters } from './canonical.js';
import { MISSING_VOCAB } from './schema.js';

const PV = { ADVERSARIAL: 'muse-m2-adversarial-v1', GENERAL: 'muse-m2-general-v1' };
const ALL_TITLES = Object.values(GATE_GROUPS).flatMap(g => g.titles);

function gateLabel(raw, titles = ALL_TITLES) {
  if (typeof raw !== 'string') return null;
  const m = /^(?:(CALL|PUT) side · )?(.+)$/i.exec(raw.trim());
  if (!m || !titles.includes(m[2])) return null;
  return m[1] ? `${m[1].toUpperCase()} ${m[2]}` : m[2];
}

function evidenceList(ctx, path, arr, max) {
  const out = [];
  cap(ctx, path, arr, max).forEach((e, i) => {
    if (!isObj(e)) { ctx.nulled.push({ path: `${path}[${i}]`, reason: 'not_an_object' }); return; }
    const t = text(ctx, `${path}[${i}].text`, own(e, 't'));
    if (t === null) return;                          // an item whose text is withheld is dropped entirely
    out.push({ text: t,
      sign: field(ctx, `${path}[${i}].sign`, own(e, 's'), v => num(v, { min: -3, max: 3 })),       // the OS uses fractional signs (±0.5) for weaker evidence
      weight: field(ctx, `${path}[${i}].weight`, own(e, 'w'), v => num(v, { min: 0, max: 100, dp: 3 })),
      category: field(ctx, `${path}[${i}].category`, own(e, 'cat'), v => oneOf(v, ENUMS.evidenceCategory)),
      level: field(ctx, `${path}[${i}].level`, own(e, 'level'), v => num(v, { min: 0, max: 10000 })) });
  });
  return out;
}

function directional(ctx, name, d) {
  const a = own(d, name), p = `agents.${name}`;
  if (!isObj(a)) return { status: null, direction: null, score: null, score_scale_max: null, score_type: 'MODEL_SCORE', thesis: null, evidence: [], missing: [] };
  return {
    status: field(ctx, `${p}.status`, own(a, 'status'), v => oneOf(v, ENUMS.agentStatus)),
    direction: field(ctx, `${p}.direction`, own(a, 'direction'), v => oneOf(v, ENUMS.direction)),
    score: field(ctx, `${p}.score`, own(a, 'confidence'), v => num(v, { min: 0, max: 100, dp: 1 })),       // the OS's MODEL_SCORE field
    score_scale_max: field(ctx, `${p}.score_scale_max`, get(a, 'score_meta.scale_max'), v => int(v, { min: 1, max: 100 })),
    score_type: 'MODEL_SCORE',
    thesis: text(ctx, `${p}.thesis`, own(a, 'thesis')),
    evidence: evidenceList(ctx, `${p}.evidence`, own(a, 'evidence'), 12),
    missing: cap(ctx, `${p}.missing`, own(a, 'missing'), 6).map((v, i) => field(ctx, `${p}.missing[${i}]`, v, x => oneOf(x, MISSING_VOCAB))).filter(v => v !== null),
  };
}

function nyxAgent(ctx, d) {
  const a = own(d, 'nyx'), p = 'agents.nyx';
  if (!isObj(a)) return { status: null, target: null, attack: null, score_scale_max: null, score_type: 'MODEL_SCORE', verdict: null, strongest_attack: null, counter: null, could_invalidate: { council_invalidation: null, strongest_points: [] }, evidence: [] };
  return {
    status: field(ctx, `${p}.status`, own(a, 'status'), v => oneOf(v, ENUMS.agentStatus)),
    target: field(ctx, `${p}.target`, own(a, 'target'), v => oneOf(v, ENUMS.direction)),
    attack: field(ctx, `${p}.attack`, own(a, 'attack'), v => num(v, { min: 0, max: 100, dp: 1 })),
    score_scale_max: field(ctx, `${p}.score_scale_max`, get(a, 'score_meta.scale_max'), v => int(v, { min: 1, max: 100 })),
    score_type: 'MODEL_SCORE',
    verdict: text(ctx, `${p}.verdict`, own(a, 'verdict')),
    strongest_attack: text(ctx, `${p}.strongest_attack`, own(a, 'strongestAttack')),
    counter: text(ctx, `${p}.counter`, own(a, 'counter')),
    could_invalidate: {
      council_invalidation: text(ctx, `${p}.could_invalidate.council_invalidation`, get(a, 'couldInvalidate.councilInvalidation')),
      strongest_points: cap(ctx, `${p}.could_invalidate.strongest_points`, get(a, 'couldInvalidate.strongestPoints'), 3).map((t, i) => text(ctx, `${p}.could_invalidate.strongest_points[${i}]`, t)).filter(t => t !== null),
    },
    evidence: evidenceList(ctx, `${p}.evidence`, own(a, 'evidence'), 8),
  };
}

function solAgent(ctx, d) {
  const s = own(d, 'sol'), p = 'agents.sol';
  const empty = { direction: null, score: null, score_scale_max: null, score_type: 'MODEL_SCORE', band: null, agreement: { agree: [], disagree: [], no_data: [], nyx_attack: null },
    tally: { astra: null, lyra: null, atlas: null, luna: null }, key_evidence_for: [], key_evidence_against: [], invalidation: null };
  if (!isObj(s)) return empty;
  const labels = (raw, path) => cap(ctx, path, raw, 3).map((v, i) => field(ctx, `${path}[${i}]`, v, x => oneOf(x, ENUMS.agentLabel))).filter(v => v !== null);
  const tallyDir = [...ENUMS.direction, 'NO DATA'];
  const evList = (raw, path) => {
    const out = [];
    cap(ctx, path, raw, 5).forEach((it, i) => {
      if (!isObj(it)) { ctx.nulled.push({ path: `${path}[${i}]`, reason: 'not_an_object' }); return; }
      const full = text(ctx, `${path}[${i}].text`, own(it, 't'));
      if (full === null) return;
      // The council prefixes evidence with "Upside: " / "Downside: ". Emit that as a structured lean and keep only the inner text
      // (the prefix would otherwise trip the M2 adapter's "side:" order-detector in M3B).
      const wrap = /^(Upside|Downside): (.+)$/.exec(full), t = wrap ? wrap[2] : full;
      const srcAgent = own(it, 'agent');
      out.push({ lean: wrap ? wrap[1].toUpperCase() : null, agent: field(ctx, `${path}[${i}].agent`, typeof srcAgent === 'string' ? AGENT_LABEL_FROM_SOURCE[srcAgent] ?? null : srcAgent, v => oneOf(v, ENUMS.agentLabel)),
        text: t, weight: field(ctx, `${path}[${i}].weight`, own(it, 'w'), v => num(v, { min: 0, max: 100, dp: 3 })) });
    });
    return out;
  };
  return {
    direction: field(ctx, `${p}.direction`, own(s, 'direction'), v => oneOf(v, ENUMS.direction)),
    score: field(ctx, `${p}.score`, own(s, 'confidence'), v => num(v, { min: 0, max: 100, dp: 1 })),
    score_scale_max: field(ctx, `${p}.score_scale_max`, get(s, 'score_meta.scale_max'), v => int(v, { min: 1, max: 100 })),
    score_type: 'MODEL_SCORE',
    band: field(ctx, `${p}.band`, own(s, 'band'), v => oneOf(v, ENUMS.band)),
    agreement: { agree: labels(get(s, 'agreement.agree'), `${p}.agreement.agree`), disagree: labels(get(s, 'agreement.disagree'), `${p}.agreement.disagree`),
      no_data: labels(get(s, 'agreement.noData'), `${p}.agreement.no_data`), nyx_attack: field(ctx, `${p}.agreement.nyx_attack`, get(s, 'agreement.nyxAttack'), v => num(v, { min: 0, max: 100, dp: 1 })) },
    tally: { astra: field(ctx, `${p}.tally.astra`, get(s, 'tally.scout'), v => oneOf(v, tallyDir)), lyra: field(ctx, `${p}.tally.lyra`, get(s, 'tally.options'), v => oneOf(v, tallyDir)),
      atlas: field(ctx, `${p}.tally.atlas`, get(s, 'tally.macro'), v => oneOf(v, tallyDir)), luna: field(ctx, `${p}.tally.luna`, get(s, 'tally.watcher'), v => oneOf(v, ENUMS.riskLevel)) },
    key_evidence_for: evList(own(s, 'keyEvidenceFor'), `${p}.key_evidence_for`),
    key_evidence_against: evList(own(s, 'keyEvidenceAgainst'), `${p}.key_evidence_against`),
    invalidation: text(ctx, `${p}.invalidation`, own(s, 'invalidation')),
  };
}

function lunaAgent(ctx, d, v3 = null) {
  const l = own(d, 'luna'), p = 'agents.luna';
  if (!isObj(l)) return { risk_level: null, book_risk_level: null, thesis: null, veto: null, veto_reasons: [], open_book_risk_pct: null };
  const reasons = [];
  cap(ctx, `${p}.veto_reasons`, own(l, 'vetoReasons'), 10).forEach((raw, i) => {
    const head = typeof raw === 'string' ? raw.split(': ')[0] : null;           // only the check TITLE; the detail after ": " is never used
    const lab = v3 && ENUMS_V3.hardRuleId.includes(head) ? head : gateLabel(head);
    if (lab === null) { ctx.nulled.push({ path: `${p}.veto_reasons[${i}]`, reason: 'unlisted_check' }); return; }
    if (!reasons.includes(lab)) reasons.push(lab);
  });
  return {
    risk_level: field(ctx, `${p}.risk_level`, own(l, 'riskLevel'), v => oneOf(v, ENUMS.riskLevel)),
    book_risk_level: field(ctx, `${p}.book_risk_level`, own(l, 'accountLevel'), v => oneOf(v, ENUMS.riskLevel)),
    thesis: text(ctx, `${p}.thesis`, own(l, 'thesis')),
    veto: field(ctx, `${p}.veto`, own(l, 'veto'), v => oneOf(v, ENUMS.veto)),
    veto_reasons: reasons,
    open_book_risk_pct: field(ctx, `${p}.open_book_risk_pct`, own(l, 'accountRiskPct'), v => num(v, { min: 0, max: 1000 })),   // already relative: % of equity
  };
}

function tradeGate(ctx, d, v3 = null) {
  const g = own(d, 'tradeGate');
  const checks = {};
  for (const [src, { out, titles }] of Object.entries(GATE_GROUPS)) {
    const lists = { ok: [], warn: [], bad: [] };
    cap(ctx, `trade_gate.checks.${out}`, get(g, `checks.${src}`), 16).forEach((it, i) => {
      const lab = isObj(it) ? gateLabel(own(it, 't'), titles) : null;               // the detail text ("d") is NEVER read
      const st = isObj(it) ? oneOf(own(it, 'st'), ENUMS.checkStatus) : null;
      if (lab === null || st === null) { ctx.nulled.push({ path: `trade_gate.checks.${out}[${i}]`, reason: 'unlisted_check_or_status' }); return; }
      if (lists[st].length < 12) lists[st].push(lab); else ctx.capped.push({ path: `trade_gate.checks.${out}.${st}`, dropped: 1 });
    });
    checks[out] = lists;
  }
  return { decision: field(ctx, 'trade_gate.decision', own(g, 'decision'), v => oneOf(v, ENUMS.gateDecision)), status: field(ctx, 'trade_gate.status', own(g, 'status'), v => oneOf(v, v3 ? ENUMS_V3.gateStatus : ENUMS.gateStatus)),
    review_required: field(ctx, 'trade_gate.review_required', own(g, 'reviewRequired'), bool), checks,
    ...(v3 ? { context: v3.context, book_risk: v3.book_risk, hard_rules: v3.hard_rules } : {}) };
}

function proposalOf(ctx, d, spotFallback, v3 = null) {
  const t = own(d, 'proposedTrade');
  if (!isObj(t)) return null;
  const spot = num(own(t, 'spyAtEntry'), { min: 0.01, max: 10000 }) ?? spotFallback;
  const beRaw = own(t, 'breakeven');
  const beList = typeof beRaw === 'number' ? [beRaw] : isObj(beRaw) ? [own(beRaw, 'put'), own(beRaw, 'call')] : [];
  const breakeven = beList.map((b, i) => field(ctx, `proposal.breakeven_distance_pct[${i}]`, typeof b === 'number' && spot ? (b - spot) / spot * 100 : b, v => num(v, { min: -50, max: 50 }))).filter(v => v !== null);
  const basisOf = v3 ? (raw => (ENUMS_V3.expectedMoveBasis.includes(raw) ? raw : null)) : raw => (raw === 'short-leg IV' ? 'SHORT_LEG_IV' : raw === 'unavailable' ? 'UNAVAILABLE' : typeof raw === 'string' && /^weekly ATM expected move \([0-9-]+\) scaled by time$/.test(raw) ? 'WEEKLY_ATM_SCALED' : null);
  const wings = cap(ctx, 'proposal.wings', own(t, 'sides'), 2).map((s, i) => ({
    kind: field(ctx, `proposal.wings[${i}].kind`, own(s, 'kind'), v => oneOf(v, ENUMS.legKind)),
    short_delta: field(ctx, `proposal.wings[${i}].short_delta`, own(s, 'shortDelta'), v => num(v, { min: 0, max: 1, dp: 4 })),
    distance_points: field(ctx, `proposal.wings[${i}].distance_points`, own(s, 'distanceFromSpy'), v => num(v, { min: -1000, max: 1000 })),
    expected_move: field(ctx, `proposal.wings[${i}].expected_move`, own(s, 'expectedMove'), v => num(v, { min: 0, max: 1000 })),
    expected_move_basis: field(ctx, `proposal.wings[${i}].expected_move_basis`, basisOf(own(s, 'expectedMoveBasis')), v => oneOf(v, v3 ? ENUMS_V3.expectedMoveBasis : ENUMS.expectedMoveBasis)),
    expected_move_relation: field(ctx, `proposal.wings[${i}].expected_move_relation`, own(s, 'expectedMoveRelation'), v => oneOf(v, ENUMS.expectedMoveRelation)),
  }));
  return {
    strategy: field(ctx, 'proposal.strategy', own(t, 'strategy'), v => oneOf(v, ENUMS.strategy)), expiration: field(ctx, 'proposal.expiration', own(t, 'expiration'), date),
    dte: field(ctx, 'proposal.dte', own(t, 'dte'), v => int(v, { min: 0, max: 400 })), width_points: field(ctx, 'proposal.width_points', own(t, 'width'), v => num(v, { min: 0, max: 100 })),
    credit_per_share: field(ctx, 'proposal.credit_per_share', own(t, 'credit'), v => num(v, { min: 0, max: 100 })),
    credit_basis: field(ctx, 'proposal.credit_basis', own(t, 'creditBasis'), v => oneOf(v, ENUMS.creditBasis)),
    risk_reward: field(ctx, 'proposal.risk_reward', own(t, 'riskReward'), v => num(v, { min: 0, max: 1000 })),
    risk_pct: field(ctx, 'proposal.risk_pct', get(d, 'luna.positionRisk.pctOfEquity'), v => num(v, { min: 0, max: 1000 })),                      // relative, never dollars
    book_risk_after_pct: field(ctx, 'proposal.book_risk_after_pct', get(d, 'luna.positionRisk.accountRiskAfterPct'), v => num(v, { min: 0, max: 1000 })),
    breakeven_distance_pct: breakeven, wings,
  };
}

function freshnessOf(ctx, d, created) {
  const agents = {};
  for (const [name, inputs] of Object.entries(FRESHNESS_INPUTS)) {
    const src = get(d, `${name}.inputs_as_of`), entries = {};
    for (const [from, to] of inputs) {
      const e = own(src, from), p = `freshness.agents.${name}.inputs.${to}`;
      entries[to] = isObj(e)
        ? { ts: field(ctx, `${p}.ts`, own(e, 'ts'), iso), date: field(ctx, `${p}.date`, own(e, 'date'), date), age_s: field(ctx, `${p}.age_s`, own(e, 'age_s'), v => int(v, { min: -315360000, max: 315360000 })),
            status: field(ctx, `${p}.status`, own(e, 'status'), v => oneOf(v, ENUMS.inputStatus)) }
        : { ts: null, date: null, age_s: null, status: null };
    }
    agents[name] = { overall: field(ctx, `freshness.agents.${name}.overall`, get(d, `${name}.freshness`), v => oneOf(v, ENUMS.freshness)), inputs: entries };
  }
  return {
    decision_created_at: created, data_snapshot_timestamp: field(ctx, 'freshness.data_snapshot_timestamp', get(d, 'timing.data_snapshot_timestamp'), iso),
    snapshot_age_at_decision_s: field(ctx, 'freshness.snapshot_age_at_decision_s', get(d, 'timing.snapshot_age_at_decision_s'), v => int(v, { min: -315360000, max: 315360000 })),
    snapshot_age_status: field(ctx, 'freshness.snapshot_age_status', get(d, 'timing.snapshot_age_status'), v => oneOf(v, ENUMS.snapshotAgeStatus)),
    quote: { timestamp: field(ctx, 'freshness.quote.timestamp', get(d, 'timing.quote_timestamp'), iso), session: field(ctx, 'freshness.quote.session', get(d, 'timing.quote_session'), v => oneOf(v, ENUMS.quoteSession)),
      age_s: field(ctx, 'freshness.quote.age_s', get(d, 'timing.anchor.quote_age_s'), v => int(v, { min: -315360000, max: 315360000 })),
      status: field(ctx, 'freshness.quote.status', get(d, 'timing.anchor.status'), v => oneOf(v, ENUMS.quoteStatus)) },
    agents,
  };
}

export function buildSnapshot(record, ctx, options = {}) {
  if (!isObj(record)) ctx.fatal('input is not an object');
  const d = own(record, 'decision');
  if (!isObj(d)) ctx.fatal('input has no decision object');
  const srcSchema = own(record, 'schema');
  if (!SOURCE_DECISION_SCHEMAS.includes(srcSchema)) ctx.fatal('unsupported Decision Record schema (fail closed)');
  void SOURCE_DECISION_SCHEMA;
  const v3 = srcSchema === 3 ? preflightV3(record, ctx) : null;     // schema 3: integrity + sensitive scan + hard-rule/book validation, or fatal
  const id = own(record, 'id');
  if (typeof id !== 'string' || !/^DR-[0-9A-Za-z-]{6,40}$/.test(id)) ctx.fatal('missing or malformed record id');
  const created = iso(get(d, 'timing.decision_created_at')) ?? iso(own(d, 'timestamp'));
  if (created === null) ctx.fatal('missing or invalid decision timestamp');
  const price = num(get(d, 'market.spy'), { min: 0.01, max: 10000 });
  if (price === null) ctx.fatal('missing or invalid SPY price');
  const mode = options.mode === 'GENERAL' ? 'GENERAL' : 'ADVERSARIAL';

  const ld = own(d, 'lyra'), od = get(d, 'lyra.optionsData'), md = get(d, 'atlas.macroData'), ctxm = get(d, 'market.context');
  const rg = get(d, 'market.regime');
  const levelList = (arr, path) => cap(ctx, path, arr, 2).map((v, i) => field(ctx, `${path}[${i}]`, v, x => num(x, { min: 0, max: 10000 }))).filter(v => v !== null);
  const pair = (v, path, a, b, fa, fb) => (isObj(v) ? { [a]: field(ctx, `${path}.${a}`, fa(v), x => num(x, { min: 0, max: 10000 })), [b]: field(ctx, `${path}.${b}`, fb(v), x => num(x, { min: 0, max: 10000 })) } : null);
  const oiPair = (v, path) => (isObj(v) ? { level: field(ctx, `${path}.level`, own(v, 'strike'), x => num(x, { min: 0, max: 10000 })), oi: field(ctx, `${path}.oi`, own(v, 'oi'), x => int(x, { min: 0, max: 1e9 })) } : null);
  const ev = own(rg, 'event');

  const market = {
    price,
    day_change_pct: field(ctx, 'market.day_change_pct', get(d, 'market.spyChangePct'), v => num(v, { min: -30, max: 30 })),
    quote_timestamp: field(ctx, 'market.quote_timestamp', get(d, 'market.quoteTime') ?? get(d, 'timing.quote_timestamp'), iso),
    quote_session: field(ctx, 'market.quote_session', get(d, 'timing.quote_session'), v => oneOf(v, ENUMS.quoteSession)),
    vix: field(ctx, 'market.vix', get(d, 'market.vix'), v => num(v, { min: 0, max: 200 })),
    vix_change_pct: field(ctx, 'market.vix_change_pct', get(d, 'market.vixChangePct'), v => num(v, { min: -100, max: 500 })),
    regime: { name: field(ctx, 'market.regime.name', own(rg, 'name'), v => label(v, LABEL_RE)), base: field(ctx, 'market.regime.base', own(rg, 'base'), v => label(v, LABEL_RE)),
      secondary: field(ctx, 'market.regime.secondary', own(rg, 'secondary'), v => label(v, LABEL_RE)), volatility: field(ctx, 'market.regime.volatility', own(rg, 'volatility'), v => label(v, LABEL_RE)),
      momentum: field(ctx, 'market.regime.momentum', own(rg, 'momentum'), v => label(v, LABEL_RE)), trend_strength: field(ctx, 'market.regime.trend_strength', own(rg, 'trendStrength'), v => num(v, { min: 0, max: 100, dp: 1 })),
      event: isObj(ev) ? { name: eventName(ctx, 'market.regime.event.name', own(ev, 'name')), at: field(ctx, 'market.regime.event.at', own(ev, 'at'), iso) } : null },
    expected_move: { value: field(ctx, 'market.expected_move.value', get(d, 'market.expectedMove.value'), v => num(v, { min: 0, max: 1000 })),
      expiration: field(ctx, 'market.expected_move.expiration', get(d, 'market.expectedMove.expiration'), date), atm_iv: field(ctx, 'market.expected_move.atm_iv', get(d, 'market.expectedMove.atmIV'), v => num(v, { min: 0, max: 5, dp: 4 })) },
    context: {
      vwap: field(ctx, 'market.context.vwap', own(ctxm, 'vwap'), v => num(v, { min: 0, max: 10000 })), day_high: field(ctx, 'market.context.day_high', own(ctxm, 'dayHigh'), v => num(v, { min: 0, max: 10000 })),
      day_low: field(ctx, 'market.context.day_low', own(ctxm, 'dayLow'), v => num(v, { min: 0, max: 10000 })), atr: field(ctx, 'market.context.atr', own(ctxm, 'atr'), v => num(v, { min: 0, max: 1000 })),
      sma20: field(ctx, 'market.context.sma20', own(ctxm, 'sma20'), v => num(v, { min: 0, max: 10000 })), sma50: field(ctx, 'market.context.sma50', own(ctxm, 'sma50'), v => num(v, { min: 0, max: 10000 })),
      rsi_daily: field(ctx, 'market.context.rsi_daily', own(ctxm, 'rsiDaily'), v => num(v, { min: 0, max: 100 })), roc5: field(ctx, 'market.context.roc5', own(ctxm, 'roc5'), v => num(v, { min: -100, max: 100 })),
      breadth_rsp_vs_spy: field(ctx, 'market.context.breadth_rsp_vs_spy', own(ctxm, 'breadthRSPvsSPY'), v => num(v, { min: -100, max: 100 })),
      trend_efficiency: field(ctx, 'market.context.trend_efficiency', own(ctxm, 'trendEfficiency'), v => num(v, { min: 0, max: 100 })),
      support: levelList(own(ctxm, 'support'), 'market.context.support'), resistance: levelList(own(ctxm, 'resistance'), 'market.context.resistance'),
      range20: pair(own(ctxm, 'range20'), 'market.context.range20', 'lo', 'hi', v => own(v, 'lo'), v => own(v, 'hi')) },
    macro: {
      ten_year: isObj(own(md, 'tenYear')) ? { value: field(ctx, 'market.macro.ten_year.value', get(md, 'tenYear.v'), v => num(v, { min: 0, max: 100 })), prev: field(ctx, 'market.macro.ten_year.prev', get(md, 'tenYear.prev'), v => num(v, { min: 0, max: 100 })), date: field(ctx, 'market.macro.ten_year.date', get(md, 'tenYear.date'), date) } : null,
      wti: isObj(own(md, 'wti')) ? { value: field(ctx, 'market.macro.wti.value', get(md, 'wti.v'), v => num(v, { min: 0, max: 1000 })), date: field(ctx, 'market.macro.wti.date', get(md, 'wti.date'), date) } : null,
      news_tone: isObj(own(md, 'newsTone')) ? { avg: field(ctx, 'market.macro.news_tone.avg', get(md, 'newsTone.avg'), v => num(v, { min: -10, max: 10 })), n: field(ctx, 'market.macro.news_tone.n', get(md, 'newsTone.n'), v => int(v, { min: 0, max: 100000 })) } : null,
      proxies_pct: { uup: field(ctx, 'market.macro.proxies_pct.uup', get(md, 'proxiesPct.UUP'), v => num(v, { min: -100, max: 100 })), uso: field(ctx, 'market.macro.proxies_pct.uso', get(md, 'proxiesPct.USO'), v => num(v, { min: -100, max: 100 })), tlt: field(ctx, 'market.macro.proxies_pct.tlt', get(md, 'proxiesPct.TLT'), v => num(v, { min: -100, max: 100 })) },
      event_risk_24h: field(ctx, 'market.macro.event_risk_24h', own(md, 'eventRisk24h'), bool) },
  };

  const options_ = isObj(od) ? {
    expiration: field(ctx, 'options.expiration', own(od, 'expiration'), date), hours_left: field(ctx, 'options.hours_left', own(od, 'hoursLeft'), v => num(v, { min: 0, max: 10000 })),
    expected_move: field(ctx, 'options.expected_move', own(od, 'expectedMove'), v => num(v, { min: 0, max: 1000 })), atm_iv: field(ctx, 'options.atm_iv', own(od, 'atmIV'), v => num(v, { min: 0, max: 5, dp: 4 })),
    put_call_volume: field(ctx, 'options.put_call_volume', own(od, 'putCallVolume'), v => num(v, { min: 0, max: 100 })), put_call_oi: field(ctx, 'options.put_call_oi', own(od, 'putCallOI'), v => num(v, { min: 0, max: 100 })),
    skew_vol_pts: field(ctx, 'options.skew_vol_pts', own(od, 'skewVolPts'), v => num(v, { min: -100, max: 100 })),
    max_call_oi: oiPair(own(od, 'maxCallOI'), 'options.max_call_oi'), max_put_oi: oiPair(own(od, 'maxPutOI'), 'options.max_put_oi'),
    unusual: cap(ctx, 'options.unusual', own(od, 'unusual'), 4).map((u, i) => ({ level: field(ctx, `options.unusual[${i}].level`, own(u, 'strike'), v => num(v, { min: 0, max: 10000 })), kind: field(ctx, `options.unusual[${i}].kind`, own(u, 'type'), v => oneOf(v, ENUMS.legKind)),
      volume: field(ctx, `options.unusual[${i}].volume`, own(u, 'vol'), v => int(v, { min: 0, max: 1e9 })), oi: field(ctx, `options.unusual[${i}].oi`, own(u, 'oi'), v => int(v, { min: 0, max: 1e9 })) })),
    loaded_at: field(ctx, 'options.loaded_at', own(od, 'loadedAt'), iso),
  } : null;
  void ld;

  const events = [];
  cap(ctx, 'events', own(md, 'upcoming'), 5).forEach((e, i) => {
    const name = eventName(ctx, `events[${i}].name`, own(e, 'name')), at = field(ctx, `events[${i}].at`, own(e, 'at'), iso);
    if (name !== null && at !== null) events.push({ name, at, impact: field(ctx, `events[${i}].impact`, own(e, 'impact'), v => oneOf(v, ENUMS.impact)) });
  });

  return {
    schema: SCHEMA, schema_version: v3 ? SCHEMA_VERSION_V3 : SCHEMA_VERSION, snapshot_id: null, data_origin: DATA_ORIGIN, synthetic: false, created_at: created, symbol: 'SPY',
    decision_ref: `DRREF-${idLetters(sha256Hex(`tcc-muse-snapshot/v${v3 ? 3 : 2}|${id}`))}`,     // one-way reference to the record id; the id itself is never emitted
    request: { mode, prompt_version: PV[mode] },
    market, options: options_, events,
    agents: { astra: directional(ctx, 'astra', d), lyra: directional(ctx, 'lyra', d), atlas: directional(ctx, 'atlas', d), nyx: nyxAgent(ctx, d), sol: solAgent(ctx, d), luna: lunaAgent(ctx, d, v3) },
    trade_gate: tradeGate(ctx, d, v3), proposal: proposalOf(ctx, d, price, v3), freshness: freshnessOf(ctx, d, created),
    sanitization: null,
  };
}
