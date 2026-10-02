export const REGIMES = Object.freeze({
  TREND: ["BULL_TREND", "BEAR_TREND", "RANGE", "TRANSITION"],
  VOL: ["CALM", "NORMAL", "ELEVATED", "CRISIS"],
  EVENT_RISK: ["LOW", "MEDIUM", "HIGH"],
  LIQUIDITY: ["GOOD", "CAUTION", "POOR", "INVALID"]
});

export const SENTINEL_ACTIONS = Object.freeze([
  "OK",
  "DEGRADE",
  "HALT_NEW_TRADES",
  "KILL_SWITCH_REVIEW"
]);

export const EVIDENCE_PROVIDERS = Object.freeze([
  "TCC_INTERNAL",
  "MUSE",
  "GROK",
  "DOT",
  "NEWS",
  "MANUAL"
]);

export const DEFAULT_POLICY = Object.freeze({
  maxBookRiskPct: 10,
  maxCriticalFeedAgeSec: 120,
  maxQuoteAgeMs: 5000,
  maxDailyLossPct: 3,
  minForecastsForCalibration: 30,
  minTradesForResearchReadiness: 100,
  minTradesPerRegime: 30,
  maxWeightStepPct: 5,
  minSourceSamplesForInfluence: 20
});
