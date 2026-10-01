// Error codes for the isolated Muse adapter. Every failure maps to exactly one code.
// Messages are static or built from validated values only. They never contain credentials or raw payloads.
export const ErrorCode = Object.freeze({
  API_KEY_MISSING: 'API_KEY_MISSING',
  API_KEY_MALFORMED: 'API_KEY_MALFORMED',
  MODEL_ID_MISSING: 'MODEL_ID_MISSING',
  MODEL_ID_MALFORMED: 'MODEL_ID_MALFORMED',
  MODEL_ID_UNKNOWN: 'MODEL_ID_UNKNOWN',
  MODEL_BLOCKED_CONTRIBUTOR: 'MODEL_BLOCKED_CONTRIBUTOR',
  MODEL_MISMATCH: 'MODEL_MISMATCH',
  CONFIG_INVALID: 'CONFIG_INVALID',
  BASE_URL_BLOCKED: 'BASE_URL_BLOCKED',
  REQUEST_INVALID: 'REQUEST_INVALID',
  REQUEST_TOO_LARGE: 'REQUEST_TOO_LARGE',
  UNEXPECTED_SENSITIVE_FIELD: 'UNEXPECTED_SENSITIVE_FIELD',
  EXECUTABLE_INSTRUCTION_IN_REQUEST: 'EXECUTABLE_INSTRUCTION_IN_REQUEST',
  REAL_DATA_REFUSED: 'REAL_DATA_REFUSED',
  STALE_SNAPSHOT: 'STALE_SNAPSHOT',
  RATE_LIMITED_LOCAL: 'RATE_LIMITED_LOCAL',
  DAILY_CAP_REACHED: 'DAILY_CAP_REACHED',
  BUDGET_EXCEEDED: 'BUDGET_EXCEEDED',
  CIRCUIT_OPEN: 'CIRCUIT_OPEN',
  RATE_LIMITED: 'RATE_LIMITED',
  AUTH_FAILED: 'AUTH_FAILED',
  TIMEOUT: 'TIMEOUT',
  HTTP_ERROR: 'HTTP_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  RESPONSE_TOO_LARGE: 'RESPONSE_TOO_LARGE',
  RESPONSE_MALFORMED: 'RESPONSE_MALFORMED',
  RESPONSE_SCHEMA_INVALID: 'RESPONSE_SCHEMA_INVALID',
  RESPONSE_TRUNCATED: 'RESPONSE_TRUNCATED',
  FORBIDDEN_CONTENT: 'FORBIDDEN_CONTENT',
  TOOL_CALL_RETURNED: 'TOOL_CALL_RETURNED',
  MODEL_REFUSED: 'MODEL_REFUSED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  // M3B: gates for sanitized TCC snapshots. Every one of these fails BEFORE any network activity.
  APPROVAL_MISSING: 'APPROVAL_MISSING',
  APPROVAL_MISMATCH: 'APPROVAL_MISMATCH',
  APPROVAL_EXPIRED: 'APPROVAL_EXPIRED',
  APPROVAL_REUSED: 'APPROVAL_REUSED',
  PRIVACY_CONTROL_FAILED: 'PRIVACY_CONTROL_FAILED',
  AUDIT_FAILED: 'AUDIT_FAILED',
});

// Only transient service faults are retried (once, per config). Nothing here can create a trading action.
export const RETRYABLE = new Set([ErrorCode.TIMEOUT, ErrorCode.SERVICE_UNAVAILABLE]);

export class MuseError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MuseError';
    this.code = code;
    this.details = details;
  }
}

export const fail = (code, message, details = {}) => ({ ok: false, code, message, details });
export const ok = (value, extra = {}) => ({ ok: true, value, ...extra });
