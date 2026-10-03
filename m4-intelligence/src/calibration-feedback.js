import { ELIGIBLE_DIRECTIONAL_AGENTS } from "./agent-probability.js";
import { calibrationReport } from "./calibration.js";
import { readLedger } from "./history.js";

export const CALIBRATION_FEEDBACK_VERSION = "m4-calibration-feedback-1";


function round(value, digits = 6) {
  const f = 10 ** digits;
  return Math.round((value + Number.EPSILON) * f) / f;
}

function iso(value, name) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw new TypeError(`${name} must be a valid timestamp`);
  return d.toISOString();
}

function requirePositiveInt(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function requireRegime(regime, recordId) {
  if (!regime || typeof regime !== "object" || Array.isArray(regime)) {
    throw new Error(`M4_CALIBRATION_FEEDBACK_INTEGRITY_ERROR: missing regime for record ${recordId}`);
  }
  for (const key of ["trend", "volatility", "event_risk"]) {
    if (typeof regime[key] !== "string" || !regime[key]) {
      throw new Error(`M4_CALIBRATION_FEEDBACK_INTEGRITY_ERROR: missing regime.${key} for record ${recordId}`);
    }
  }
  return {
    trend: regime.trend,
    volatility: regime.volatility,
    event_risk: regime.event_risk
  };
}

function expectedOutcome(signal) {
  if (signal.direction === "NEUTRAL") return null;
  const above = signal.target === "SPY_PRICE_ABOVE_REFERENCE_AT";
  const below = signal.target === "SPY_PRICE_BELOW_REFERENCE_AT";
  if (!above && !below) throw new Error(`M4_CALIBRATION_FEEDBACK_INTEGRITY_ERROR: unsupported target ${signal.target}`);
  if (signal.direction === "BULLISH") return above ? 1 : 0;
  if (signal.direction === "BEARISH") return above ? 0 : 1;
  throw new Error(`M4_CALIBRATION_FEEDBACK_INTEGRITY_ERROR: unsupported direction ${signal.direction}`);
}

function stats(samples) {
  const n = samples.length;
  const directional = samples.filter((s) => s.expected_outcome !== null);
  const correct = directional.reduce((sum, s) => sum + Number(s.outcome === s.expected_outcome), 0);
  const yes = samples.reduce((sum, s) => sum + Number(s.outcome), 0);
  return {
    n,
    event_rate: n ? round(yes / n, 6) : null,
    directional_n: directional.length,
    directional_accuracy: directional.length ? round(correct / directional.length, 6) : null
  };
}

function groupStats(samples, keyFn, minSamples) {
  const groups = new Map();
  for (const sample of samples) {
    const key = keyFn(sample);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sample);
  }
  return Object.fromEntries([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, rows]) => {
    const report = stats(rows);
    return [key, {
      ...report,
      status: report.n >= minSamples ? "MEASURED" : "ABSTAIN",
      reason: report.n >= minSamples ? null : "INSUFFICIENT_CONTEXT_HISTORY",
      min_samples: minSamples
    }];
  }));
}

export function loadAgentCalibrationSamples(dir) {
  const cycles = new Map(readLedger(dir, "cycles").map((entry) => [entry.payload.record_id, entry.payload]));
  const outcomes = new Map(readLedger(dir, "agent-signal-outcomes").map((entry) => [entry.payload.signal_id, entry.payload]));
  const samples = [];

  for (const entry of readLedger(dir, "agent-signals")) {
    const outcome = outcomes.get(entry.payload.signal_id);
    if (!outcome) continue;
    const signal = entry.payload.signal;
    const recordId = signal?.source_record_id ?? entry.payload.record_id;
    const cycle = cycles.get(recordId);
    if (!cycle) throw new Error(`M4_CALIBRATION_FEEDBACK_INTEGRITY_ERROR: missing cycle for record ${recordId}`);
    if (!signal || typeof signal !== "object") throw new Error(`M4_CALIBRATION_FEEDBACK_INTEGRITY_ERROR: invalid signal ${entry.payload.signal_id}`);
    if (!ELIGIBLE_DIRECTIONAL_AGENTS.includes(signal.agent)) continue;
    if (![0, 1].includes(outcome.outcome)) throw new Error(`M4_CALIBRATION_FEEDBACK_INTEGRITY_ERROR: non-binary outcome for signal ${entry.payload.signal_id}`);
    const resolvedAt = iso(outcome.resolved_at, "resolved_at");
    const regime = requireRegime(cycle.regime, recordId);
    samples.push({
      signal_id: entry.payload.signal_id,
      record_id: recordId,
      agent: signal.agent,
      target: signal.target,
      horizon: signal.horizon,
      direction: signal.direction,
      strength: signal.strength,
      strength_bucket: signal.strength_bucket,
      issued_at: iso(signal.issued_at, "issued_at"),
      resolved_at: resolvedAt,
      outcome: outcome.outcome,
      expected_outcome: expectedOutcome(signal),
      regime
    });
  }

  return samples.sort((a, b) => new Date(a.resolved_at) - new Date(b.resolved_at) || a.signal_id.localeCompare(b.signal_id));
}

