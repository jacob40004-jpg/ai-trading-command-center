import { clamp, optionalFiniteNumber, round } from "./util.js";

function volState(vix, rv20) {
  const proxy = Math.max(vix ?? -Infinity, rv20 ?? -Infinity);
  if (proxy === -Infinity) return "NORMAL";
  if (proxy >= 30) return "CRISIS";
  if (proxy >= 22) return "ELEVATED";
  if (proxy < 15) return "CALM";
  return "NORMAL";
}

function trendState(ret5, breadth) {
  if (ret5 == null) return "TRANSITION";
  if (ret5 >= 1.5 && (breadth == null || breadth >= 55)) return "BULL_TREND";
  if (ret5 <= -1.5 && (breadth == null || breadth <= 45)) return "BEAR_TREND";
  if (Math.abs(ret5) <= 0.75) return "RANGE";
  return "TRANSITION";
}

function eventRisk(events = [], nowMs = Date.now()) {
  let score = 0;
  for (const event of events) {
    const ts = new Date(event.scheduled_at ?? event.observed_at ?? 0).getTime();
    if (!Number.isFinite(ts)) continue;
    const hours = Math.abs(ts - nowMs) / 3_600_000;
    const sev = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 }[event.severity] ?? 1;
    if (hours <= 2) score = Math.max(score, sev + 1);
    else if (hours <= 24) score = Math.max(score, sev);
  }
  return score >= 4 ? "HIGH" : score >= 2 ? "MEDIUM" : "LOW";
}

function changePointScore(current, previous) {
  if (!previous) return 0;
  let score = 0;
  const cvix = current.vix ?? null;
  const pvix = previous.vix ?? null;
  if (cvix != null && pvix != null) score += clamp(Math.abs(cvix - pvix) / 10, 0, 1) * 0.35;
  const crv = current.realized_vol_20d_pct ?? null;
  const prv = previous.realized_vol_20d_pct ?? null;
  if (crv != null && prv != null) score += clamp(Math.abs(crv - prv) / 12, 0, 1) * 0.25;
  const c5 = current.return_5d_pct ?? null;
  const p5 = previous.return_5d_pct ?? null;
  if (c5 != null && p5 != null) score += clamp(Math.abs(c5 - p5) / 5, 0, 1) * 0.25;
  const cb = current.breadth_pct ?? null;
  const pb = previous.breadth_pct ?? null;
  if (cb != null && pb != null) score += clamp(Math.abs(cb - pb) / 35, 0, 1) * 0.15;
  return round(clamp(score, 0, 1), 4);
}

export function detectRegime(observation, { previous = null, events = [], now = null } = {}) {
  if (!observation || typeof observation !== "object") throw new TypeError("observation must be an object");
  const current = {
    vix: optionalFiniteNumber(observation.vix, "vix"),
    realized_vol_20d_pct: optionalFiniteNumber(observation.realized_vol_20d_pct, "realized_vol_20d_pct"),
    return_5d_pct: optionalFiniteNumber(observation.return_5d_pct, "return_5d_pct"),
    breadth_pct: optionalFiniteNumber(observation.breadth_pct, "breadth_pct")
  };
  const score = changePointScore(current, previous);
  const trend = score >= 0.65 ? "TRANSITION" : trendState(current.return_5d_pct, current.breadth_pct);
  const nowMs = now ? new Date(now).getTime() : Date.now();
  return {
    trend,
    volatility: volState(current.vix, current.realized_vol_20d_pct),
    event_risk: eventRisk(events, nowMs),
    change_point_score: score,
    change_point_detected: score >= 0.65,
    research_only: true
  };
}
