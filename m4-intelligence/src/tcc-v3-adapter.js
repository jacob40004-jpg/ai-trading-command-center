import { preflightV3 } from "../../tcc-snapshot/src/v3.js";
import { runResearchCycle } from "./engine.js";

const ADAPTER_VERSION = "tcc-v3-m4-adapter-1";
const AGENT_KEYS = Object.freeze(["astra", "lyra", "atlas", "nyx", "sol", "luna"]);
const WEIGHT_KEY_MAP = Object.freeze({
  scout: "ASTRA",
  astra: "ASTRA",
  options: "LYRA",
  lyra: "LYRA",
  macro: "ATLAS",
  atlas: "ATLAS",
  skeptic: "NYX",
  nyx: "NYX",
  council: "SOL",
  sol: "SOL",
  watcher: "LUNA",
  luna: "LUNA"
});

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const finite = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const deepClone = (v) => JSON.parse(JSON.stringify(v));

function validateV3Record(record) {
  if (!isObj(record)) throw new TypeError("record must be an object");
  if (record.schema !== 3) throw new Error("TCC_V3_REFUSED: schema must equal 3");
  if (!isObj(record.decision)) throw new Error("TCC_V3_REFUSED: decision missing or malformed");
  const ctx = { fatal(message) { throw new Error(`TCC_V3_REFUSED: ${message}`); } };
  const safety = preflightV3(record, ctx);
  return safety;
}

function observationFromDecision(decision) {
  const market = isObj(decision?.market) ? decision.market : {};
  const context = isObj(market.context) ? market.context : {};
  return {
    vix: finite(market.vix),
    realized_vol_20d_pct: null,
    return_5d_pct: finite(context.roc5),
    breadth_pct: null
  };
}

function eventTypeFromName(name) {
  const s = String(name ?? "").toLowerCase();
  if (/non\s*farm|payroll|\bnfp\b/.test(s)) return "NFP";
  if (/\bcpi\b|consumer price/.test(s)) return "CPI";
  if (/\bpce\b|personal consumption/.test(s)) return "PCE";
  if (/fomc|federal reserve|\bfed\b/.test(s)) return "FED";
  if (/treasury|auction/.test(s)) return "TREASURY";
  if (/earnings/.test(s)) return "EARNINGS";
  return "OTHER";
}

