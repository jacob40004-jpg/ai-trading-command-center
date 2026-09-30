// A SYNTHETIC Decision Record shaped like the OS's schema-2 records. Every value is invented (dates are in 2099).
// It is booby-trapped: every field the generator must never read carries a SENTINEL that must not appear in any output.
export const SENT = Object.freeze({
  equity: 987654.32, openMaxLoss: 54321, openPL: -4321.5, maxLoss: 13579, maxProfit: 2468, qty: 7357, proposedSize: 7357,
  account: 'ACCT-99887766', token: ['sk', 'SENTINELSECRETKEY1234567890abcdef'].join('-'), bearer: ['Bearer', 'SENTINELBEARERTOKEN0987654321'].join(' '),   // assembled at runtime so no token-shaped literal exists in source
  meta: 'META-NOTE-SENTINEL-ALPHA', rule: 'CANDIDATE-RULE-SENTINEL-BETA', paperId: 'PT-SENTINEL-GAMMA', revenge: 'REVENGE-SENTINEL-DELTA',
  gateDetail: 'GATE-DETAIL-SENTINEL-EPSILON', vetoDetail: 'VETO-DETAIL-SENTINEL-ZETA', vetoBasis: 'VETO-BASIS-SENTINEL-ETA',
  hash: 'feedfacedeadbeef', recordId: 'DR-20990101-101010-zzq', weights: 1.2345678,
});
export const clone = o => JSON.parse(JSON.stringify(o));
const fr = (ts, age, status, thr = 120) => ({ ts, age_s: age, threshold_s: thr, status });
const T = '2099-01-01T15:10:00.000Z';

