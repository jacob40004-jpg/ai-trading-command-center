import {
  appendLedgerEntry,
  appendMarketObservation,
  historySummary,
  loadResolvedAgentSignalHistory,
  readLedger,
  resolveDueAgentSignals,
  resolveDueForecasts
} from "./history.js";
import { validateExplicitForecast } from "./probabilistic.js";

export const AUTO_RESOLUTION_VERSION = "m4-auto-resolution-1";
export const TRUSTED_OBSERVATION_SOURCES = Object.freeze(["MANUAL_VERIFIED_CLOSE", "TCC_MARKET_DATA"]);
export const SUPPORTED_OBSERVATION_KINDS = Object.freeze(["REGULAR_CLOSE"]);

function requireText(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} is required`);
  return value.trim();
}

function finite(value, name) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError(`${name} must be finite`);
  return n;
}

function iso(value, name) {
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw new TypeError(`${name} must be a valid timestamp`);
  return d.toISOString();
}

function validateObservation(spec) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new TypeError("observation must be an object");
  const symbol = requireText(spec.symbol ?? "SPY", "symbol").toUpperCase();
  if (symbol !== "SPY") throw new Error("M4_AUTO_RESOLUTION_REFUSED: only SPY is supported");
  const price = finite(spec.price, "price");
  if (price <= 0) throw new RangeError("price must be > 0");
  const observed_at = iso(spec.observed_at, "observed_at");
  const source = requireText(spec.source, "source").toUpperCase();
  if (!TRUSTED_OBSERVATION_SOURCES.includes(source)) throw new Error(`M4_AUTO_RESOLUTION_REFUSED: untrusted observation source ${source}`);
  const observation_kind = requireText(spec.observation_kind ?? "REGULAR_CLOSE", "observation_kind").toUpperCase();
  if (!SUPPORTED_OBSERVATION_KINDS.includes(observation_kind)) throw new Error(`M4_AUTO_RESOLUTION_REFUSED: unsupported observation kind ${observation_kind}`);
  return { symbol, price, observed_at, source, observation_kind };
}

function preflightDueHistory(dir, asOf) {
  historySummary(dir); // verifies every known ledger hash chain before mutation
  const cutoff = new Date(asOf).getTime();
  const resolvedSignalIds = new Set(readLedger(dir, "agent-signal-outcomes").map((x) => x.payload.signal_id));
  for (const entry of readLedger(dir, "agent-signals")) {
    if (resolvedSignalIds.has(entry.payload.signal_id)) continue;
    const signal = entry.payload.signal;
    const due = new Date(signal?.resolve_at).getTime();
    if (!Number.isFinite(due)) throw new Error(`M4_AUTO_RESOLUTION_REFUSED: invalid resolve_at for agent signal ${entry.payload.signal_id}`);
    if (due > cutoff) continue;
    if (signal?.symbol !== "SPY") throw new Error(`M4_AUTO_RESOLUTION_REFUSED: invalid symbol for agent signal ${entry.payload.signal_id}`);
    if (!["SPY_PRICE_ABOVE_REFERENCE_AT", "SPY_PRICE_BELOW_REFERENCE_AT"].includes(signal?.target)) {
      throw new Error(`M4_AUTO_RESOLUTION_REFUSED: unsupported target for agent signal ${entry.payload.signal_id}`);
    }
    const ref = Number(signal?.reference_price);
    if (!Number.isFinite(ref) || ref <= 0) throw new Error(`M4_AUTO_RESOLUTION_REFUSED: invalid reference price for agent signal ${entry.payload.signal_id}`);
  }

  const resolvedForecastIds = new Set(readLedger(dir, "forecast-outcomes").map((x) => x.payload.forecast_id));
  for (const entry of readLedger(dir, "forecasts")) {
    if (resolvedForecastIds.has(entry.payload.forecast_id)) continue;
    const raw = entry.payload.forecast;
    const due = new Date(raw?.resolve_at).getTime();
    if (!Number.isFinite(due) || due > cutoff) continue;
    try { validateExplicitForecast(raw); }
    catch (error) { throw new Error(`M4_AUTO_RESOLUTION_REFUSED: invalid due forecast ${entry.payload.forecast_id}: ${error.message}`); }
  }
}

function sampleCounts(dir) {
  const counts = {};
  for (const row of loadResolvedAgentSignalHistory(dir)) {
    const agent = row.signal.agent;
    counts[agent] = (counts[agent] ?? 0) + 1;
  }
  return counts;
}

export function runAutoResolution(dir, observationSpec, {
  as_of = observationSpec?.observed_at,
  max_observation_lag_minutes = 240
} = {}) {
  const historyDir = requireText(dir, "history dir");
  const observation = validateObservation(observationSpec);
  const asOf = iso(as_of, "as_of");
  if (new Date(asOf).getTime() < new Date(observation.observed_at).getTime()) {
    throw new Error("M4_AUTO_RESOLUTION_REFUSED: as_of cannot precede observed_at");
  }
  const lag = finite(max_observation_lag_minutes, "max_observation_lag_minutes");
  if (lag < 0) throw new RangeError("max_observation_lag_minutes must be >= 0");

  preflightDueHistory(historyDir, asOf);

  const observationWrite = appendMarketObservation(historyDir, observation);
  const agentSignals = resolveDueAgentSignals(historyDir, { as_of: asOf, max_observation_lag_minutes: lag });
  const forecasts = resolveDueForecasts(historyDir, { as_of: asOf, max_observation_lag_minutes: lag });
  const runWrite = appendLedgerEntry(historyDir, "resolution-runs", {
    dedupe_key: observationWrite.entry.payload.observation_id,
    recorded_at: observation.observed_at,
    payload: {
      auto_resolution_version: AUTO_RESOLUTION_VERSION,
      observation_id: observationWrite.entry.payload.observation_id,
      symbol: observation.symbol,
      price: observation.price,
      observed_at: observation.observed_at,
      source: observation.source,
      observation_kind: observation.observation_kind,
      as_of: asOf,
      max_observation_lag_minutes: lag,
      mode: "SHADOW_RESEARCH_ONLY"
    }
  });

  return {
    auto_resolution_version: AUTO_RESOLUTION_VERSION,
    observation: { appended: observationWrite.appended, ...observationWrite.entry.payload },
    resolution_run_appended: runWrite.appended,
    agent_signals: agentSignals,
    forecasts,
    calibration_samples_by_agent: sampleCounts(historyDir),
    history: historySummary(historyDir),
    authority: "RESEARCH_ONLY"
  };
}
