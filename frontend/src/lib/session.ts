import { etParts } from "./format";

export type Session = "pre-market" | "regular" | "after-hours" | "closed";

/**
 * US equity session by US/Eastern wall clock. Exchange holidays and early closes are
 * NOT modeled yet (the UI says so); treat this as a convenience indicator only.
 */
export function marketSession(now: Date): Session {
  const p = etParts(now);
  if (p.wd === "Sat" || p.wd === "Sun") return "closed";
  const m = p.h * 60 + p.mi;
  if (m >= 4 * 60 && m < 9 * 60 + 30) return "pre-market";
  if (m >= 9 * 60 + 30 && m < 16 * 60) return "regular";
  if (m >= 16 * 60 && m < 20 * 60) return "after-hours";
  return "closed";
}

/** Minutes until 16:00 ET today (negative after the close). */
export function minutesToClose(now: Date): number {
  const p = etParts(now);
  return 16 * 60 - (p.h * 60 + p.mi) - p.s / 60;
}