export function buildCalibrationFeedback(dir, {
  as_of = new Date().toISOString(),
  recentWindow = 20,
  minAgentSamples = 30,
  minContextSamples = 12,
  minProbabilitySamples = 20
} = {}) {
  const asOf = iso(as_of, "as_of");
  requirePositiveInt(recentWindow, "recentWindow");
  requirePositiveInt(minAgentSamples, "minAgentSamples");
  requirePositiveInt(minContextSamples, "minContextSamples");
  requirePositiveInt(minProbabilitySamples, "minProbabilitySamples");
  const cutoff = new Date(asOf).getTime();
  const allSamples = loadAgentCalibrationSamples(dir).filter((s) => new Date(s.resolved_at).getTime() <= cutoff);
  const forecastOutcomes = new Map(readLedger(dir, "forecast-outcomes")
    .map((entry) => entry.payload)
    .filter((outcome) => new Date(iso(outcome.resolved_at, "forecast outcome resolved_at")).getTime() <= cutoff)
    .map((outcome) => [outcome.forecast_id, outcome]));
  const forecastHistory = readLedger(dir, "forecasts").flatMap((entry) => {
    const outcome = forecastOutcomes.get(entry.payload.forecast_id);
    if (!outcome) return [];
    const forecast = entry.payload.forecast;
    if (!ELIGIBLE_DIRECTIONAL_AGENTS.includes(forecast?.agent)) return [];
    if (forecast.provenance !== "EMPIRICAL_AGENT_CALIBRATION_V1") return [];
    return [{ forecast, outcome: outcome.outcome }];
  });

  const agents = {};
  for (const agent of ELIGIBLE_DIRECTIONAL_AGENTS) {
    const rows = allSamples.filter((s) => s.agent === agent);
    const recent = rows.slice(-recentWindow);
    const probabilityRows = forecastHistory.filter((r) => r.forecast.agent === agent);
    const probability = calibrationReport(probabilityRows);
    const overall = stats(rows);
    agents[agent] = {
      status: overall.n >= minAgentSamples ? "MEASURED" : "ABSTAIN",
      reason: overall.n >= minAgentSamples ? null : "INSUFFICIENT_AGENT_HISTORY",
      min_agent_samples: minAgentSamples,
      overall,
      recent: { window: recentWindow, ...stats(recent) },
      by_direction: groupStats(rows, (s) => s.direction, minContextSamples),
      by_strength_bucket: groupStats(rows, (s) => s.strength_bucket, minContextSamples),
      by_regime: groupStats(rows, (s) => `${s.regime.trend}|${s.regime.volatility}|${s.regime.event_risk}`, minContextSamples),
      by_context: groupStats(rows, (s) => `${s.direction}|${s.strength_bucket}|${s.regime.trend}|${s.regime.volatility}|${s.regime.event_risk}`, minContextSamples),
      probability_metrics: {
        status: probability.n >= minProbabilitySamples ? "MEASURED" : "ABSTAIN",
        reason: probability.n >= minProbabilitySamples ? null : "INSUFFICIENT_PROBABILITY_HISTORY",
        min_samples: minProbabilitySamples,
        ...probability
      }
    };
  }

  return {
    version: CALIBRATION_FEEDBACK_VERSION,
    as_of: asOf,
    sample_count: allSamples.length,
    dimensions: ["agent", "direction", "strength_bucket", "trend", "volatility", "event_risk"],
    agents,
    authority: {
      mode: "RESEARCH_ONLY",
      can_modify_agent_weights: false,
      can_override_trade_gate: false,
      can_authorize_execution: false
    }
  };
}
