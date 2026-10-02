import { detectRegime } from "./regime.js";
import { disagreementReport } from "./disagreement.js";
import { evaluateMicrostructure } from "./microstructure.js";
import { stressPortfolio } from "./stress.js";
import { dedupeEvents } from "./events.js";
import { sentinelCheck } from "./sentinel.js";
import { calibrationByAgent } from "./calibration.js";
import { proposeAgentWeights } from "./learning.js";
import { sourceReputation } from "./sources.js";
import { researchReadiness } from "./trade-metrics.js";

export function runResearchCycle(input) {
  if (!input || typeof input !== "object") throw new TypeError("input must be an object");
  const events = dedupeEvents(input.events ?? []);
  const regime = detectRegime(input.observation ?? {}, { previous: input.previous_observation ?? null, events, now: input.now ?? null });
  const disagreement = disagreementReport(input.forecasts ?? []);
  const microstructure = input.quote ? evaluateMicrostructure(input.quote, input.policy ?? {}) : null;
  const stress = input.portfolio && input.stress_scenarios?.length ? stressPortfolio(input.portfolio, input.stress_scenarios) : [];
  const calibration = calibrationByAgent(input.forecast_history ?? []);
  const weightProposals = proposeAgentWeights(calibration, {
    minN: input.policy?.minForecastsForCalibration ?? 30,
    maxStepPct: input.policy?.maxWeightStepPct ?? 5,
    currentWeights: input.current_agent_weights ?? {}
  });
  const sourceScores = sourceReputation(input.source_history ?? [], { minSamplesForInfluence: input.policy?.minSourceSamplesForInfluence ?? 20 });
  const readiness = researchReadiness(input.trade_history ?? [], {
    minTrades: input.policy?.minTradesForResearchReadiness ?? 100,
    minTradesPerRegime: input.policy?.minTradesPerRegime ?? 30,
    minProfitFactor: input.policy?.minProfitFactor ?? 1.1
  });
  const sentinel = sentinelCheck({
    ...(input.health ?? {}),
    event_risk: regime.event_risk,
    disagreement_level: disagreement.level,
    quote_age_ms: input.quote?.quote_age_ms
  }, input.policy ?? {});

  return {
    version: "m4-foundation-0.1",
    mode: "SHADOW_RESEARCH_ONLY",
    regime,
    disagreement,
    microstructure,
    stress,
    calibration,
    agent_weight_proposals: weightProposals,
    source_reputation: sourceScores,
    research_readiness: readiness,
    sentinel,
    authority: {
      can_place_orders: false,
      can_modify_orders: false,
      can_override_trade_gate: false,
      can_auto_apply_agent_weights: false,
      profitability_guaranteed: false
    }
  };
}
