import { describe, expect, it } from "vitest";
import type { ChainRow } from "../api/types";
import { buildLegs, estimateNetMid, missingStrikes, payoffAt } from "./spread";

const side = (mid: number) => ({
  occ_symbol: "X",
  bid: mid - 0.05,
  ask: mid + 0.05,
  mid,
  last: null,
  iv: 0.1,
  delta: null,
  gamma: null,
  theta: null,
  vega: null,
  open_interest: null,
  volume: null,
});
const rows: ChainRow[] = [
  { strike: "765", put: side(0.4), call: side(9.1) },
  { strike: "766", put: side(0.55), call: side(8.2) },
  { strike: "780", put: side(7.0), call: side(0.3) },
  { strike: "781", put: side(8.0), call: side(0.2) },
];

describe("spread builder", () => {
  it("builds a put credit spread and estimates its credit from mids", () => {
    const legs = buildLegs({ strategy: "put_credit_spread", expiration: "2026-09-23", putStrike: 766, callStrike: null, width: 1 })!;
    expect(legs.map((l) => `${l.side} ${l.strike}${l.right[0]}`)).toEqual(["sell 766p", "buy 765p"]);
    expect(estimateNetMid(legs, rows, "put_credit_spread")).toBe(0.15);
    expect(missingStrikes(legs, rows)).toEqual([]);
  });

  it("builds an iron condor and flags strikes missing from the snapshot", () => {
    const legs = buildLegs({ strategy: "iron_condor", expiration: "2026-09-23", putStrike: 766, callStrike: 780, width: 2 })!;
    expect(legs).toHaveLength(4);
    expect(missingStrikes(legs, rows)).toEqual(["764P", "782C"]);
    expect(estimateNetMid(legs, rows, "iron_condor")).toBeNull();
  });

  it("returns null until required strikes are chosen", () => {
    expect(buildLegs({ strategy: "iron_condor", expiration: "x", putStrike: 766, callStrike: null, width: 1 })).toBeNull();
  });

  it("computes expiration payoff for credit and debit spreads", () => {
    const pcs = buildLegs({ strategy: "put_credit_spread", expiration: "e", putStrike: 766, callStrike: null, width: 1 })!;
    expect(payoffAt(pcs, 0.15, "put_credit_spread", 800)).toBeCloseTo(15);
    expect(payoffAt(pcs, 0.15, "put_credit_spread", 700)).toBeCloseTo(-85);
    const cds = buildLegs({ strategy: "call_debit_spread", expiration: "e", putStrike: null, callStrike: 780, width: 1 })!;
    expect(payoffAt(cds, 0.1, "call_debit_spread", 790)).toBeCloseTo(90);
    expect(payoffAt(cds, 0.1, "call_debit_spread", 700)).toBeCloseTo(-10);
  });
});
