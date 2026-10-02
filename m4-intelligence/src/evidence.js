import crypto from "node:crypto";
import { EVIDENCE_PROVIDERS } from "./constants.js";
import { isoMs, round } from "./util.js";

export function normalizeEvidence(raw) {
  if (!raw || typeof raw !== "object") throw new TypeError("evidence is required");
  const provider = String(raw.provider ?? "MANUAL").toUpperCase();
  if (!EVIDENCE_PROVIDERS.includes(provider)) throw new RangeError("unsupported evidence provider");
  const observed = new Date(isoMs(raw.observed_at, "observed_at")).toISOString();
  const kind = String(raw.kind ?? "OBSERVATION").toUpperCase();
  const summary = String(raw.summary ?? "").trim();
  if (!summary) throw new TypeError("summary is required");
  const confidence = raw.confidence == null ? null : Number(raw.confidence);
  if (confidence != null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) throw new RangeError("confidence must be 0..1");
  const payload = { provider, observed_at: observed, kind, summary, confidence: confidence == null ? null : round(confidence, 4) };
  const evidence_id = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 20);
  return { evidence_id, ...payload, advisory_only: true, can_override_trade_gate: false };
}
