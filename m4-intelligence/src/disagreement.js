import { mean, round, stddev } from "./util.js";
import { validateForecast } from "./forecast.js";

export function disagreementReport(forecasts) {
  if (!Array.isArray(forecasts) || forecasts.length < 2) {
    return { n: forecasts?.length ?? 0, level: "INSUFFICIENT", spread: null, stddev: null, mean_probability: null, conflict: false };
  }
  const fs = forecasts.map(validateForecast);
  const ps = fs.map((f) => f.probability);
  const min = Math.min(...ps), max = Math.max(...ps);
  const spread = max - min;
  const sd = stddev(ps);
  const conflict = min <= 0.35 && max >= 0.65;
  const level = spread >= 0.5 || sd >= 0.22 ? "HIGH" : spread >= 0.25 || sd >= 0.12 ? "MEDIUM" : "LOW";
  return {
    n: fs.length,
    level,
    spread: round(spread, 6),
    stddev: round(sd, 6),
    mean_probability: round(mean(ps), 6),
    min_agent: fs[ps.indexOf(min)].agent,
    max_agent: fs[ps.indexOf(max)].agent,
    conflict
  };
}
