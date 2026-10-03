import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { adaptDecisionRecordV3 } from "./tcc-v3-adapter.js";
import { runResearchCycle } from "./engine.js";
import { resolveExplicitForecast, validateExplicitForecast } from "./probabilistic.js";
import { calibrateAgentProbability, extractAgentProbabilitySignals } from "./agent-probability.js";

const HISTORY_VERSION = "m4-history-1";
const ZERO_HASH = "0".repeat(64);
const SAFE_LEDGER = /^[a-z][a-z0-9-]{0,63}$/;

function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

function sha256(value) {
  return crypto.createHash("sha256").update(typeof value === "string" ? value : canonical(value)).digest("hex");
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function requireText(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`${name} is required`);
  return value.trim();
}

function requireBinary(value, name = "outcome") {
  if (![0, 1, false, true].includes(value)) throw new TypeError(`${name} must be binary`);
  return Number(value);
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

function ledgerPath(dir, ledger) {
  if (!SAFE_LEDGER.test(ledger)) throw new TypeError("invalid ledger name");
  return path.join(dir, `${ledger}.jsonl`);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function entryDigest(entry) {
  const { entry_hash, ...withoutHash } = entry;
  return sha256(withoutHash);
}

export function readLedger(dir, ledger) {
  const file = ledgerPath(dir, ledger);
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const out = [];
  let expectedPrev = ZERO_HASH;
  for (let i = 0; i < lines.length; i += 1) {
    let entry;
    try { entry = JSON.parse(lines[i]); }
    catch { throw new Error(`M4_HISTORY_INTEGRITY_ERROR: ${ledger} line ${i + 1} is not valid JSON`); }
    if (entry.history_version !== HISTORY_VERSION) throw new Error(`M4_HISTORY_INTEGRITY_ERROR: ${ledger} version mismatch`);
    if (entry.ledger !== ledger) throw new Error(`M4_HISTORY_INTEGRITY_ERROR: ${ledger} name mismatch`);
    if (entry.seq !== i + 1) throw new Error(`M4_HISTORY_INTEGRITY_ERROR: ${ledger} sequence mismatch`);
    if (entry.prev_hash !== expectedPrev) throw new Error(`M4_HISTORY_INTEGRITY_ERROR: ${ledger} chain mismatch`);
    const actual = entryDigest(entry);
    if (actual !== entry.entry_hash) throw new Error(`M4_HISTORY_INTEGRITY_ERROR: ${ledger} entry hash mismatch`);
    if (entry.payload_sha256 !== sha256(entry.payload)) throw new Error(`M4_HISTORY_INTEGRITY_ERROR: ${ledger} payload hash mismatch`);
    out.push(entry);
    expectedPrev = entry.entry_hash;
  }
  return out;
}

export function appendLedgerEntry(dir, ledger, { dedupe_key, payload, recorded_at = new Date().toISOString() }) {
  requireText(dir, "history dir");
  requireText(dedupe_key, "dedupe_key");
  if (payload == null || typeof payload !== "object" || Array.isArray(payload)) throw new TypeError("payload must be an object");
  ensureDir(dir);
  const prior = readLedger(dir, ledger);
  const payloadHash = sha256(payload);
  const existing = prior.find((x) => x.dedupe_key === dedupe_key);
  if (existing) {
    if (existing.payload_sha256 !== payloadHash) throw new Error(`M4_HISTORY_CONFLICT: ${ledger}:${dedupe_key}`);
    return { appended: false, entry: clone(existing) };
  }
  const entry = {
    history_version: HISTORY_VERSION,
    ledger,
    seq: prior.length + 1,
    dedupe_key,
    recorded_at: iso(recorded_at, "recorded_at"),
    prev_hash: prior.length ? prior.at(-1).entry_hash : ZERO_HASH,
    payload_sha256: payloadHash,
    payload: clone(payload)
  };
  entry.entry_hash = entryDigest(entry);
  const file = ledgerPath(dir, ledger);
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(entry)}\n`, null, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { appended: true, entry: clone(entry) };
}

function cyclePayload(record, adapted, cycle) {
  const src = adapted.source_record;
  return {
    record_id: src.record_id,
    record_hash: typeof record.hash === "string" ? record.hash : null,
    record_hash_version: typeof record.hash_version === "string" ? record.hash_version : null,
    decision_timestamp: src.decision_timestamp,
    source_mode: src.mode,
    source: src.source,
    gate_decision: src.gate_decision,
    gate_status: src.gate_status,
    canonical_book_risk_pct: src.canonical_book_risk_pct,
    hard_rules: clone(src.hard_rules),
    regime: clone(cycle.regime),
    disagreement: clone(cycle.disagreement),
    sentinel: clone(cycle.sentinel),
    research_readiness: clone(cycle.research_readiness),
    availability: clone(adapted.availability),
    authority: clone(cycle.authority),
    mode: "SHADOW_RESEARCH_ONLY"
  };
}

function forecastId(recordId, forecast) {
  return sha256({ record_id: recordId, agent: forecast.agent, target: forecast.target, horizon: forecast.horizon, probability: forecast.probability }).slice(0, 24);
}

function signalId(recordId, event) {
  return sha256({ record_id: recordId, provider: event.provider, type: event.type, scheduled_at: event.scheduled_at, title: event.title }).slice(0, 24);
}

export function persistResearchCycle(dir, { record, adapted, cycle }) {
  const recordId = requireText(adapted?.source_record?.record_id, "source record id");
  const recordedAt = adapted?.source_record?.decision_timestamp ?? new Date().toISOString();
  const cycleWrite = appendLedgerEntry(dir, "cycles", {
    dedupe_key: recordId,
    recorded_at: recordedAt,
    payload: cyclePayload(record, adapted, cycle)
  });

  let forecastsAppended = 0;
  for (const forecast of adapted.input.forecasts ?? []) {
    const id = forecastId(recordId, forecast);
    const w = appendLedgerEntry(dir, "forecasts", {
      dedupe_key: id,
      recorded_at: recordedAt,
      payload: {
        forecast_id: id,
        record_id: recordId,
        issued_at: recordedAt,
        forecast: clone(forecast),
        mode: "SHADOW_RESEARCH_ONLY"
      }
    });
    if (w.appended) forecastsAppended += 1;
  }

  let signalsAppended = 0;
  for (const event of adapted.input.events ?? []) {
    const id = signalId(recordId, event);
    const w = appendLedgerEntry(dir, "source-signals", {
      dedupe_key: id,
      recorded_at: event.observed_at ?? recordedAt,
      payload: {
        signal_id: id,
        record_id: recordId,
        source: event.provider,
        observed_at: event.observed_at,
        scheduled_at: event.scheduled_at,
        type: event.type,
        severity: event.severity,
        title: event.title,
        confidence: event.confidence,
        advisory_only: true
      }
    });
    if (w.appended) signalsAppended += 1;
  }

  return {
    history_version: HISTORY_VERSION,
    history_dir: dir,
    cycle_appended: cycleWrite.appended,
    forecasts_appended: forecastsAppended,
    source_signals_appended: signalsAppended,
    cycle_entry_hash: cycleWrite.entry.entry_hash
  };
}


function explicitForecastId(recordId, forecast) {
  return sha256({
    record_id: recordId,
    agent: forecast.agent,
    target: forecast.target,
    horizon: forecast.horizon,
    probability: forecast.probability,
    symbol: forecast.symbol,
    reference_price: forecast.reference_price,
    issued_at: forecast.issued_at,
    resolve_at: forecast.resolve_at,
    provenance: forecast.provenance
  }).slice(0, 24);
}

export function appendExplicitForecast(dir, { record_id, ...spec }) {
  const rid = requireText(record_id, "record_id");
  const cycle = readLedger(dir, "cycles").find((x) => x.payload.record_id === rid);
  if (!cycle) throw new Error(`M4_HISTORY_REFUSED: unknown record_id ${rid}`);
  const forecast = validateExplicitForecast(spec);
  const id = explicitForecastId(rid, forecast);
  const write = appendLedgerEntry(dir, "forecasts", {
    dedupe_key: id,
    recorded_at: forecast.issued_at,
    payload: {
      forecast_id: id,
      record_id: rid,
      issued_at: forecast.issued_at,
      forecast: clone(forecast),
      mode: "SHADOW_RESEARCH_ONLY"
    }
  });
  return { ...write, forecast_id: id };
}

export function appendMarketObservation(dir, { symbol = "SPY", price, observed_at, source = null, observation_kind = null }) {
  const sym = requireText(symbol, "symbol").toUpperCase();
  if (sym !== "SPY") throw new Error("M4_HISTORY_REFUSED: only SPY observations are supported in this phase");
  const ts = iso(observed_at, "observed_at");
  const p = requireFinite(price, "price");
  if (p <= 0) throw new RangeError("price must be > 0");
  const key = sha256({ symbol: sym, observed_at: ts, price: p }).slice(0, 24);
  const payload = { observation_id: key, symbol: sym, observed_at: ts, price: p };
  if (source != null) payload.source = requireText(source, "source");
  if (observation_kind != null) payload.observation_kind = requireText(observation_kind, "observation_kind");
  return appendLedgerEntry(dir, "market-observations", {
    dedupe_key: key,
    recorded_at: ts,
    payload
  });
}

function unresolvedForecastEntries(dir) {
  const resolved = new Set(readLedger(dir, "forecast-outcomes").map((x) => x.payload.forecast_id));
  return readLedger(dir, "forecasts").filter((x) => !resolved.has(x.payload.forecast_id));
}

export function resolveDueForecasts(dir, { as_of = new Date().toISOString(), max_observation_lag_minutes = 240 } = {}) {
  const asOf = iso(as_of, "as_of");
  const maxLag = requireFinite(max_observation_lag_minutes, "max_observation_lag_minutes");
  if (maxLag < 0) throw new RangeError("max_observation_lag_minutes must be >= 0");
  const cutoff = new Date(asOf).getTime();
  const maxLagMs = maxLag * 60_000;
  const observations = readLedger(dir, "market-observations").map((x) => x.payload).sort((a, b) => new Date(a.observed_at) - new Date(b.observed_at));
  const writes = [];
  const pending = [];
  for (const issued of unresolvedForecastEntries(dir)) {
    const forecast = issued.payload.forecast;
    let validated;
    try { validated = validateExplicitForecast(forecast); }
    catch {
      pending.push({ forecast_id: issued.payload.forecast_id, status: "UNRESOLVABLE_LEGACY_OR_INVALID" });
      continue;
    }
    const due = new Date(validated.resolve_at).getTime();
    if (due > cutoff) {
      pending.push({ forecast_id: issued.payload.forecast_id, status: "NOT_DUE" });
      continue;
    }
    const obs = observations.find((o) => o.symbol === validated.symbol && new Date(o.observed_at).getTime() >= due && new Date(o.observed_at).getTime() <= Math.min(cutoff, due + maxLagMs));
    if (!obs) {
      pending.push({ forecast_id: issued.payload.forecast_id, status: "AWAITING_OBSERVATION" });
      continue;
    }
    const resolved = resolveExplicitForecast(validated, obs);
    const write = appendForecastOutcome(dir, {
      forecast_id: issued.payload.forecast_id,
      outcome: resolved.outcome,
      resolved_at: resolved.observed_at
    });
    writes.push({ forecast_id: issued.payload.forecast_id, appended: write.appended, ...resolved });
  }
  return { as_of: asOf, resolved: writes, pending };
}

export function appendForecastOutcome(dir, { forecast_id, outcome, resolved_at }) {
  const id = requireText(forecast_id, "forecast_id");
  const forecasts = readLedger(dir, "forecasts");
  const issued = forecasts.find((x) => x.payload.forecast_id === id);
  if (!issued) throw new Error(`M4_HISTORY_REFUSED: unknown forecast_id ${id}`);
  return appendLedgerEntry(dir, "forecast-outcomes", {
    dedupe_key: id,
    recorded_at: resolved_at,
    payload: {
      forecast_id: id,
      resolved_at: iso(resolved_at, "resolved_at"),
      outcome: requireBinary(outcome),
      record_id: issued.payload.record_id
    }
  });
}


function agentSignalId(signal) {
  return sha256({
    record_id: signal.source_record_id,
    agent: signal.agent,
    target: signal.target,
    horizon: signal.horizon,
    direction: signal.direction,
    strength_bucket: signal.strength_bucket,
    reference_price: signal.reference_price,
    issued_at: signal.issued_at,
    resolve_at: signal.resolve_at
  }).slice(0, 24);
}

export function captureAgentProbabilitySignals(dir, record, options = {}) {
  const rid = requireText(record?.id, "record.id");
  const cycle = readLedger(dir, "cycles").find((x) => x.payload.record_id === rid);
  if (!cycle) throw new Error(`M4_HISTORY_REFUSED: unknown record_id ${rid}`);
  const extracted = extractAgentProbabilitySignals(record, options);
  let appended = 0;
  const signals = [];
  for (const signal of extracted.signals) {
    const id = agentSignalId(signal);
    const write = appendLedgerEntry(dir, "agent-signals", {
      dedupe_key: id,
      recorded_at: signal.issued_at,
      payload: { signal_id: id, record_id: rid, signal: clone(signal), mode: "SHADOW_RESEARCH_ONLY" }
    });
    if (write.appended) appended += 1;
    signals.push({ signal_id: id, appended: write.appended, signal: clone(signal) });
  }
  return { appended, signals, abstentions: extracted.abstentions };
}

export function loadResolvedAgentSignalHistory(dir) {
  const outcomes = new Map(readLedger(dir, "agent-signal-outcomes").map((x) => [x.payload.signal_id, x.payload]));
  return readLedger(dir, "agent-signals").flatMap((x) => {
    const outcome = outcomes.get(x.payload.signal_id);
    if (!outcome) return [];
    return [{ signal: clone(x.payload.signal), outcome: outcome.outcome }];
  });
}

export function resolveDueAgentSignals(dir, { as_of = new Date().toISOString(), max_observation_lag_minutes = 240 } = {}) {
  const asOf = iso(as_of, "as_of");
  const maxLag = requireFinite(max_observation_lag_minutes, "max_observation_lag_minutes");
  if (maxLag < 0) throw new RangeError("max_observation_lag_minutes must be >= 0");
  const cutoff = new Date(asOf).getTime();
  const maxLagMs = maxLag * 60_000;
  const resolvedIds = new Set(readLedger(dir, "agent-signal-outcomes").map((x) => x.payload.signal_id));
  const observations = readLedger(dir, "market-observations").map((x) => x.payload).sort((a, b) => new Date(a.observed_at) - new Date(b.observed_at));
  const writes = [];
  const pending = [];
  for (const entry of readLedger(dir, "agent-signals")) {
    const id = entry.payload.signal_id;
    if (resolvedIds.has(id)) continue;
    const signal = entry.payload.signal;
    const due = new Date(signal.resolve_at).getTime();
    if (!Number.isFinite(due)) throw new Error(`M4_HISTORY_INTEGRITY_ERROR: invalid resolve_at for agent signal ${id}`);
    if (due > cutoff) { pending.push({ signal_id: id, status: "NOT_DUE" }); continue; }
    const obs = observations.find((o) => o.symbol === "SPY" && new Date(o.observed_at).getTime() >= due && new Date(o.observed_at).getTime() <= Math.min(cutoff, due + maxLagMs));
    if (!obs) { pending.push({ signal_id: id, status: "AWAITING_OBSERVATION" }); continue; }
    let outcome;
    if (signal.target === "SPY_PRICE_ABOVE_REFERENCE_AT") outcome = obs.price > signal.reference_price ? 1 : 0;
    else if (signal.target === "SPY_PRICE_BELOW_REFERENCE_AT") outcome = obs.price < signal.reference_price ? 1 : 0;
    else throw new Error(`M4_HISTORY_INTEGRITY_ERROR: unsupported agent signal target ${signal.target}`);
    const write = appendLedgerEntry(dir, "agent-signal-outcomes", {
      dedupe_key: id,
      recorded_at: obs.observed_at,
      payload: { signal_id: id, record_id: entry.payload.record_id, agent: signal.agent, outcome, resolved_at: obs.observed_at, observed_price: obs.price }
    });
    writes.push({ signal_id: id, appended: write.appended, outcome, observed_at: obs.observed_at, observed_price: obs.price });
  }
  return { as_of: asOf, resolved: writes, pending };
}

export function issueCalibratedAgentForecasts(dir, { record_id, minAgentSamples = 30, minBucketSamples = 12 } = {}) {
  const rid = requireText(record_id, "record_id");
  const signals = readLedger(dir, "agent-signals").filter((x) => x.payload.record_id === rid);
  if (!signals.length) throw new Error(`M4_HISTORY_REFUSED: no agent signals for record_id ${rid}`);
  const history = loadResolvedAgentSignalHistory(dir);
  const issued = [];
  const abstentions = [];
  for (const entry of signals) {
    const signal = entry.payload.signal;
    const result = calibrateAgentProbability(signal, history, { minAgentSamples, minBucketSamples });
    if (result.status !== "FORECAST") { abstentions.push({ signal_id: entry.payload.signal_id, ...result }); continue; }
    const write = appendExplicitForecast(dir, {
      record_id: rid,
      agent: result.agent,
      target: result.target,
      horizon: result.horizon,
      probability: result.probability,
      reference_price: result.reference_price,
      issued_at: result.issued_at,
      resolve_at: result.resolve_at,
      symbol: result.symbol,
      provenance: result.provenance
    });
    issued.push({ signal_id: entry.payload.signal_id, forecast_id: write.forecast_id, appended: write.appended, probability: result.probability, calibration: result.calibration });
  }
  return { record_id: rid, issued, abstentions };
}

export function appendTradeOutcome(dir, { record_id, pnl, regime = "UNKNOWN", closed_at, mode = "SHADOW" }) {
  const rid = requireText(record_id, "record_id");
  const normalizedMode = requireText(mode, "mode").toUpperCase();
  if (!["PAPER", "SHADOW"].includes(normalizedMode)) throw new Error("M4_HISTORY_REFUSED: trade outcomes must be PAPER or SHADOW");
  return appendLedgerEntry(dir, "trade-outcomes", {
    dedupe_key: rid,
    recorded_at: closed_at,
    payload: {
      record_id: rid,
      pnl: requireFinite(pnl, "pnl"),
      regime: requireText(regime, "regime"),
      closed_at: iso(closed_at, "closed_at"),
      mode: normalizedMode
    }
  });
}

export function appendSourceOutcome(dir, { signal_id, success, resolved_at }) {
  const id = requireText(signal_id, "signal_id");
  const signals = readLedger(dir, "source-signals");
  const signal = signals.find((x) => x.payload.signal_id === id);
  if (!signal) throw new Error(`M4_HISTORY_REFUSED: unknown signal_id ${id}`);
  return appendLedgerEntry(dir, "source-outcomes", {
    dedupe_key: id,
    recorded_at: resolved_at,
    payload: {
      signal_id: id,
      source: signal.payload.source,
      success: requireBinary(success, "success"),
      resolved_at: iso(resolved_at, "resolved_at")
    }
  });
}

export function loadForecastHistory(dir) {
  const forecasts = readLedger(dir, "forecasts");
  const outcomes = new Map(readLedger(dir, "forecast-outcomes").map((x) => [x.payload.forecast_id, x.payload]));
  return forecasts.flatMap((x) => {
    const resolved = outcomes.get(x.payload.forecast_id);
    if (!resolved) return [];
    return [{ forecast: clone(x.payload.forecast), outcome: resolved.outcome }];
  });
}

export function loadTradeHistory(dir) {
  return readLedger(dir, "trade-outcomes").map((x) => ({
    pnl: x.payload.pnl,
    regime: x.payload.regime,
    record_id: x.payload.record_id,
    mode: x.payload.mode
  }));
}

export function loadSourceHistory(dir) {
  return readLedger(dir, "source-outcomes").map((x) => ({ source: x.payload.source, success: x.payload.success }));
}

export function historySummary(dir) {
  const ledgers = ["cycles", "forecasts", "forecast-outcomes", "market-observations", "agent-signals", "agent-signal-outcomes", "source-signals", "source-outcomes", "trade-outcomes", "resolution-runs"];
  return Object.fromEntries(ledgers.map((ledger) => [ledger, readLedger(dir, ledger).length]));
}

export function runResearchCycleFromDecisionRecordV3WithHistory(record, { history_dir, previous_record = null, policy = {} } = {}) {
  const dir = requireText(history_dir, "history_dir");
  const adapted = adaptDecisionRecordV3(record, {
    previous_record,
    policy,
    forecast_history: loadForecastHistory(dir),
    source_history: loadSourceHistory(dir),
    trade_history: loadTradeHistory(dir)
  });
  const research = runResearchCycle(adapted.input);
  const cycle = {
    ...research,
    adapter: {
      version: adapted.adapter_version,
      source_record: adapted.source_record,
      availability: adapted.availability
    }
  };
  const persistence = persistResearchCycle(dir, { record, adapted, cycle });
  return { ...cycle, persistence };
}
