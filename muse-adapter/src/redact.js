// Credential handling and log scrubbing. No credential may reach a log, an audit record, or an error message.
import { inspect } from 'node:util';

const MASK = '[REDACTED]';

export class Secret {
  #value;
  constructor(value) { this.#value = String(value); }
  reveal() { return this.#value; }            // the ONLY way to read it; used only by the API client when building the auth header
  get length() { return this.#value.length; }
  toString() { return MASK; }
  toJSON() { return MASK; }
  [inspect.custom]() { return MASK; }
}

const PATTERNS = [
  /LLM\|\d+\|[^\s"'`,;]+/g,                                         // Meta Model API key format
  /Bearer\s+[A-Za-z0-9._~+\/=|-]{6,}/gi,
  /\b(?:sk|pk|rk|ghp|xox[bap])[-_][A-Za-z0-9_-]{16,}\b/g,
];
const ASSIGNMENT = /\b(api[_-]?key|authorization|token|secret|password|passwd)(\s*[:=]\s*)(\S+)/gi;
// Credential-NAMED keys only. Usage counters such as token_usage or prompt_tokens are not credentials.
const CRED_KEY = /(api[_-]?key|authorization|secret|password|passwd|credential|bearer|(?:access|auth|refresh|session)[_-]?token)|^token$/i;

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function redactText(text, secrets = []) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 6) out = out.replace(new RegExp(escapeRe(s), 'g'), MASK);
  }
  for (const p of PATTERNS) out = out.replace(p, MASK);
  out = out.replace(ASSIGNMENT, (_m, k, sep) => `${k}${sep}${MASK}`);
  return out;
}

// Deep, cycle-safe copy with every string redacted and credential-named keys masked.
export function scrub(value, secrets = [], depth = 0, seen = new WeakSet()) {
  if (value instanceof Secret) return MASK;
  if (typeof value === 'string') return redactText(value, secrets);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 8 || seen.has(value)) return '[TRUNCATED]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(v => scrub(v, secrets, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = CRED_KEY.test(k) ? MASK : scrub(v, secrets, depth + 1, seen);
  }
  return out;
}

export const REDACTION_MASK = MASK;
