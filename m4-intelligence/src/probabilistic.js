import { validateForecast } from "./forecast.js";

export const SUPPORTED_FORECAST_TARGETS = Object.freeze({
  SPY_PRICE_ABOVE_REFERENCE_AT: "SPY_PRICE_ABOVE_REFERENCE_AT",
  SPY_PRICE_BELOW_REFERENCE_AT: "SPY_PRICE_BELOW_REFERENCE_AT"
});

function requireText(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} is required`);
  return value.trim();
}

function requireFinite(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError(`${name} must be finite`);
  return n;
}

function iso(value, name) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw new TypeError(`${name} must be a valid timestamp`);
  return d.toISOString();
}

export function validateExplicitForecast(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new TypeError("forecast spec must be an object");
  const target = requireText(spec.target, "target");
  if (!Object.values(SUPPORTED_FORECAST_TARGETS).includes(target)) throw new Error(`M4_FORECAST_REFUSED: unsupported target ${target}`);
  const issuedAt = iso(spec.issued_at, "issued_at");
  const resolveAt = iso(spec.resolve_at, "resolve_at");
  if (new Date(resolveAt).getTime() <= new Date(issuedAt).getTime()) throw new Error("M4_FORECAST_REFUSED: resolve_at must be after issued_at");
  const symbol = requireText(spec.symbol ?? "SPY", "symbol").toUpperCase();
  if (symbol !== "SPY") throw new Error("M4_FORECAST_REFUSED: only SPY is supported in this phase");
  const referencePrice = requireFinite(spec.reference_price, "reference_price");
  if (referencePrice <= 0) throw new RangeError("reference_price must be > 0");
  const base = validateForecast({
    agent: requireText(spec.agent, "agent").toUpperCase(),
    target,
    horizon: requireText(spec.horizon, "horizon"),
    probability: requireFinite(spec.probability, "probability")
  });
  return {
    ...base,
    symbol,
    reference_price: referencePrice,
    issued_at: issuedAt,
    resolve_at: resolveAt,
    provenance: requireText(spec.provenance ?? "EXPLICIT", "provenance")
  };
}

export function resolveExplicitForecast(forecast, observation) {
  const f = validateExplicitForecast(forecast);
  if (!observation || typeof observation !== "object" || Array.isArray(observation)) throw new TypeError("observation must be an object");
  const symbol = requireText(observation.symbol, "observation.symbol").toUpperCase();
  if (symbol !== f.symbol) throw new Error("M4_FORECAST_REFUSED: observation symbol mismatch");
  const observedAt = iso(observation.observed_at, "observation.observed_at");
  if (new Date(observedAt).getTime() < new Date(f.resolve_at).getTime()) throw new Error("M4_FORECAST_NOT_DUE: observation precedes resolve_at");
  const price = requireFinite(observation.price, "observation.price");
  if (price <= 0) throw new RangeError("observation.price must be > 0");
  let outcome;
  if (f.target === SUPPORTED_FORECAST_TARGETS.SPY_PRICE_ABOVE_REFERENCE_AT) outcome = price > f.reference_price ? 1 : 0;
  else if (f.target === SUPPORTED_FORECAST_TARGETS.SPY_PRICE_BELOW_REFERENCE_AT) outcome = price < f.reference_price ? 1 : 0;
  else throw new Error(`M4_FORECAST_REFUSED: unsupported target ${f.target}`);
  return {
    outcome,
    observed_at: observedAt,
    observed_price: price,
    reference_price: f.reference_price,
    target: f.target,
    symbol: f.symbol
  };
}
