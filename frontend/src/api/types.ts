// Response types for the TCC backend API (mirror backend Pydantic models / route payloads).
// Decimal values from the risk engine are serialized as strings.

export type DataQuality = "realtime" | "delayed" | "end_of_day" | "computed";

export interface Provenance {
  source: string;
  fetched_at: string;
  as_of: string | null;
  quality: DataQuality;
  delay_seconds: number | null;
  notes: string | null;
}

export interface Quote {
  symbol: string;
  instrument_type: "index" | "etf" | "equity" | "option";
  last: number | null;
  bid: number | null;
  ask: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  prev_close: number | null;
  change: number | null;
  change_pct: number | null;
  volume: number | null;
  iv30: number | null;
  last_trade_at: string | null;
  provenance: Provenance;
}

export interface Bar {
  ts: string;
  open: number | null;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

export interface BarsResponse {
  symbol: string;
  timeframe: "1d" | "1m";
  source: string | null;
  quality: DataQuality;
  bars: Bar[];
}

export interface OptionSide {
  occ_symbol: string;
  bid: number | null;
  ask: number | null;
  mid: number | null;
  last: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  open_interest: number | null;
  volume: number | null;
}

export interface ChainRow {
  strike: string;
  call: OptionSide | null;
  put: OptionSide | null;
}

export interface ExpiryMetrics {
  expiration: string;
  days_to_expiry: number;
  atm_strike: number;
  atm_call_mid: number | null;
  atm_put_mid: number | null;
  atm_iv: number | null;
  expected_move_straddle: number | null;
  expected_move_iv_1sd: number | null;
  skew_25d: number | null;
  put_call_oi_ratio: number | null;
  put_call_volume_ratio: number | null;
  total_call_oi: number;
  total_put_oi: number;
}

export interface ChainResponse {
  underlying: string;
  underlying_price: number;
  snapshot_id: string;
  expiration: string;
  expirations: string[];
  provenance: Provenance;
  metrics: ExpiryMetrics | null;
  metrics_note: string;
  rows: ChainRow[];
}

export interface TermStructureResponse {
  underlying: string;
  underlying_price: number;
  snapshot_id: string;
  provenance: Provenance;
  expiries: ExpiryMetrics[];
}

export interface EconomicEvent {
  event_type: string;
  name: string;
  scheduled_at: string;
  importance: "low" | "medium" | "high";
  source: string;
}

export interface EventsResponse {
  events: (EconomicEvent & {
    country: string | null;
    category: string | null;
    consensus: number | null;
    prior: number | null;
    actual: number | null;
    unit: string | null;
  })[];
  coverage: Record<
    string,
    { covered: boolean; sources: { source: string; covered_through: string; refreshed_at: string; stale: boolean }[] }
  >;
  missing_coverage: string[];
  max_coverage_age_hours: number;
}

export interface YieldSeries {
  series_id: string;
  title: string;
  units: string;
  source: string | null;
  quality: DataQuality;
  points: { date: string; value: number }[];
}

export interface JobStatus {
  name: string;
  source: string;
  interval_seconds: number;
  runs: number;
  failures: number;
  last_run_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  last_detail: string | null;
  healthy: boolean;
}

export interface SystemStatus {
  version: string;
  time: string;
  bind: { host: string; port: number };
  ingestion: JobStatus[];
  calendar_coverage: { event_type: string; source: string; covered_through: string; refreshed_at: string }[];
  account_profile: { profile_id: string; environment: AccountEnvironment; display_name: string };
  autonomy_stage: string;
  bridge_enabled: boolean;
  broker: {
    mode: "read_only";
    execution: string;
    configured: boolean;
    connected: boolean;
    server: string;
    error: string | null;
    allowed_tools: string[];
    blocked_tools: { tool: string; reason: string }[];
  };
  account_source: string;
  risk_policy: { policy_id: string; version: number; fingerprint: string };
  data_sources: { id: string; provides: string; quality?: string; key_required: boolean; configured?: boolean }[];
}

export type AccountEnvironment = "development" | "paper" | "live";

export type StrategyType =
  | "put_credit_spread"
  | "call_credit_spread"
  | "iron_condor"
  | "put_debit_spread"
  | "call_debit_spread";

export interface EventBlackoutRule {
  event_types: string[];
  minutes_before: number;
  minutes_after: number;
  block_if_before_expiration: boolean;
}

export interface RiskPolicy {
  policy_id: string;
  version: number;
  description: string;
  proposals_enabled: boolean;
  allowed_underlyings: string[];
  allowed_strategies: StrategyType[];
  max_risk_per_trade_pct: string;
  max_daily_loss_pct: string;
  daily_budget_includes_new_trade: boolean;
  max_open_positions: number;
  no_averaging_down: boolean;
  underlying_groups: string[][];
  revenge_trading: { enabled: boolean; cooldown_minutes_after_loss: number; max_consecutive_losses_per_day: number };
  event_blackouts: EventBlackoutRule[];
  market_data: { max_snapshot_age_seconds: number; allow_delayed_data: boolean };
  calendar: { require_coverage: boolean; max_coverage_age_hours: number };
  account: { max_snapshot_age_seconds: number; allow_development_profile: boolean };
}

export interface AccountProfile {
  profile_id: string;
  display_name: string;
  environment: AccountEnvironment;
  kind: "static" | "broker_snapshot";
  broker: string | null;
  accepts_bridge_sources: string[];
  expected_account_last4: string | null;
}

export interface AccountResponse {
  profile: AccountProfile;
  account: {
    profile_id: string;
    environment: AccountEnvironment;
    snapshot_as_of: string | null;
    as_of: string;
    source: string;
    equity: string;
    realized_pnl_today: string;
    unrealized_pnl_today: string;
    open_positions: unknown[];
    closed_trades_today: unknown[];
  };
  is_live_account: boolean;
  note: string;
}

export interface OptionLeg {
  side: "buy" | "sell";
  right: "call" | "put";
  strike: string;
  expiration: string;
}

export interface StrategyStructure {
  underlying: string;
  strategy_type: StrategyType;
  legs: OptionLeg[];
  quantity: number;
  limit_price: string;
}

export interface ProposalInput {
  structure: StrategyStructure;
  rationale: string;
  origin_detail?: string | null;
  chain_snapshot_id?: string | null;
}

export type RuleOutcome = "pass" | "warn" | "fail" | "skipped";

export interface RuleResult {
  rule_id: string;
  outcome: RuleOutcome;
  message: string;
  observed: string | null;
  limit: string | null;
}

export interface StructureMetrics {
  strategy_type: StrategyType;
  bias: "bullish" | "bearish" | "neutral";
  price_effect: "credit" | "debit";
  expiration: string;
  width: string;
  net_price: string;
  max_loss_per_unit: string;
  max_profit_per_unit: string;
  total_max_loss: string;
  total_max_profit: string;
  breakevens: string[];
  reward_to_risk: string;
}

export interface RiskDecision {
  decision_id: string;
  proposal_id: string;
  verdict: "approved" | "rejected";
  results: RuleResult[];
  metrics: StructureMetrics | null;
  sizing: {
    max_loss_per_unit: string;
    per_trade_risk_budget: string;
    remaining_daily_budget: string;
    max_units_allowed: number;
  } | null;
  account_source: string;
  account_profile_id: string;
  account_environment: AccountEnvironment;
  policy_id: string;
  policy_version: number;
  policy_fingerprint: string;
  input_fingerprint: string;
  engine_version: string;
  evaluated_at: string;
}

export interface EvaluationResult {
  proposal: { proposal_id: string; created_at: string; origin: string; structure: StrategyStructure; rationale: string };
  decision: RiskDecision;
  account_source: string;
  chain_snapshot_id: string | null;
}

export interface DecisionLogEntry {
  decision_id: string;
  verdict: "approved" | "rejected";
  results: RuleResult[];
  metrics: StructureMetrics | null;
  account_source: string;
  policy_id: string;
  policy_version: number;
  evaluated_at: string;
  proposal_id: string;
  origin: string;
  underlying: string;
  strategy_type: StrategyType;
  structure: StrategyStructure;
  rationale: string;
}

// ------------------------------------------------------------------ journal
export interface JournalLeg {
  side: "buy" | "sell";
  right: "call" | "put";
  strike: string;
  expiration: string;
  ratio: number;
}

export interface JournalTrade {
  trade_id: string;
  profile_id: string;
  environment: AccountEnvironment;
  origin: "manual" | "broker_sync" | "shadow";
  status: "open" | "closed" | "needs_review";
  underlying: string;
  strategy_type: StrategyType | null;
  bias: string | null;
  quantity: number;
  price_effect: "credit" | "debit" | null;
  entry_price: string;
  exit_price: string | null;
  open_quantity: number | null;
  fills: { kind: "open" | "add" | "reduce" | "close"; quantity: number; price: string; at: string; order_ref: string | null; realized_pnl: string | null }[];
  opened_at: string;
  closed_at: string | null;
  max_loss: string | null;
  max_profit: string | null;
  realized_pnl: string | null;
  fees: string;
  outcome: "win" | "loss" | "scratch" | null;
  entry_reason: string;
  exit_reason: string;
  notes: string;
  tags: string[];
  risk_decision_id: string | null;
  broker_order_refs: string[];
  review_reason: string | null;
  legs: JournalLeg[];
}

export interface Stats {
  trades: number;
  wins: number;
  losses: number;
  scratches: number;
  win_rate: string | null;
  net_pnl: string;
  gross_profit: string;
  gross_loss: string;
  avg_win: string | null;
  avg_loss: string | null;
  expectancy: string | null;
  profit_factor: string | null;
  largest_win: string | null;
  largest_loss: string | null;
  max_drawdown: string;
}

export interface JournalAnalytics {
  profile_id: string;
  environment: AccountEnvironment;
  overall: Stats;
  by_strategy: Record<string, Stats>;
  by_underlying: Record<string, Stats>;
  by_dte_bucket: Record<string, Stats>;
  open_trades: number;
  open_max_loss: string | null;
  needs_review: number;
  trades_with_violations: number;
  pnl_with_violations: string;
  pnl_without_violations: string;
}

export interface Violation {
  id: number;
  trade_id: string;
  rule_id: string;
  kind: "violation" | "process" | "unverifiable";
  detector: string;
  message: string;
  observed: string | null;
  limit_value: string | null;
  detected_at: string;
  underlying: string;
  strategy_type: string | null;
  opened_at: string;
}

// ------------------------------------------------------------------ broker (bridge-synced, read-only)
export interface BrokerAccount {
  profile_id: string;
  environment?: AccountEnvironment;
  snapshot: {
    account_label: string;
    as_of: string;
    currency: string;
    equity: string;
    equity_previous_close: string | null;
    realized_pnl_today: string | null;
    realized_pnl_date: string | null;
    cash: string | null;
    buying_power: string | null;
    options_buying_power: string | null;
    source: string;
    received_at: string;
  } | null;
  today?:
    | { known: true; basis: "broker_prior_close" | "components"; day_pnl: string; start_of_day_equity: string; realized_today: string | null; open_change_today: string | null }
    | { known: false; reason: string };
  age_seconds?: number | null;
  max_age_seconds?: number;
  fresh: boolean;
  message?: string;
}

export interface BrokerPosition {
  position_id: string;
  underlying: string;
  label: string;
  strategy_type: StrategyType | null;
  bias: string;
  quantity: string;
  max_loss: string | null;
  defined_risk: boolean;
  unrealized_pnl: string | null;
  legs: { side: string; right: string | null; strike: string | null; expiration: string | null; quantity: string }[];
}

export interface BridgeStatus {
  enabled: boolean;
  schema_version: number;
  direction: string;
  operations: string[];
  counts: Record<string, number>;
  recent: {
    import_id: string;
    kind: string;
    source: string;
    profile_id: string;
    environment: string;
    captured_at: string;
    received_at: string;
    record_count: number;
    account_label: string | null;
    warnings: string[];
  }[];
}

// ------------------------------------------------------------------ options analytics v2
export type ValueKind = "vendor" | "internal" | "estimate" | "proxy";
export type MetricStatus = "ok" | "stale" | "insufficient_history" | "unavailable";
export interface Metric {
  value: number | null;
  kind: ValueKind;
  status: MetricStatus;
  source: string;
  method: string;
  as_of: string | null;
  unit: string;
  note: string | null;
  inputs: string[];
}
export interface ExpiryAnalytics {
  expiration: string;
  days: number;
  root: string;
  forward: Metric;
  atm_iv_vendor: Metric;
  atm_iv_internal: Metric;
  straddle: Metric;
  expected_move_straddle_pct: Metric;
  expected_move_1sd: Metric;
  range_1sd_low: Metric;
  range_1sd_high: Metric;
  range_16d_put_strike: Metric;
  range_16d_call_strike: Metric;
  iv_25d_put: Metric;
  iv_25d_call: Metric;
  risk_reversal_25d: Metric;
  butterfly_25d: Metric;
  skew_25d_normalized: Metric;
  forward_vol_from_previous: Metric;
  vendor_vs_internal_iv: Metric;
  vendor_time_offset_hours: Metric;
  compare_n: number;
  compare_within_1pt_pct: number | null;
}
export interface RankBlock {
  series: string;
  kind: ValueKind;
  stands_in_for: string | null;
  current: Metric;
  iv_rank: Metric;
  iv_percentile: Metric;
  observations: number;
  required: number;
  window_start: string | null;
  window_end: string | null;
  low: number | null;
  high: number | null;
}
export interface OptionsAnalyticsV2 {
  underlying: string;
  chain_snapshot_id: string;
  chain_as_of: string | null;
  chain_age_seconds: number | null;
  stale: boolean;
  spot: Metric;
  expiries: ExpiryAnalytics[];
  term_structure_slope: Metric;
  calendar_arbitrage_flags: string[];
  iv30_vendor: Metric;
  iv30_internal: Metric;
  iv30_vendor_interpolated: Metric;
  iv_rank: RankBlock[];
  vendor_term_structure: Metric[];
  hv: Record<string, Metric>;
  hv20_percentile_1y: Metric;
  iv_hv_spread: Metric;
  gex_total: Metric;
  gex_call_wall: Metric;
  gex_put_wall: Metric;
  gex_zero_gamma: Metric;
  gex_coverage_pct: Metric;
  gex_assumptions: string[];
  gex_by_strike: [number, number][];
  notes: string[];
}

// ------------------------------------------------------------------ stage B agents (advisory)
export interface AgentStatus {
  stage: string;
  llm_configured: boolean;
  disabled_reason: string | null;
  analysis_enabled: boolean;
  proposals_enabled: boolean;
  config_version: number;
  agents: Record<string, { model: string; max_output_tokens: number; enabled: boolean }>;
  execution: string;
}
export interface AgentRun {
  run_id: string;
  started_at: string;
  finished_at: string;
  mode: "analysis" | "proposal" | "explain";
  underlying: string;
  stage: string;
  status: string;
  verdict: string | null;
  decision_id: string | null;
  totals: { llm_calls: number; cache_hits: number; tokens: number; latency_ms: number; cost_usd: string | null; cost_note?: string | null; steps?: { agent: string; status: string }[] };
  summary: Record<string, unknown>;
  error: string | null;
}
export interface AgentStep {
  step_id: string;
  agent: string;
  prompt_version: string;
  model_requested: string | null;
  model_returned: string | null;
  status: string;
  reasons: string[];
  usage: Record<string, number>;
  cost_usd: string | null;
  latency_ms: number | null;
  cached_from: string | null;
}
