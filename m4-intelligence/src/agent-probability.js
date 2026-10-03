import { SUPPORTED_FORECAST_TARGETS } from "./probabilistic.js";

export const AGENT_PROBABILITY_VERSION = "agent-probability-contract-1";
export const ELIGIBLE_DIRECTIONAL_AGENTS = Object.freeze(["ASTRA", "LYRA", "ATLAS", "SOL"]);

const KEY_BY_AGENT = Object.freeze({ ASTRA: "astra", LYRA: "lyra", ATLAS: "atlas", SOL: "sol" });
const DIRECTIONS = new Set(["BULLISH", "BEARISH", "NEUTRAL"]);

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

function round(value, digits = 6) {
  const f = 10 ** digits;
  return Math.round((value + Number.EPSILON) * f) / f;
}

export function strengthBucket(strength) {
  const x = finite(strength, "strength");
  if (x < 0 || x > 1) throw new RangeError("strength must be between 0 and 1");
  if (x < 0.25) return "0.00-0.25";
  if (x < 0.5) return "0.25-0.50";
  if (x < 0.75) return "0.50-0.75";
  return "0.75-1.00";
}

function extractOne(record, agentName, { target, horizon, resolveAt }) {
  const decision = record?.decision;
  const key = KEY_BY_AGENT[agentName];
  const raw = decision?.[key];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { agent: agentName, abstain: true, reason: "AGENT_OUTPUT_UNAVAILABLE" };
  }
  if (String(raw.status ?? "").toUpperCase() === "DATA UNAVAILABLE") {
    return { agent: agentName, abstain: true, reason: "SOURCE_DATA_UNAVAILABLE" };
  }
  const direction = String(raw.direction ?? "").toUpperCase();
  if (!DIRECTIONS.has(direction)) {
    return { agent: agentName, abstain: true, reason: "DIRECTION_UNAVAILABLE" };
  }
  const meta = raw.score_meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || meta.confidence_type !== "MODEL_SCORE") {
    return { agent: agentName, abstain: true, reason: "SCORE_METADATA_UNAVAILABLE" };
  }
  const scaleMax = Number(meta.scale_max);
  const confidence = Number(raw.confidence);
  if (!Number.isFinite(scaleMax) || scaleMax <= 0 || !Number.isFinite(confidence) || confidence < 0 || confidence > scaleMax) {
    return { agent: agentName, abstain: true, reason: "SIGNAL_STRENGTH_UNAVAILABLE" };
  }
  const referencePrice = Number(decision?.market?.spy);
  if (!Number.isFinite(referencePrice) || referencePrice <= 0) {
    return { agent: agentName, abstain: true, reason: "REFERENCE_PRICE_UNAVAILABLE" };
  }
  const issuedAt = iso(decision?.timestamp, "decision.timestamp");
  const resolveAtIso = iso(resolveAt, "resolve_at");
  if (new Date(resolveAtIso).getTime() <= new Date(issuedAt).getTime()) {
    throw new Error("M4_AGENT_FORECAST_REFUSED: resolve_at must be after decision timestamp");
  }
  const strength = round(confidence / scaleMax, 6);
  return {
    contract_version: AGENT_PROBABILITY_VERSION,
    agent: agentName,
    target,
    horizon,
    symbol: "SPY",
    direction,
    strength,
    strength_bucket: strengthBucket(strength),
    reference_price: referencePrice,
    issued_at: issuedAt,
    resolve_at: resolveAtIso,
    score_method: typeof meta.method === "string" ? meta.method : null,
    score_field: typeof meta.field === "string" ? meta.field : null,
    source_record_id: requireText(record?.id, "record.id"),
    provenance: "TCC_V3_AGENT_SIGNAL",
    abstain: false
  };
}

export function extractAgentProbabilitySignals(record, {
  resolve_at,
  horizon = "NEXT_REGULAR_CLOSE",
  target = SUPPORTED_FORECAST_TARGETS.SPY_PRICE_ABOVE_REFERENCE_AT
} = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new TypeError("record must be an object");
  if (record.schema !== 3) throw new Error("M4_AGENT_FORECAST_REFUSED: schema must equal 3");
  if (!record.decision || typeof record.decision !== "object" || Array.isArray(record.decision)) throw new Error("M4_AGENT_FORECAST_REFUSED: decision missing");
  if (!Object.values(SUPPORTED_FORECAST_TARGETS).includes(target)) throw new Error(`M4_AGENT_FORECAST_REFUSED: unsupported target ${target}`);
  const hz = requireText(horizon, "horizon");
  if (resolve_at == null) throw new TypeError("resolve_at is required");
  const signals = [];
  const abstentions = [];
  for (const name of ELIGIBLE_DIRECTIONAL_AGENTS) {
    const x = extractOne(record, name, { target, horizon: hz, resolveAt: resolve_at });
    if (x.abstain) abstentions.push(x); else signals.push(x);
  }
  return { contract_version: AGENT_PROBABILITY_VERSION, signals, abstentions };
}

export function calibrateAgentProbability(signal, resolvedSignalHistory, {
  minAgentSamples = 30,
  minBucketSamples = 12,
  priorAlpha = 1,
  priorBeta = 1
} = {}) {
  if (!signal || typeof signal !== "object" || signal.abstain) throw new TypeError("signal must be an eligible agent signal");
  if (!Array.isArray(resolvedSignalHistory)) throw new TypeError("resolvedSignalHistory must be an array");
  for (const [n, v] of [["minAgentSamples", minAgentSamples], ["minBucketSamples", minBucketSamples]]) {
    if (!Number.isInteger(v) || v < 1) throw new RangeError(`${n} must be a positive integer`);
  }
  for (const [n, v] of [["priorAlpha", priorAlpha], ["priorBeta", priorBeta]]) {
    if (!Number.isFinite(v) || v <= 0) throw new RangeError(`${n} must be > 0`);
  }
  const comparable = resolvedSignalHistory.filter((r) =>
    r?.signal?.agent === signal.agent &&
    r?.signal?.target === signal.target &&
    r?.signal?.horizon === signal.horizon &&
    (r.outcome === 0 || r.outcome === 1)
  );
  if (comparable.length < minAgentSamples) {
    return { status: "ABSTAIN", reason: "INSUFFICIENT_AGENT_HISTORY", agent: signal.agent, n_agent: comparable.length, n_bucket: 0 };
  }
  const bucket = comparable.filter((r) =>
    r.signal.direction === signal.direction && r.signal.strength_bucket === signal.strength_bucket
  );
  if (bucket.length < minBucketSamples) {
    return { status: "ABSTAIN", reason: "INSUFFICIENT_BUCKET_HISTORY", agent: signal.agent, n_agent: comparable.length, n_bucket: bucket.length };
  }
  const yes = bucket.reduce((n, r) => n + Number(r.outcome), 0);
  const probability = round((yes + priorAlpha) / (bucket.length + priorAlpha + priorBeta), 6);
  return {
    status: "FORECAST",
    agent: signal.agent,
    target: signal.target,
    horizon: signal.horizon,
    probability,
    reference_price: signal.reference_price,
    issued_at: signal.issued_at,
    resolve_at: signal.resolve_at,
    symbol: signal.symbol,
    provenance: "EMPIRICAL_AGENT_CALIBRATION_V1",
    calibration: {
      method: "beta_binomial_bucket_v1",
      direction: signal.direction,
      strength_bucket: signal.strength_bucket,
      n_agent: comparable.length,
      n_bucket: bucket.length,
      observed_above_count: yes,
      prior_alpha: priorAlpha,
      prior_beta: priorBeta
    }
  };
}
