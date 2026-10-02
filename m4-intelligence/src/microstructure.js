import { assertFiniteNumber, optionalFiniteNumber, round } from "./util.js";

export function evaluateMicrostructure(q, { maxQuoteAgeMs = 5000 } = {}) {
  if (!q || typeof q !== "object") throw new TypeError("quote is required");
  const bid = assertFiniteNumber(q.bid, "bid");
  const ask = assertFiniteNumber(q.ask, "ask");
  const quoteAgeMs = assertFiniteNumber(q.quote_age_ms ?? 0, "quote_age_ms");
  const orderSize = optionalFiniteNumber(q.order_size, "order_size");
  const bidSize = optionalFiniteNumber(q.bid_size, "bid_size");
  const askSize = optionalFiniteNumber(q.ask_size, "ask_size");
  if (bid < 0 || ask < 0 || ask < bid) return { liquidity_state: "INVALID", valid: false, reason: "crossed_or_negative_quote" };
  const mid = (bid + ask) / 2;
  const width = ask - bid;
  const widthBps = mid > 0 ? (width / mid) * 10_000 : Infinity;
  const stale = quoteAgeMs > maxQuoteAgeMs;
  const displayedDepth = Math.min(bidSize ?? Infinity, askSize ?? Infinity);
  const participation = orderSize != null && Number.isFinite(displayedDepth) && displayedDepth > 0 ? orderSize / displayedDepth : null;
  let state = "GOOD";
  if (stale || widthBps > 120 || (participation != null && participation > 1)) state = "POOR";
  else if (widthBps > 50 || (participation != null && participation > 0.5)) state = "CAUTION";
  const halfSpread = width / 2;
  const slippage = halfSpread * (participation == null ? 0.5 : Math.min(1.5, 0.5 + participation));
  return {
    valid: true,
    liquidity_state: state,
    stale,
    mid: round(mid, 6),
    width: round(width, 6),
    width_bps: Number.isFinite(widthBps) ? round(widthBps, 2) : null,
    participation_ratio: participation == null ? null : round(participation, 4),
    estimated_slippage: round(slippage, 6),
    research_only: true
  };
}