export function makeRecord() {
  const ev = (t, s, w, cat = 'DATA', extra = {}) => ({ t, s, w, cat, key: 'internal-key', level: null, ...extra });
  const inputs = names => Object.fromEntries(names.map(n => [n, fr(T, 5, 'FRESH')]));
  const decision = {
    id: SENT.recordId, timestamp: '2099-01-01T15:10:10.000Z', mode: 'LIVE', source: 'scheduled',
    meta: { candidateRule: `${SENT.rule} $98,765 of equity`, note: SENT.meta, slot: 'slot-x' },
    timing: { decision_created_at: '2099-01-01T15:10:10.000Z', quote_timestamp: '2099-01-01T15:10:05.000Z', quote_session: 'REGULAR', data_snapshot_timestamp: T,
      snapshot_age_at_decision_s: 10, snapshot_age_status: 'FRESH', snapshot_age_threshold_s: 120,
      anchor: { rule: 'MOVE_ANCHOR = quote_timestamp', timestamp: '2099-01-01T15:10:05.000Z', price: 500.25, session: 'REGULAR', quote_age_s: 5, stale_threshold_s: 120, status: 'VALID' } },
    market: { spy: 500.25, spyChangePct: -0.45, quoteTime: '2099-01-01T15:10:05.000Z', extendedHours: false, vix: 18.4, vixChangePct: 2.1,
      regime: { name: 'EVENT RISK', base: 'RANGE', secondary: null, volatility: 'NORMAL', momentum: 'FLAT', trendStrength: 12, event: { name: 'JOLTs Job Openings', at: '2099-01-01T15:00:00.000Z' } },
      expectedMove: { value: 4.8, expiration: '2099-01-03', atmIV: 0.142 },
      context: { vwap: 499.9, dayHigh: 501.2, dayLow: 498.4, atr: 3.1, sma20: 498.12, sma50: 495.5, rsiDaily: 55, roc5: -0.52, breadthRSPvsSPY: -0.4, trendEfficiency: 0.22,
        support: [497.5, 495], resistance: [502, 505.5], range20: { lo: 490.1, hi: 503.3 } },
      sessionDate: '2099-01-01', revengeFlag: SENT.revenge, agentWeights: { scout: SENT.weights, options: 1, macro: 1 }, learnedMultipliers: { scout: SENT.weights } },
    astra: { status: 'ACTIVE', thesis: 'Structure bullish: above 20-day average (498.12); 20-day above 50-day (495.5).', direction: 'BULLISH', confidence: 58, score: 3.25, missing: [],
      evidence: [ev('Above 20-day average (498.12)', 1, 1, 'DATA', { key: 'sma20' }), ev('20-day above 50-day (495.5)', 1, 1), ev('Trading below VWAP 499.9', -1, 0.75), ev('Daily RSI 55: neutral', 0, 0.25)],
      freshness: 'FRESH', inputs_as_of: inputs(['spy_quote', 'intraday_bars_last_complete', 'daily_bars_loaded', 'rsp_quote', 'tradingview_ratings', 'twelvedata_supertrend']),
      score_meta: { confidence_type: 'MODEL_SCORE', field: 'confidence', method: 'evidence_weight_ratio_v1', scale_max: 90 } },
    lyra: { status: 'ACTIVE', thesis: 'Positioning is balanced; no strong derivatives signal.', direction: 'NEUTRAL', confidence: 12, score: 0.1, missing: [],
      evidence: [ev('Put/call volume 0.91 (2099-01-03, ±$25 strikes)', 0, 0.75), ev('Largest put OI below at 495 (12,345 contracts)', 1, 0.5, 'DATA', { level: 495 }), ev('ATM implied vol 14.2%, expected move ±$4.80 to 2099-01-03', 0, 0.25)],
      optionsData: { expiration: '2099-01-03', hoursLeft: 48.5, expectedMove: 4.8, atmStrike: 500, atmIV: 0.142, putCallVolume: 0.91, putCallOI: 1.05, skewVolPts: 2.4,
        maxCallOI: { strike: 505, oi: 20000 }, maxPutOI: { strike: 495, oi: 12345 }, unusual: [{ strike: 500, type: 'call', vol: 9000, oi: 4000 }], loadedAt: T },
      freshness: 'FRESH', inputs_as_of: inputs(['options_chain']), score_meta: { confidence_type: 'MODEL_SCORE', field: 'confidence', scale_max: 60 } },
    atlas: { status: 'ACTIVE', thesis: 'Event risk: JOLTs Job Openings within 24 hours.', direction: 'NEUTRAL', confidence: 20, score: -0.2, missing: ['news'],
      evidence: [ev('Dollar proxy UUP +0.12%', 0, 0.5), ev('High-impact release within 24h: JOLTs Job Openings', -0.5, 1, 'DATA')],
      macroData: { tenYear: { v: 4.12, prev: 4.09, date: '2098-12-31' }, wti: { v: 71.5, date: '2098-12-30' }, newsTone: null, proxiesPct: { UUP: 0.12, USO: -0.3, TLT: 0.05 }, eventRisk24h: true,
        upcoming: [{ name: 'JOLTs Job Openings', at: '2099-01-01T15:00:00.000Z', impact: 'HIGH' }, { name: 'Non Farm Payrolls', at: '2099-01-03T13:30:00.000Z', impact: 'HIGH' }] },
      freshness: 'FRESH', inputs_as_of: inputs(['macro_loaded', 'uup_quote', 'uso_quote', 'event_calendar']), score_meta: { confidence_type: 'MODEL_SCORE', field: 'confidence', scale_max: 60 } },
    nyx: { status: 'ACTIVE', target: 'BULLISH', attack: 45, verdict: 'Partial: the thesis is challenged but not broken.', strongestAttack: 'Resistance 502 is only $1.75 away (3 touches)', counter: 'Above 20-day average (498.12)',
      couldInvalidate: { councilInvalidation: 'Daily close below 497.5', strongestPoints: ['Resistance 502 is only $1.75 away (3 touches)', 'Catalyst inside 72h: JOLTs Job Openings'] },
      evidence: [ev('Resistance 502 is only $1.75 away (3 touches)', -1, 20, 'ANALYSIS', { level: 502 }), ev('Catalyst inside 72h: JOLTs Job Openings', 0, 15, 'ANALYSIS')],
      freshness: 'FRESH', inputs_as_of: inputs(['spy_quote', 'vix', 'daily_bars_loaded', 'intraday_bars_last_complete', 'options_chain', 'tradingview_ratings', 'twelvedata_bands', 'event_calendar']),
      score_meta: { confidence_type: 'MODEL_SCORE', field: 'attack', scale_max: 100 } },
    sol: { finalThesis: 'BULLISH — Mixed evidence (strength 52)', direction: 'BULLISH', confidence: 52, band: 'Mixed evidence',
      agreement: { agree: ['ASTRA'], disagree: ['ATLAS'], noData: [], nyxAttack: 45 }, tally: { scout: 'BULLISH', options: 'NEUTRAL', macro: 'NEUTRAL', skeptic: 'ATTACK 45', watcher: 'ELEVATED' },
      keyEvidenceFor: [{ agent: 'scout', t: 'Upside: Above 20-day average (498.12)', w: 1 }], keyEvidenceAgainst: [{ agent: 'skeptic', t: 'Resistance 502 is only $1.75 away (3 touches)', w: 20 }],
      invalidation: 'Daily close below 497.5', freshness: 'FRESH', inputs_as_of: inputs(['synthesis', 'learning_weights_updated']), score_meta: { confidence_type: 'MODEL_SCORE', field: 'confidence (council strength)', scale_max: 100 } },
    luna: { riskLevel: 'ELEVATED', accountLevel: 'MODERATE', thesis: 'Position risk is elevated.', equity: SENT.equity, openPositions: 3, openMaxLoss: SENT.openMaxLoss, openPL: SENT.openPL,
      accountRiskPct: 31.5, positionRisk: { maxLoss: SENT.maxLoss, pctOfEquity: 7.4, accountRiskAfterPct: 38.9 }, proposedSize: SENT.proposedSize, veto: 'NO',
      vetoReasons: [`Risk utilization: ${SENT.vetoDetail} equity ${SENT.equity}`], vetoBasis: SENT.vetoBasis, revenge: SENT.revenge,
      freshness: 'FRESH', inputs_as_of: inputs(['account_positions', 'realized_pl_history']) },
    tradeGate: { decision: 'PASS', reviewRequired: true, status: 'REVIEW REQUIRED', note: 'Gate evaluated for measurement; paper trades are opened regardless of the gate result.',
      reasons: [`WARN ACCOUNT · Buying power: ${SENT.gateDetail} ${SENT.account} equity $${SENT.equity}`],
      checks: { MARKET: [{ st: 'warn', t: 'Catalyst', d: `${SENT.gateDetail} catalyst` }, { st: 'ok', t: 'Trend', d: 'fine' }],
        POSITION: [{ st: 'ok', t: 'Max loss', d: `Max loss $${SENT.maxLoss} of equity $${SENT.equity}` }, { st: 'warn', t: 'Strike distance', d: 'near' }],
        ACCOUNT: [{ st: 'warn', t: 'Risk utilization', d: `${SENT.account} ${SENT.gateDetail}` }, { st: 'ok', t: 'Revenge-trading check', d: SENT.revenge }],
        CONSENSUS: [{ st: 'ok', t: 'Council thesis', d: 'BULLISH (strength 52)' }] } },
    proposedTrade: { strategy: 'PUT CREDIT SPREAD', expiration: '2099-01-03', dte: 2, shortStrike: 495, longStrike: 494, width: 1, qty: SENT.qty, credit: 0.2, creditBasis: 'bid/ask (sell at bid, buy at ask)', naturalCredit: 0.18,
      maxProfit: SENT.maxProfit, maxLoss: SENT.maxLoss, riskReward: 4, breakeven: 494.8, greeks: [{ side: 'short', type: 'put', strike: 495, greeks: { delta: -0.12 } }], legs: [{ side: 'short', type: 'put', strike: 495 }],
      sides: [{ kind: 'put', shortStrike: 495, longStrike: 494, shortDelta: 0.12, distanceFromSpy: 5.25, expectedMove: 4.8, expectedMoveBasis: 'weekly ATM expected move (2099-01-03) scaled by time', expectedMoveRelation: 'OUTSIDE EXPECTED MOVE' }],
      entryTimestamp: '2099-01-01T15:10:10.000Z', spyAtEntry: 500.25, paperTradeId: SENT.paperId },
  };
  return { id: SENT.recordId, schema: 2, t: 4070908210000, mode: 'LIVE', source: 'scheduled', status: 'OPEN', decision, hash: SENT.hash, hash_version: 'fnv1a32x2-canonical-json-v1', corrections: [], outcome: { checkpoints: {}, final: { status: 'PENDING' } } };
}
// Apply a mutation to a fresh record and return it.
export function mutated(fn) { const r = makeRecord(); fn(r, r.decision); return r; }
// Every string in a value (for "sentinel never appears" checks).
export function allStrings(v, out = []) { if (typeof v === 'string') out.push(v); else if (Array.isArray(v)) v.forEach(x => allStrings(x, out)); else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => { out.push(k); allStrings(x, out); }); return out; }
