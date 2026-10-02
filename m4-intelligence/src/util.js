export function assertFiniteNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${name} must be a finite number`);
  }
  return value;
}

export function optionalFiniteNumber(value, name) {
  if (value == null) return null;
  return assertFiniteNumber(value, name);
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function mean(xs) {
  if (!xs.length) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function stddev(xs) {
  if (!xs.length) return null;
  const m = mean(xs);
  const variance = xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length;
  return Math.sqrt(variance);
}

export function round(value, digits = 6) {
  const f = 10 ** digits;
  return Math.round((value + Number.EPSILON) * f) / f;
}

export function isoMs(value, name = "timestamp") {
  const t = new Date(value).getTime();
  if (!Number.isFinite(t)) throw new TypeError(`${name} must be a valid ISO timestamp`);
  return t;
}

export function deepFreeze(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const value of Object.values(obj)) deepFreeze(value);
  }
  return obj;
}
