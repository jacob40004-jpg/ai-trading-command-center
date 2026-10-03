import { buildCalibrationFeedback } from "./calibration-feedback.js";
import { ELIGIBLE_DIRECTIONAL_AGENTS } from "./agent-probability.js";
import { proposeAgentWeights } from "./learning.js";
import { readLedger } from "./history.js";
import { scoreBinaryForecast } from "./forecast.js";
import { round } from "./util.js";

export const SHADOW_WEIGHTING_VERSION = "m4-shadow-weighting-1";

function iso(value, name) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw new TypeError(`${name} must be a valid timestamp`);
  return d.toISOString();
}

function positiveInt(value, name) {
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer`);
  return value;
}

function pct(value, name) {
  if (!Number.isFinite(value) || value <= 0 || value > 100) throw new RangeError(`${name} must be > 0 and <= 100`);
  return value;
}

function validatedCurrentWeights(currentWeights = {}) {
  const out = {};
  for (const agent of ELIGIBLE_DIRECTIONAL_AGENTS) {
    const value = currentWeights[agent] == null ? 1 : Number(currentWeights[agent]);
    if (!Number.isFinite(value) || value <= 0) throw new RangeError(`currentWeights.${agent} must be > 0`);
    out[agent] = value;
  }
  return out;
}

function normalize(weights, agents = ELIGIBLE_DIRECTIONAL_AGENTS) {
  const total = agents.reduce((sum, agent) => sum + Number(weights[agent] ?? 0), 0);
  if (!(total > 0)) throw new Error("M4_SHADOW_WEIGHTING_REFUSED: non-positive weight total");
  const out = {};
  let used = 0;
  agents.forEach((agent, idx) => {
    if (idx === agents.length - 1) out[agent] = round(1 - used, 8);
    else {
      out[agent] = round(Number(weights[agent] ?? 0) / total, 8);
      used += out[agent];
    }
  });
  return out;
}

function proposalFromFeedback(feedback, { currentWeights, minForecastsForProposal, maxStepPct }) {
  const calibration = Object.fromEntries(ELIGIBLE_DIRECTIONAL_AGENTS.map((agent) => {
    const p = feedback.agents?.[agent]?.probability_metrics ?? {};
    return [agent, { n: p.n ?? 0, mean_brier: p.mean_brier ?? null }];
  }));
  const raw = proposeAgentWeights(calibration, {
    minN: minForecastsForProposal,
    maxStepPct,
    currentWeights
  });
  const proposedMultipliers = Object.fromEntries(ELIGIBLE_DIRECTIONAL_AGENTS.map((agent) => [agent, raw[agent]?.proposed_weight ?? currentWeights[agent]]));
  const eligible = ELIGIBLE_DIRECTIONAL_AGENTS.filter((agent) => raw[agent]?.eligible === true);
  return {
    status: eligible.length === ELIGIBLE_DIRECTIONAL_AGENTS.length ? "SHADOW_PROPOSAL" : "ABSTAIN",
    reason: eligible.length === ELIGIBLE_DIRECTIONAL_AGENTS.length ? null : "INSUFFICIENT_WEIGHT_HISTORY",
    min_forecasts_for_proposal: minForecastsForProposal,
    max_step_pct: maxStepPct,
    eligible_agents: eligible,
    ineligible_agents: ELIGIBLE_DIRECTIONAL_AGENTS.filter((agent) => !eligible.includes(agent)),
    current_multipliers: Object.fromEntries(ELIGIBLE_DIRECTIONAL_AGENTS.map((agent) => [agent, round(currentWeights[agent], 6)])),
    proposed_multipliers: proposedMultipliers,
    current_shares: normalize(currentWeights),
    proposed_shares: normalize(proposedMultipliers),
    by_agent: raw,
    auto_apply: false
  };
}

function eventKey(payload) {
  const f = payload.forecast;
  return [
    payload.record_id,
    f?.target,
    f?.horizon,
    f?.symbol,
    f?.reference_price,
    f?.resolve_at
  ].join("|");
}

function resolvedEmpiricalEvents(dir, asOf) {
  const cutoff = new Date(asOf).getTime();
  const outcomes = new Map(readLedger(dir, "forecast-outcomes")
    .map((entry) => entry.payload)
    .filter((o) => new Date(iso(o.resolved_at, "forecast outcome resolved_at")).getTime() <= cutoff)
    .map((o) => [o.forecast_id, o]));
  const groups = new Map();

  for (const entry of readLedger(dir, "forecasts")) {
    const payload = entry.payload;
    const forecast = payload.forecast;
    const outcome = outcomes.get(payload.forecast_id);
    if (!outcome || forecast?.provenance !== "EMPIRICAL_AGENT_CALIBRATION_V1") continue;
    if (!ELIGIBLE_DIRECTIONAL_AGENTS.includes(forecast.agent)) continue;
    const resolvedAt = iso(outcome.resolved_at, "forecast outcome resolved_at");
    const key = eventKey(payload);
    if (!groups.has(key)) groups.set(key, { key, resolved_at: resolvedAt, outcome: outcome.outcome, rows: [] });
    const group = groups.get(key);
    if (group.resolved_at !== resolvedAt || group.outcome !== outcome.outcome) {
      throw new Error(`M4_SHADOW_WEIGHTING_INTEGRITY_ERROR: inconsistent event outcome for ${key}`);
    }
    if (group.rows.some((row) => row.forecast.agent === forecast.agent)) {
      throw new Error(`M4_SHADOW_WEIGHTING_INTEGRITY_ERROR: duplicate agent forecast for ${key}`);
    }
    group.rows.push({ forecast_id: payload.forecast_id, forecast, outcome: outcome.outcome });
  }

  return [...groups.values()].sort((a, b) => new Date(a.resolved_at) - new Date(b.resolved_at) || a.key.localeCompare(b.key));
}

function weightedProbability(rows, weights) {
  const total = rows.reduce((sum, row) => sum + Number(weights[row.forecast.agent] ?? 0), 0);
  if (!(total > 0)) throw new Error("M4_SHADOW_WEIGHTING_REFUSED: no positive weights for event");
  return round(rows.reduce((sum, row) => sum + Number(weights[row.forecast.agent] ?? 0) * row.forecast.probability, 0) / total, 8);
}

function aggregate(scores) {
  if (!scores.length) return { n: 0, mean_brier: null, mean_log_loss: null, directional_accuracy: null };
  return {
    n: scores.length,
    mean_brier: round(scores.reduce((s, x) => s + x.brier, 0) / scores.length, 8),
    mean_log_loss: round(scores.reduce((s, x) => s + x.log_loss, 0) / scores.length, 8),
    directional_accuracy: round(scores.reduce((s, x) => s + Number(x.correct_side), 0) / scores.length, 6)
  };
}

export function walkForwardShadowWeightEvaluation(dir, {
  as_of = new Date().toISOString(),
  currentWeights = {},
  minForecastsForProposal = 30,
  maxStepPct = 5,
  minEvaluationRecords = 20
} = {}) {
  const asOf = iso(as_of, "as_of");
  const current = validatedCurrentWeights(currentWeights);
  positiveInt(minForecastsForProposal, "minForecastsForProposal");
  positiveInt(minEvaluationRecords, "minEvaluationRecords");
  pct(maxStepPct, "maxStepPct");
  const events = resolvedEmpiricalEvents(dir, asOf);
  const equalScores = [];
  const currentScores = [];
  const shadowScores = [];
  let skippedInsufficientAgents = 0;
  let skippedInsufficientHistory = 0;

  for (const event of events) {
    if (event.rows.length < 2) { skippedInsufficientAgents += 1; continue; }
    const cutoffMs = new Date(event.resolved_at).getTime() - 1;
    const feedback = buildCalibrationFeedback(dir, {
      as_of: new Date(cutoffMs).toISOString(),
      minProbabilitySamples: minForecastsForProposal
    });
    const proposal = proposalFromFeedback(feedback, { currentWeights: current, minForecastsForProposal, maxStepPct });
    const agents = event.rows.map((row) => row.forecast.agent);
    if (agents.some((agent) => proposal.by_agent[agent]?.eligible !== true)) {
      skippedInsufficientHistory += 1;
      continue;
    }

    const equal = Object.fromEntries(ELIGIBLE_DIRECTIONAL_AGENTS.map((agent) => [agent, 1]));
    const equalP = weightedProbability(event.rows, equal);
    const currentP = weightedProbability(event.rows, current);
    const proposedP = weightedProbability(event.rows, proposal.proposed_multipliers);
    equalScores.push(scoreBinaryForecast({ agent: "SHADOW_EQUAL", target: "ENSEMBLE_EVENT", horizon: "WALK_FORWARD", probability: equalP }, event.outcome));
    currentScores.push(scoreBinaryForecast({ agent: "SHADOW_CURRENT", target: "ENSEMBLE_EVENT", horizon: "WALK_FORWARD", probability: currentP }, event.outcome));
    shadowScores.push(scoreBinaryForecast({ agent: "SHADOW_PROPOSED", target: "ENSEMBLE_EVENT", horizon: "WALK_FORWARD", probability: proposedP }, event.outcome));
  }

  const equal = aggregate(equalScores);
  const currentReport = aggregate(currentScores);
  const shadow = aggregate(shadowScores);
  const measured = shadow.n >= minEvaluationRecords;
  return {
    status: measured ? "MEASURED" : "ABSTAIN",
    reason: measured ? null : "INSUFFICIENT_OUT_OF_SAMPLE_HISTORY",
    method: "strict_pre_resolution_walk_forward_v1",
    min_evaluation_records: minEvaluationRecords,
    total_resolved_events: events.length,
    evaluated_events: shadow.n,
    skipped: {
      insufficient_agents: skippedInsufficientAgents,
      insufficient_prior_weight_history: skippedInsufficientHistory
    },
    equal,
    current: currentReport,
    shadow,
    delta_vs_equal: {
      brier_improvement: shadow.mean_brier == null ? null : round(equal.mean_brier - shadow.mean_brier, 8),
      log_loss_improvement: shadow.mean_log_loss == null ? null : round(equal.mean_log_loss - shadow.mean_log_loss, 8)
    },
    delta_vs_current: {
      brier_improvement: shadow.mean_brier == null ? null : round(currentReport.mean_brier - shadow.mean_brier, 8),
      log_loss_improvement: shadow.mean_log_loss == null ? null : round(currentReport.mean_log_loss - shadow.mean_log_loss, 8)
    }
  };
}

export function buildShadowWeighting(dir, {
  as_of = new Date().toISOString(),
  currentWeights = {},
  minForecastsForProposal = 30,
  maxStepPct = 5,
  minEvaluationRecords = 20
} = {}) {
  const asOf = iso(as_of, "as_of");
  const current = validatedCurrentWeights(currentWeights);
  positiveInt(minForecastsForProposal, "minForecastsForProposal");
  positiveInt(minEvaluationRecords, "minEvaluationRecords");
  pct(maxStepPct, "maxStepPct");
  const feedback = buildCalibrationFeedback(dir, {
    as_of: asOf,
    minProbabilitySamples: minForecastsForProposal
  });
  const proposal = proposalFromFeedback(feedback, { currentWeights: current, minForecastsForProposal, maxStepPct });
  const evaluation = walkForwardShadowWeightEvaluation(dir, {
    as_of: asOf,
    currentWeights: current,
    minForecastsForProposal,
    maxStepPct,
    minEvaluationRecords
  });
  return {
    version: SHADOW_WEIGHTING_VERSION,
    as_of: asOf,
    source_calibration_version: feedback.version,
    proposal,
    walk_forward_evaluation: evaluation,
    authority: {
      mode: "SHADOW_RESEARCH_ONLY",
      can_modify_agent_weights: false,
      can_auto_apply_agent_weights: false,
      can_override_trade_gate: false,
      can_authorize_execution: false,
      can_place_orders: false
    }
  };
}