function eventsFromDecision(decision) {
  const upcoming = decision?.atlas?.macroData?.upcoming;
  if (!Array.isArray(upcoming)) return [];
  const observedAt = text(decision?.timestamp);
  if (!observedAt) return [];
  const out = [];
  for (const raw of upcoming) {
    if (!isObj(raw)) continue;
    const title = text(raw.name);
    const scheduledAt = text(raw.at);
    const impact = text(raw.impact)?.toUpperCase();
    if (!title || !scheduledAt || !["LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(impact)) continue;
    out.push({
      type: eventTypeFromName(title),
      severity: impact,
      provider: "TCC_INTERNAL",
      observed_at: observedAt,
      scheduled_at: scheduledAt,
      title,
      confidence: 1
    });
  }
  return out;
}

function explicitProbabilityForecasts(decision) {
  const out = [];
  for (const key of AGENT_KEYS) {
    const agent = decision?.[key];
    if (!isObj(agent)) continue;
    const p = finite(agent.probability);
    const target = text(agent.forecast_target);
    const horizon = text(agent.forecast_horizon);
    if (p == null || p < 0 || p > 1 || !target || !horizon) continue;
    out.push({ agent: key.toUpperCase(), target, horizon, probability: p });
  }
  return out;
}

function currentAgentWeights(decision) {
  const raw = decision?.market?.agentWeights;
  if (!isObj(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const mapped = WEIGHT_KEY_MAP[String(key).toLowerCase()];
    const n = finite(value);
    if (mapped && n != null) out[mapped] = n;
  }
  return out;
}

function healthFromSafety(safety) {
  const book = safety?.book_risk;
  return {
    data_integrity_ok: true,
    ...(book?.status === "VALID" && finite(book.risk_pct) != null ? { book_risk_pct: book.risk_pct } : {})
  };
}

function hardRuleSummary(safety) {
  const rules = safety?.hard_rules;
  if (!rules || !Array.isArray(rules.results)) return null;
  return {
    rules_id: rules.rules_id,
    rules_version: rules.rules_version,
    rules_hash: rules.rules_hash,
    passed: rules.passed,
    results: rules.results.map((r) => ({
      rule: r.rule,
      result: r.result,
      operator: r.operator,
      threshold: r.threshold,
      unit: r.unit,
      reason_code: r.reason_code
    }))
  };
}

function availability(input) {
  return {
    observation: {
      vix: input.observation.vix == null ? "UNAVAILABLE" : "AVAILABLE",
      realized_vol_20d_pct: "UNAVAILABLE",
      return_5d_pct: input.observation.return_5d_pct == null ? "UNAVAILABLE" : "AVAILABLE",
      breadth_pct: "UNAVAILABLE"
    },
    calibrated_agent_probabilities: input.forecasts.length ? "AVAILABLE" : "UNAVAILABLE",
    option_quote_bid_ask_depth: input.quote ? "AVAILABLE" : "UNAVAILABLE",
    full_portfolio_greeks: input.portfolio ? "AVAILABLE" : "UNAVAILABLE",
    stress_scenarios: input.stress_scenarios?.length ? "AVAILABLE" : "UNAVAILABLE",
    forecast_history: input.forecast_history?.length ? "AVAILABLE" : "UNAVAILABLE",
    source_history: input.source_history?.length ? "AVAILABLE" : "UNAVAILABLE",
    trade_history: input.trade_history?.length ? "AVAILABLE" : "UNAVAILABLE"
  };
}

export function adaptDecisionRecordV3(record, options = {}) {
  const safety = validateV3Record(record);
  let previousObservation = null;
  if (options.previous_record != null) {
    validateV3Record(options.previous_record);
    previousObservation = observationFromDecision(options.previous_record.decision);
  }

  const decision = record.decision;
  const input = {
    now: text(decision.timestamp) ?? new Date(record.t).toISOString(),
    observation: observationFromDecision(decision),
    previous_observation: previousObservation,
    events: eventsFromDecision(decision),
    forecasts: explicitProbabilityForecasts(decision),
    quote: null,
    portfolio: null,
    stress_scenarios: [],
    forecast_history: Array.isArray(options.forecast_history) ? deepClone(options.forecast_history) : [],
    source_history: Array.isArray(options.source_history) ? deepClone(options.source_history) : [],
    trade_history: Array.isArray(options.trade_history) ? deepClone(options.trade_history) : [],
    current_agent_weights: currentAgentWeights(decision),
    health: healthFromSafety(safety),
    policy: isObj(options.policy) ? deepClone(options.policy) : {}
  };

  return {
    adapter_version: ADAPTER_VERSION,
    mode: "SHADOW_RESEARCH_ONLY",
    source_record: {
      record_id: text(record.id),
      schema: record.schema,
      mode: text(record.mode),
      source: text(record.source),
      decision_timestamp: text(decision.timestamp),
      integrity_verified: true,
      gate_decision: text(decision?.tradeGate?.decision),
      gate_status: text(decision?.tradeGate?.status),
      account_context: safety?.context ?? null,
      canonical_book_risk_pct: safety?.book_risk?.risk_pct ?? null,
      hard_rules: hardRuleSummary(safety)
    },
    availability: availability(input),
    input
  };
}

export function runResearchCycleFromDecisionRecordV3(record, options = {}) {
  const adapted = adaptDecisionRecordV3(record, options);
  const research = runResearchCycle(adapted.input);
  return {
    ...research,
    adapter: {
      version: adapted.adapter_version,
      source_record: adapted.source_record,
      availability: adapted.availability
    }
  };
}
