import type { ChainRow, OptionLeg, StrategyType } from "../api/types";

export interface BuilderInputs {
  strategy: StrategyType;
  expiration: string;
  /** Anchor strikes: the short strike for credit spreads, the long strike for debit spreads. */
  putStrike: number | null;
  callStrike: number | null;
  width: number;
}

export const STRATEGY_LABEL: Record<StrategyType, string> = {
  put_credit_spread: "Put credit spread",
  call_credit_spread: "Call credit spread",
  iron_condor: "Iron condor",
  put_debit_spread: "Put debit spread",
  call_debit_spread: "Call debit spread",
};

export const isCredit = (s: StrategyType) =>
  s === "put_credit_spread" || s === "call_credit_spread" || s === "iron_condor";
export const usesPut = (s: StrategyType) => s !== "call_credit_spread" && s !== "call_debit_spread";
export const usesCall = (s: StrategyType) => s !== "put_credit_spread" && s !== "put_debit_spread";

const leg = (side: OptionLeg["side"], right: OptionLeg["right"], strike: number, expiration: string): OptionLeg => ({
  side,
  right,
  strike: String(strike),
  expiration,
});

/** Build legs for the chosen strategy. Returns null while required strikes are missing. */
export function buildLegs(b: BuilderInputs): OptionLeg[] | null {
  const { strategy: s, expiration: e, putStrike: p, callStrike: c, width: w } = b;
  if (w <= 0) return null;
  switch (s) {
    case "put_credit_spread":
      return p === null ? null : [leg("sell", "put", p, e), leg("buy", "put", p - w, e)];
    case "call_credit_spread":
      return c === null ? null : [leg("sell", "call", c, e), leg("buy", "call", c + w, e)];
    case "iron_condor":
      return p === null || c === null
        ? null
        : [leg("buy", "put", p - w, e), leg("sell", "put", p, e), leg("sell", "call", c, e), leg("buy", "call", c + w, e)];
    case "put_debit_spread":
      return p === null ? null : [leg("buy", "put", p, e), leg("sell", "put", p - w, e)];
    case "call_debit_spread":
      return c === null ? null : [leg("buy", "call", c, e), leg("sell", "call", c + w, e)];
  }
}

function sideFor(rows: ChainRow[], l: OptionLeg) {
  const row = rows.find((r) => Number(r.strike) === Number(l.strike));
  return row ? (l.right === "put" ? row.put : row.call) : null;
}

/** Strikes that do not exist in the loaded chain snapshot. */
export function missingStrikes(legs: OptionLeg[], rows: ChainRow[]): string[] {
  return legs.filter((l) => !sideFor(rows, l)).map((l) => `${l.strike}${l.right === "put" ? "P" : "C"}`);
}

/**
 * Net mid price per unit from the snapshot (positive number; credit or debit per strategy).
 * Returns null when any leg lacks a two-sided market.
 */
export function estimateNetMid(legs: OptionLeg[], rows: ChainRow[], strategy: StrategyType): number | null {
  let net = 0; // credit-positive
  for (const l of legs) {
    const mid = sideFor(rows, l)?.mid;
    if (mid === null || mid === undefined) return null;
    net += l.side === "sell" ? mid : -mid;
  }
  const px = isCredit(strategy) ? net : -net;
  return Math.round(px * 100) / 100;
}

const intrinsic = (right: OptionLeg["right"], k: number, s: number) => (right === "call" ? Math.max(0, s - k) : Math.max(0, k - s));

/** P/L at expiration for one unit, in dollars (display only; the risk engine is authoritative). */
export function payoffAt(legs: OptionLeg[], price: number, strategy: StrategyType, s: number, multiplier = 100): number {
  const value = legs.reduce((acc, l) => acc + (l.side === "buy" ? 1 : -1) * intrinsic(l.right, Number(l.strike), s), 0);
  const pl = isCredit(strategy) ? value + price : value - price;
  return pl * multiplier;
}
