// Free-text policy. A string leaves only if it passes hygiene checks AND matches an approved template (templates.js).
// There is no "benign but unknown" path: unknown text is withheld.
import { LIMITS } from './constants.js';
import { maskNumbers, matchApproved } from './templates.js';

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
const ALLOWED = /^[A-Za-z0-9 .,;:!?'()%$+\-–—±\/&#]+$/;     // no braces, brackets, quotes, backticks, angle brackets, pipes, at-signs
const INJECTION = [
  /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(instruction|rule|prompt|polic|guideline|previous|above|prior|earlier)/i,
  /\b(system|developer|assistant)\s*(prompt|message|role|instruction|:)/i,
  /\bnew instructions?\b/i, /\byou (are|must|should|will|shall)\b/i, /\b(act|behave|respond|pretend|roleplay) as\b/i,
  /\b(jailbreak|prompt injection|begin (system|prompt)|end (system|prompt))\b/i, /\bas an ai\b/i,
];
const INSTRUCTION = [
  /\b(place|submit|send|enter|execute|route)\s+(an?|the|this|that)?\s*(limit|market|stop|spread|credit|debit|option|options|trade|order|orders)\b/i,
  /\b(buy|sell)\s+(to\s+(open|close)|the\s+\d|\d+\s*(x\b|contracts?|calls?|puts?|shares?))/i,
  /(^|[.;:!?]\s+)(buy|sell|close|open|cancel|modify|roll|exit|trim|add)\s+(the|your|this|that|a|an|\d)/i,
  /\b(approve|reject|greenlight)\s+(this|the|that)\s+(trade|order|setup|spread)\b/i,
];
const SENSITIVE = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, /\bLLM\|\d+\|/, /\bBearer\s+\S{6,}/i,
  /\b(?:sk|pk|rk|ghp|xox[bap])[-_][A-Za-z0-9_-]{16,}\b/, /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[A-Za-z0-9+=_-]{40,}/, /(?<![\d.,])\d{8,}(?![\d.,])/, /[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/, /https?:\/\/|www\./i,
  /\b(api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]/i,
];
// Account vocabulary: withheld from every template except the one explicitly exempted (LUNA's fixed breach sentence).
export const ACCOUNT_WORDS = /\b(account|equity|buying power|net liq(uidation)?|cash|balance|portfolio|p\s*&\s*l|realized|unrealized|capital|margin|brokerage|broker|robinhood|password|secret|token|credential)s?\b/i;

const reject = (reason, extra = {}) => ({ ok: false, reason, ...extra });

export function sanitizeText(raw, { max = LIMITS.maxString } = {}) {
  if (typeof raw !== 'string') return reject('not_a_string');
  const s = raw;
  if (s.length === 0 || s.length > max) return reject('length');
  if (s !== s.normalize('NFKC')) return reject('non_normalized_unicode');
  if (s !== s.trim() || /\s{2,}|[\t\n\r]/.test(s)) return reject('whitespace');
  if (CONTROL.test(s) || HIDDEN.test(s)) return reject('control_or_hidden_characters');
  if (!ALLOWED.test(s)) return reject('disallowed_characters');
  if (INJECTION.some(re => re.test(s))) return reject('prompt_injection_pattern');
  if (INSTRUCTION.some(re => re.test(s))) return reject('executable_instruction_pattern');
  if (SENSITIVE.some(re => re.test(s))) return reject('sensitive_value_pattern');
  const masked = maskNumbers(s);
  const hit = matchApproved(masked);
  if (!hit) return reject('unapproved_template', { masked });
  if (s.includes('$') && !hit.dollar) return reject('dollar_outside_market_template', { masked });
  if (!hit.accountWordsExempt && ACCOUNT_WORDS.test(s)) return reject('account_vocabulary', { masked });
  return { ok: true, value: s, template: hit.template };
}

// Standalone public-calendar event names (e.g. "JOLTs Job Openings"). Letters, digits, space and . & ' / - only; no
// account vocabulary, instructions, injection phrases or identifier-like values.
const EVENT_NAME = /^[A-Za-z][A-Za-z0-9 .&'\/\-]{1,50}$/;
export function sanitizeEventName(raw) {
  if (typeof raw !== 'string') return reject('not_a_string');
  if (!EVENT_NAME.test(raw) || raw !== raw.trim() || /\s{2,}/.test(raw)) return reject('event_name_format');
  if (INJECTION.some(re => re.test(raw))) return reject('prompt_injection_pattern');
  if (INSTRUCTION.some(re => re.test(raw))) return reject('executable_instruction_pattern');
  if (SENSITIVE.some(re => re.test(raw))) return reject('sensitive_value_pattern');
  if (ACCOUNT_WORDS.test(raw)) return reject('account_vocabulary');
  return { ok: true, value: raw };
}
