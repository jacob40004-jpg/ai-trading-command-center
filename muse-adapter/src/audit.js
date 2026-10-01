// Isolated adapter audit record (M2). Separate from, and never written into, TCC Decision Records.
// Records contain only hashes and metadata. Never API keys, real account or order IDs, raw broker data,
// snapshot contents or raw model text.
import { createHash, randomBytes } from 'node:crypto';
import { scrub } from './redact.js';
import { deepFreeze } from './structure.js';

export const AUDIT_SCHEMA_VERSION = 1;

const FIELDS = [
  'audit_id', 'audit_schema_version', 'adapter_version', 'data_origin',
  'request_timestamp', 'response_timestamp', 'latency_ms',
  'snapshot_id', 'snapshot_hash', 'mode',
  'provider', 'api', 'tier', 'model_id_configured', 'model_id_returned',
  'prompt_version', 'prompt_sha256', 'schema_version', 'validator_versions',
  'outcome', 'validation_result', 'failure_code', 'failure_reason',
  'attempts', 'cache_hit', 'cache_age_ms', 'request_bytes', 'response_bytes',
  'token_usage', 'estimated_cost_usd', 'tools_enabled', 'response_hash',
];

export function canonicalJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}
export const sha256 = s => createHash('sha256').update(s).digest('hex');

const printable = (s, n = 64) => (typeof s === 'string' ? s.replace(/[^\x20-\x7e]/g, '?').slice(0, n) : s == null ? null : '[non-string]');

export function buildAuditRecord(fields, secrets = []) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const raw = {
    audit_id: `AUD-${stamp}-${randomBytes(4).toString('hex')}`,
    audit_schema_version: AUDIT_SCHEMA_VERSION,
    tools_enabled: [],
    ...fields,
  };
  raw.model_id_configured = printable(raw.model_id_configured);
  raw.model_id_returned = printable(raw.model_id_returned);
  if (typeof raw.failure_reason === 'string') raw.failure_reason = raw.failure_reason.slice(0, 300);
  const picked = {};
  for (const k of FIELDS) picked[k] = raw[k] === undefined ? null : raw[k];
  picked.tools_enabled = []; // by construction: this adapter never enables a tool
  return deepFreeze(scrub(picked, secrets));
}

export class AuditLog {
  #records = [];
  append(record) { this.#records.push(record); return record; }
  records() { return Object.freeze([...this.#records]); }
  get size() { return this.#records.length; }
  toJsonLines() { return this.#records.map(r => JSON.stringify(r)).join('\n'); }
}

// ---------------------------------------------------------------------------------------------------------------------
// M3B: audit record v2 for sanitized TCC snapshots. Metadata and hashes ONLY: never the snapshot, the prompt, the
// completion, the API key, credentials, or any account or broker identifier. Two phases per request:
// PRE_SEND (written before any network activity; failure blocks the send) and FINAL.
export const TCC_AUDIT_SCHEMA_VERSION = 2;
export const TCC_AUDIT_FIELDS = Object.freeze([
  'audit_id', 'audit_schema_version', 'audit_phase', 'adapter_version', 'tcc_path_version', 'data_origin',
  'request_timestamp', 'response_timestamp', 'latency_ms',
  'snapshot_id', 'snapshot_sha256', 'snapshot_schema', 'snapshot_schema_version', 'snapshot_bytes', 'freshness_age_s',
  'mode', 'declared_prompt_version', 'prompt_version_used', 'prompt_sha256',
  'provider', 'api', 'tier', 'model_id_configured', 'model_id_returned', 'endpoint',
  'request_payload_sha256', 'request_bytes', 'response_bytes',
  'approval_id', 'approval_bound',
  'store_false_sent', 'store_false_status', 'tools_enabled', 'tool_fields_sent',
  'retries_allowed', 'attempts', 'cache_used',
  'outcome', 'failure_code', 'failure_reason', 'validation_result',
  'http_status', 'provider_request_id', 'finish_reason', 'tool_calls_count',
  'token_usage', 'estimated_cost_usd', 'response_hash', 'validator_versions',
]);

export function buildTccAuditRecord(fields, secrets = []) {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const raw = { audit_id: `AUD-${stamp}-${randomBytes(4).toString('hex')}`, audit_schema_version: TCC_AUDIT_SCHEMA_VERSION, ...fields };
  raw.model_id_configured = printable(raw.model_id_configured);
  raw.model_id_returned = printable(raw.model_id_returned);
  if (typeof raw.failure_reason === 'string') raw.failure_reason = raw.failure_reason.slice(0, 300);
  const picked = {};
  for (const k of TCC_AUDIT_FIELDS) picked[k] = raw[k] === undefined ? null : raw[k];
  picked.tools_enabled = [];          // by construction
  picked.tool_fields_sent = false;    // the body whitelist makes a tool field impossible
  return deepFreeze(scrub(picked, secrets));
}
