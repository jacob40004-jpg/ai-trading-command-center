// Rate, cache, circuit-breaker and budget controls. All time comes from an injected clock so tests are deterministic.
import { ErrorCode } from './errors.js';

export class ResponseCache {
  #map = new Map();
  constructor({ ttlMs, maxEntries = 32, now = () => Date.now() }) { this.ttlMs = ttlMs; this.maxEntries = maxEntries; this.now = now; }
  get(key) {
    const e = this.#map.get(key);
    if (!e) return null;
    const age = this.now() - e.t;
    if (age > this.ttlMs) { this.#map.delete(key); return null; }
    return { value: e.value, ageMs: age };
  }
  set(key, value) {
    if (this.#map.size >= this.maxEntries) this.#map.delete(this.#map.keys().next().value);
    this.#map.set(key, { t: this.now(), value });
  }
  get size() { return this.#map.size; }
}

const dayKey = ms => new Date(ms).toISOString().slice(0, 10);

export class CallGovernor {
  #lastCallAt = null;
  #dailyCalls = 0;
  #spendToday = 0;
  #day = null;
  #failures = [];
  #blockedUntil = 0;
  #blockCode = null;
  constructor(cfg) { this.cfg = cfg; this.now = cfg.now ?? (() => Date.now()); }

  #rollDay(t) {
    const d = dayKey(t);
    if (d !== this.#day) { this.#day = d; this.#dailyCalls = 0; this.#spendToday = 0; }
  }
  // Returns { ok:true } or { ok:false, code, retryAfterMs, message }
  check() {
    const t = this.now();
    this.#rollDay(t);
    if (t < this.#blockedUntil) {
      const retryAfterMs = this.#blockedUntil - t;
      return { ok: false, code: this.#blockCode, retryAfterMs, message: this.#blockCode === ErrorCode.CIRCUIT_OPEN
        ? 'Circuit breaker is open after repeated failures. Muse is paused until it resets.'
        : 'Muse is cooling down after a provider rate-limit response.' };
    }
    if (this.#dailyCalls >= this.cfg.dailyCallCap) return { ok: false, code: ErrorCode.DAILY_CAP_REACHED, retryAfterMs: null, message: `Daily call cap of ${this.cfg.dailyCallCap} reached.` };
    if (this.cfg.dailyBudgetUsd != null && this.#spendToday >= this.cfg.dailyBudgetUsd) return { ok: false, code: ErrorCode.BUDGET_EXCEEDED, retryAfterMs: null, message: 'Daily spend ceiling reached.' };
    if (this.#lastCallAt !== null && t - this.#lastCallAt < this.cfg.minGapMs) {
      return { ok: false, code: ErrorCode.RATE_LIMITED_LOCAL, retryAfterMs: this.cfg.minGapMs - (t - this.#lastCallAt), message: 'Minimum gap between Muse calls has not elapsed.' };
    }
    return { ok: true };
  }
  recordCall() { const t = this.now(); this.#rollDay(t); this.#lastCallAt = t; this.#dailyCalls++; }
  recordSuccess() { this.#failures = []; }
  recordFailure() {
    const t = this.now();
    this.#failures = this.#failures.filter(x => t - x < this.cfg.breakerWindowMs);
    this.#failures.push(t);
    if (this.#failures.length >= this.cfg.breakerFailures) {
      this.#blockedUntil = t + this.cfg.breakerCooldownMs; this.#blockCode = ErrorCode.CIRCUIT_OPEN; this.#failures = [];
    }
  }
  imposeCooldown(ms) {
    const until = this.now() + Math.max(1000, Math.min(ms, 60 * 60 * 1000));
    if (until > this.#blockedUntil) { this.#blockedUntil = until; this.#blockCode = ErrorCode.RATE_LIMITED_LOCAL; }
  }
  recordSpend(usd) { this.#rollDay(this.now()); this.#spendToday += usd; }
  get callsToday() { return this.#dailyCalls; }
}

export function estimateCostUsd(usage, pricing) {
  if (!usage) return null;
  const cached = usage.cached_tokens ?? 0;
  const input = Math.max(0, (usage.prompt_tokens ?? 0) - cached);
  const cost = (input * pricing.inputPerMTok + cached * pricing.cachedInputPerMTok + (usage.completion_tokens ?? 0) * pricing.outputPerMTok) / 1e6;
  return Math.round(cost * 1e6) / 1e6;
}
