import { clamp, round } from "./util.js";

export function sourceReputation(observations, { priorAlpha = 2, priorBeta = 2, minSamplesForInfluence = 20 } = {}) {
  if (!Array.isArray(observations)) throw new TypeError("observations must be an array");
  const groups = new Map();
  for (const o of observations) {
    if (typeof o.source !== "string" || !o.source) throw new TypeError("source is required");
    if (![0, 1, false, true].includes(o.success)) throw new TypeError("success must be binary");
    if (!groups.has(o.source)) groups.set(o.source, []);
    groups.get(o.source).push(Number(o.success));
  }
  const out = {};
  for (const [source, ys] of groups) {
    const wins = ys.reduce((a, b) => a + b, 0);
    const losses = ys.length - wins;
    const posterior = (priorAlpha + wins) / (priorAlpha + priorBeta + ys.length);
    const influence = ys.length >= minSamplesForInfluence ? clamp((posterior - 0.5) * 2, -1, 1) : 0;
    out[source] = {
      n: ys.length,
      successes: wins,
      posterior_success_rate: round(posterior, 6),
      influence_eligible: ys.length >= minSamplesForInfluence,
      suggested_influence: round(influence, 6)
    };
  }
  return out;
}
