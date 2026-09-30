// Fixed vocabulary and limits for the sanitized TCC snapshot (schema version 2).
// Everything the outbound snapshot may contain is named here or in schema.js. Nothing else can get out.
// Every exported constant is deeply frozen: in-process code cannot widen an allowlist at runtime.
export function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; }

export const SCHEMA = 'TCC_MUSE_SNAPSHOT';
export const SCHEMA_VERSION = 2;                        // v1 = the synthetic fixture schema used by the M2 adapter
export const DATA_ORIGIN = 'TCC_LOCAL_SANITIZED';
export const POLICY_VERSION = 'tcc-muse-sanitization-1';
export const GENERATOR_VERSION = 'tcc-snapshot-m3a-0.1.0';
export const SOURCE_DECISION_SCHEMA = 2;                // the OS's Decision Record schema number this generator understands
export const REQUEST_DEFAULT = deepFreeze({ mode: 'ADVERSARIAL', prompt_version: 'muse-m2-adversarial-v1' });

// Hard limits on the OUTPUT. Exceeding any of them fails the whole generation closed (nothing is truncated silently).
export const LIMITS = deepFreeze({ maxBytes: 32000, maxNodes: 1000, maxDepth: 7, maxString: 240, maxArray: 40 });

export const ENUMS = deepFreeze({
  direction: ['BULLISH', 'BEARISH', 'NEUTRAL'],
  agentStatus: ['ACTIVE', 'PARTIAL', 'DATA UNAVAILABLE'],
  impact: ['HIGH', 'MEDIUM', 'LOW'],
  quoteSession: ['REGULAR', 'EXTENDED'],
  freshness: ['FRESH', 'STALE', 'UNKNOWN', 'OUTSIDE_SESSION'],
  inputStatus: ['FRESH', 'STALE', 'UNKNOWN', 'OUTSIDE_SESSION', 'NO_THRESHOLD', 'DATA_DATE', 'SNAPSHOT'],
  snapshotAgeStatus: ['FRESH', 'STALE', 'UNKNOWN'],
  quoteStatus: ['VALID', 'STALE', 'UNKNOWN', 'OUTSIDE_SESSION', 'EXTENDED_HOURS'],
  riskLevel: ['LOW', 'MODERATE', 'ELEVATED', 'CRITICAL', 'UNKNOWN'],
  veto: ['YES', 'NO'],
  gateDecision: ['PASS', 'REJECT'],
  gateStatus: ['CLEAR — ALL CHECKS PASS', 'REVIEW REQUIRED', 'NO TRADE — CONDITIONS CONFLICT'],
  checkStatus: ['ok', 'warn', 'bad'],
  band: ['Signals balanced', 'Mostly balanced', 'Leaning, not decided', 'Strong agreement', 'Mixed evidence', 'Weak / contested'],
  evidenceCategory: ['DATA', 'ANALYSIS'],
  legKind: ['call', 'put'],
  lean: ['UPSIDE', 'DOWNSIDE'],
  strategy: ['IRON CONDOR', 'CALL CREDIT SPREAD', 'PUT CREDIT SPREAD'],
  creditBasis: ['paper fill (sell at bid, buy at ask)', 'bid/ask (sell at bid, buy at ask)', 'mid'],
  expectedMoveRelation: ['OUTSIDE EXPECTED MOVE', 'NEAR EXPECTED MOVE', 'INSIDE EXPECTED MOVE', 'UNKNOWN'],
  expectedMoveBasis: ['SHORT_LEG_IV', 'WEEKLY_ATM_SCALED', 'UNAVAILABLE'],
  agentLabel: ['ASTRA', 'LYRA', 'ATLAS', 'NYX', 'LUNA'],
});
// Regime and similar labels: short upper-case vocabulary, never free text.
export const LABEL_RE = /^[A-Z][A-Z \/\-]{1,31}$/;       // upper-case words only: no digits, so no number can hide in a label

// Source agent ids (as stored in a Decision Record's council evidence) -> outbound agent labels.
export const AGENT_LABEL_FROM_SOURCE = deepFreeze({ scout: 'ASTRA', options: 'LYRA', macro: 'ATLAS', skeptic: 'NYX', watcher: 'LUNA' });

// Per-agent data-freshness inputs that may be reported. Only these names are ever read; unknown source keys are never iterated.
// [source input name, outbound input name]. LUNA's two inputs are renamed so no outbound key carries account vocabulary.
export const FRESHNESS_INPUTS = deepFreeze({
  astra: [['spy_quote', 'spy_quote'], ['intraday_bars_last_complete', 'intraday_bars_last_complete'], ['daily_bars_loaded', 'daily_bars_loaded'], ['rsp_quote', 'rsp_quote'], ['tradingview_ratings', 'tradingview_ratings'], ['twelvedata_supertrend', 'twelvedata_supertrend']],
  lyra: [['options_chain', 'options_chain']],
  atlas: [['macro_loaded', 'macro_loaded'], ['ten_year_series_date', 'ten_year_series_date'], ['wti_series_date', 'wti_series_date'], ['uup_quote', 'uup_quote'], ['uso_quote', 'uso_quote'], ['event_calendar', 'event_calendar']],
  nyx: [['spy_quote', 'spy_quote'], ['vix', 'vix'], ['daily_bars_loaded', 'daily_bars_loaded'], ['intraday_bars_last_complete', 'intraday_bars_last_complete'], ['options_chain', 'options_chain'], ['tradingview_ratings', 'tradingview_ratings'], ['twelvedata_bands', 'twelvedata_bands'], ['event_calendar', 'event_calendar']],
  sol: [['synthesis', 'synthesis']],                 // the learning-weights update time is deliberately not reported (internal tuning state)
  luna: [['account_positions', 'portfolio_snapshot'], ['realized_pl_history', 'outcome_history']],
});

// Trade Gate check vocabulary: the OS's own fixed titles per group. Detail text ("d") is NEVER read.
// The revenge-trading check is deliberately absent: it describes the user's own recent trading behaviour.
export const GATE_GROUPS = deepFreeze({
  MARKET: { out: 'market', titles: ['Catalyst', 'Structure', 'Trend', 'Volatility'] },
  POSITION: { out: 'structure', titles: ['Expiration', 'Max loss', 'Risk', 'Strike distance'] },
  ACCOUNT: { out: 'risk_budget', titles: ['Buying power', 'Concentration', 'Risk utilization'] },
  CONSENSUS: { out: 'consensus', titles: ['Council thesis', 'Skeptic'] },
});
