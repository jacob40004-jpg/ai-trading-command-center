import { useSyncExternalStore } from "react";
import type { StrategyType } from "../api/types";

export type Underlying = "SPX" | "SPY";

export interface BuilderState {
  underlying: Underlying;
  expiration: string | null;
  strategy: StrategyType;
  putStrike: number | null;
  callStrike: number | null;
  width: number;
  quantity: number;
  priceOverride: string;
  rationale: string;
}

const DEFAULT_WIDTH: Record<Underlying, number> = { SPX: 5, SPY: 1 };

let state: BuilderState = {
  underlying: "SPY",
  expiration: null,
  strategy: "put_credit_spread",
  putStrike: null,
  callStrike: null,
  width: DEFAULT_WIDTH.SPY,
  quantity: 1,
  priceOverride: "",
  rationale: "",
};
const listeners = new Set<() => void>();

export const builder = {
  get: () => state,
  set(patch: Partial<BuilderState>) {
    const next = { ...state, ...patch };
    if (patch.underlying && patch.underlying !== state.underlying) {
      Object.assign(next, {
        width: DEFAULT_WIDTH[patch.underlying],
        putStrike: null,
        callStrike: null,
        expiration: null,
        priceOverride: "",
      });
    }
    state = next;
    listeners.forEach((l) => l());
  },
  subscribe(l: () => void) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
};

export function useBuilder(): BuilderState {
  return useSyncExternalStore(builder.subscribe, builder.get);
}
