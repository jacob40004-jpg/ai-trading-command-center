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

// ---------------------------------------------------------------------------------------------------------------------
// Decision Record schema v3 (TCC BUILD v30, Trade Gate v3). Everything below is ADDITIVE: the schema-2 constants above are
// unchanged, and schema-2 records keep producing exactly the same schema_version-2 snapshot.
export const SOURCE_DECISION_SCHEMAS = deepFreeze([2, 3]);    // anything else fails closed
export const SCHEMA_VERSION_V3 = 3;                            // outbound snapshot version produced from a v3 Decision Record
export const POLICY_VERSION_V3 = 'tcc-muse-sanitization-2';
export const SOURCE_HASH_VERSION = 'fnv1a32x2-canonical-json-v1';   // the OS's Decision Record integrity algorithm (verified for v3)
// The deterministic hard-rule set the v30 Trade Gate evaluates. A record from any other rule id/version fails closed.
export const HARD_RULES_ID = 'tcc-new-proposal-hard-rules';
export const HARD_RULES_VERSION = 1;
// [rule id, source operator, source threshold, source unit, outbound threshold, outbound unit]. Order is the gate's fixed order.
export const HARD_RULES_TABLE = deepFreeze([
  ['HR-BOOK-RISK', '<=', 1000, 'basis points of current account equity', 10, 'PERCENT_OF_EQUITY'],
  ['HR-MIN-DTE', '>=', 5, 'calendar days', 5, 'CALENDAR_DAYS'],
  ['HR-MIN-CREDIT', '>=', 25, 'cents per share', 25, 'CENTS_PER_SHARE'],
  ['HR-MAX-QTY', '<=', 3, 'contracts', 3, 'CONTRACTS'],
]);
export const ENUMS_V3 = deepFreeze({
  gateStatus: [...ENUMS.gateStatus, 'NO TRADE — HARD RULE FAILED'],
  expectedMoveBasis: ['ATM_STRADDLE_MID', 'ATM_IV', 'UNAVAILABLE'],
  hardRuleId: HARD_RULES_TABLE.map(r => r[0]),
  hardRuleResult: ['PASS', 'FAIL', 'INVALID_INPUT', 'NOT_APPLICABLE'],
  hardRuleOperator: ['<=', '>='],
  hardRuleUnit: HARD_RULES_TABLE.map(r => r[5]),
  // generated from result + operator only; the record's own reason text is NEVER read (it can carry account values)
  hardRuleReason: ['WITHIN_LIMIT', 'ABOVE_LIMIT', 'MEETS_MINIMUM', 'BELOW_MINIMUM', 'INVALID_INPUT', 'NOT_APPLICABLE'],
  bookRiskStatus: ['VALID', 'UNKNOWN', 'INVALID'],
  context: ['LIVE', 'PAPER'],
});
// Paths at which v3 account-dollar / identity keys (the vocabulary lives in detect.js, V3_SENSITIVE_KEYS) may legitimately exist.
// The builder never reads any of them; the same key anywhere else -> the whole record is refused (fail closed).
export const V3_SENSITIVE_APPROVED_PATHS = deepFreeze([
  '$.decision.tradeGate.bookRisk.equity_cents', '$.decision.tradeGate.bookRisk.max_loss_cents', '$.decision.tradeGate.bookRisk.side_exposure_cents',
  '$.decision.tradeGate.bookRisk.condors[].max_loss_cents',
  '$.decision.tradeGate.hardRules.inputs.book.equity_cents', '$.decision.tradeGate.hardRules.inputs.book.max_loss_cents',
  '$.decision.tradeGate.hardRules.inputs.book.side_exposure_cents', '$.decision.tradeGate.hardRules.inputs.book.condors[].max_loss_cents',
  '$.decision.tradeGate.hardRules.results[].observed.equity_cents', '$.decision.tradeGate.hardRules.results[].observed.existing_max_loss_cents',
  '$.decision.tradeGate.hardRules.results[].observed.proposed_max_loss_cents', '$.decision.tradeGate.hardRules.results[].observed.total_max_loss_cents',
  '$.decision.luna.equity', '$.decision.luna.openMaxLoss', '$.decision.luna.openPL', '$.decision.luna.proposedSize', '$.decision.luna.positionRisk.maxLoss',
  '$.decision.luna.bookRisk.equity_cents', '$.decision.luna.bookRisk.max_loss_cents', '$.decision.luna.bookRisk.side_exposure_cents',
  '$.decision.luna.bookRisk.condors[].max_loss_cents',
  '$.decision.proposedTrade.maxLoss', '$.decision.proposedTrade.maxProfit',
]);
export const HARD_RULES_HASH = 'hr1-faf7b17c8eb5788d';       // exact rule-set fingerprint of the v30 Trade Gate (pinned: any other set fails closed)
