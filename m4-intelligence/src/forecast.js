import { assertFiniteNumber, clamp, round } from "./util.js";

export function validateForecast(forecast) {
  if (!forecast || typeof forecast !== "object") throw new TypeError("forecast must be an object");
  const p = assertFiniteNumber(forecast.probability, "probability");
  if (p < 0 || p > 1) throw new RangeError("probability must be between 0 and 1");
  if (typeof forecast.agent !== "string" || !forecast.agent.trim()) throw new TypeError("agent is required");
  if (typeof forecast.target !== "string" || !forecast.target.trim()) throw new TypeError("target is required");
  if (typeof forecast.horizon !== "string" || !forecast.horizon.trim()) throw new TypeError("horizon is required");
  return { ...forecast, probability: round(p, 6) };
}

export function scoreBinaryForecast(forecast, outcome) {
  const f = validateForecast(forecast);
  if (outcome !== 0 && outcome !== 1 && outcome !== false && outcome !== true) {
    throw new TypeError("outcome must be binary");
  }
  const y = Number(outcome);
  const brier = (f.probability - y) ** 2;
  const logLoss = -(y * Math.log(clamp(f.probability, 1e-12, 1 - 1e-12)) + (1 - y) * Math.log(clamp(1 - f.probability, 1e-12, 1 - 1e-12)));
  return { brier: round(brier, 8), log_loss: round(logLoss, 8), correct_side: (f.probability >= 0.5) === Boolean(y) };
}
