import { DEFAULT_POLICY } from "./constants.js";

const rank = { OK: 0, DEGRADE: 1, HALT_NEW_TRADES: 2, KILL_SWITCH_REVIEW: 3 };

function elevate(current, next) { return rank[next] > rank[current] ? next : current; }

export function sentinelCheck(input, policy = {}) {
  const p = { ...DEFAULT_POLICY, ...policy };
  let action = "OK";
  const reasons = [];
  const add = (next, reason) => { action = elevate(action, next); reasons.push({ action: next, reason }); };

  if (input?.data_integrity_ok === false) add("KILL_SWITCH_REVIEW", "data_integrity_failure");
  if (input?.broker_state_ok === false) add("HALT_NEW_TRADES", "broker_state_unhealthy");
  if (typeof input?.book_risk_pct === "number" && input.book_risk_pct > p.maxBookRiskPct) add("HALT_NEW_TRADES", "book_risk_limit_exceeded");
  if (typeof input?.daily_pnl_pct === "number" && input.daily_pnl_pct <= -Math.abs(p.maxDailyLossPct)) add("HALT_NEW_TRADES", "daily_loss_limit_reached");
  if (typeof input?.critical_feed_age_sec === "number" && input.critical_feed_age_sec > p.maxCriticalFeedAgeSec) add("HALT_NEW_TRADES", "critical_feed_stale");
  if (typeof input?.quote_age_ms === "number" && input.quote_age_ms > p.maxQuoteAgeMs) add("DEGRADE", "quotes_stale");
  if (input?.event_risk === "HIGH" && input?.disagreement_level === "HIGH") add("DEGRADE", "high_event_risk_and_model_disagreement");
  if (input?.critical_provider_available === false) add("DEGRADE", "critical_provider_unavailable");

  return {
    action,
    reasons,
    broker_write_permitted: false,
    auto_execute_permitted: false,
    research_only: true
  };
}
