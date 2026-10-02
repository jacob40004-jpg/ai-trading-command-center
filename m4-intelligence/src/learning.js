import { clamp, round } from "./util.js";

export function proposeAgentWeights(calibrationByAgent, { minN = 30, maxStepPct = 5, currentWeights = {} } = {}) {
  const result = {};
  for (const [agent, report] of Object.entries(calibrationByAgent ?? {})) {
    const current = Number.isFinite(currentWeights[agent]) ? currentWeights[agent] : 1;
    if (!report || report.n < minN || report.mean_brier == null) {
      result[agent] = { current_weight: current, proposed_weight: current, eligible: false, reason: "insufficient_sample" };
      continue;
    }
    const skill = clamp(1 - report.mean_brier / 0.25, -1, 1);
    const shrink = report.n / (report.n + 50);
    const target = clamp(1 + 0.5 * skill * shrink, 0.75, 1.25);
    const maxStep = current * (maxStepPct / 100);
    const proposed = clamp(target, current - maxStep, current + maxStep);
    result[agent] = {
      current_weight: round(current, 6),
      target_weight: round(target, 6),
      proposed_weight: round(proposed, 6),
      eligible: true,
      auto_apply: false,
      reason: "proposal_only_requires_review"
    };
  }
  return result;
}
