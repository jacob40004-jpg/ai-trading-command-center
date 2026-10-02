import { EVIDENCE_PROVIDERS } from "./constants.js";
import { isoMs, round } from "./util.js";
import crypto from "node:crypto";

const TYPES = new Set(["FED", "CPI", "PCE", "NFP", "EARNINGS", "TREASURY", "GEOPOLITICAL", "POLICY", "BREAKING", "OTHER"]);
const SEVERITY = new Set(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);

export function normalizeEvent(event) {
  if (!event || typeof event !== "object") throw new TypeError("event is required");
  const type = String(event.type ?? "OTHER").toUpperCase();
  const severity = String(event.severity ?? "LOW").toUpperCase();
  const provider = String(event.provider ?? "MANUAL").toUpperCase();
  if (!TYPES.has(type)) throw new RangeError("unsupported event type");
  if (!SEVERITY.has(severity)) throw new RangeError("unsupported event severity");
  if (!EVIDENCE_PROVIDERS.includes(provider)) throw new RangeError("unsupported provider");
  const observed = new Date(isoMs(event.observed_at, "observed_at")).toISOString();
  const scheduled = event.scheduled_at == null ? null : new Date(isoMs(event.scheduled_at, "scheduled_at")).toISOString();
  const title = String(event.title ?? "").trim();
  if (!title) throw new TypeError("title is required");
  const confidence = event.confidence == null ? null : Number(event.confidence);
  if (confidence != null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) throw new RangeError("confidence must be 0..1");
  const canonical = JSON.stringify({ type, severity, provider, observed, scheduled, title: title.toLowerCase() });
  const id = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 20);
  return { id, type, severity, provider, observed_at: observed, scheduled_at: scheduled, title, confidence: confidence == null ? null : round(confidence, 4), research_only: true };
}

export function dedupeEvents(events) {
  const map = new Map();
  for (const raw of events ?? []) {
    const e = normalizeEvent(raw);
    if (!map.has(e.id)) map.set(e.id, e);
  }
  return [...map.values()].sort((a, b) => Date.parse(a.scheduled_at ?? a.observed_at) - Date.parse(b.scheduled_at ?? b.observed_at));
}
