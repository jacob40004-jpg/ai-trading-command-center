import { mean, round } from "./util.js";
import { scoreBinaryForecast, validateForecast } from "./forecast.js";

export function calibrationReport(records, { bins = 10 } = {}) {
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  if (!Number.isInteger(bins) || bins < 2 || bins > 20) throw new RangeError("bins must be an integer 2..20");
  const scored = records.map((r) => {
    const f = validateForecast(r.forecast);
    return { f, y: Number(r.outcome), ...scoreBinaryForecast(f, r.outcome) };
  });
  const buckets = Array.from({ length: bins }, (_, i) => ({ lo: i / bins, hi: (i + 1) / bins, ps: [], ys: [] }));
  for (const r of scored) {
    const idx = Math.min(bins - 1, Math.floor(r.f.probability * bins));
    buckets[idx].ps.push(r.f.probability);
    buckets[idx].ys.push(r.y);
  }
  const populated = buckets.filter((b) => b.ps.length).map((b) => ({
    lo: b.lo,
    hi: b.hi,
    n: b.ps.length,
    mean_probability: round(mean(b.ps), 6),
    observed_rate: round(mean(b.ys), 6),
    calibration_gap: round(Math.abs(mean(b.ps) - mean(b.ys)), 6)
  }));
  const n = scored.length;
  const ece = n ? populated.reduce((s, b) => s + (b.n / n) * b.calibration_gap, 0) : null;
  return {
    n,
    mean_brier: n ? round(mean(scored.map((r) => r.brier)), 8) : null,
    mean_log_loss: n ? round(mean(scored.map((r) => r.log_loss)), 8) : null,
    directional_accuracy: n ? round(mean(scored.map((r) => r.correct_side ? 1 : 0)), 6) : null,
    expected_calibration_error: ece == null ? null : round(ece, 6),
    bins: populated
  };
}

export function calibrationByAgent(records, opts) {
  const groups = new Map();
  for (const r of records) {
    const agent = r?.forecast?.agent;
    if (!groups.has(agent)) groups.set(agent, []);
    groups.get(agent).push(r);
  }
  return Object.fromEntries([...groups.entries()].map(([agent, rs]) => [agent, calibrationReport(rs, opts)]));
}
