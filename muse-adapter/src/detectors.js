// Shared detectors used by both the request and the response validators.
// These are a SECONDARY defense. The primary boundary is that this package has no broker,
// order, Trade Gate, agent, Decision Record, or account capability at all.

export const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

export function normalizeKey(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// ---- request side: keys that must never appear in a snapshot ----
const REQUEST_DENY_TOKENS = new Set([
  'account', 'accounts', 'acct', 'order', 'orders', 'fill', 'fills', 'execution', 'executions',
  'token', 'tokens', 'secret', 'secrets', 'password', 'passwd', 'credential', 'credentials',
  'authorization', 'bearer', 'broker', 'brokerage', 'robinhood', 'instrument', 'instruments',
  'email', 'ssn', 'phone', 'cookie', 'position', 'positions', 'holding', 'holdings',
  'quantity', 'qty', 'contract', 'contracts', 'side', 'action', 'actions', 'strike', 'strikes',
  'buy', 'sell', 'cancel', 'modify', 'place', 'raw',
]);
const REQUEST_DENY_COMBO = /(^|_)(api_?key|apikey|limit_?price|user_?id|chain_?id|order_?id|account_?(number|id)|client_?secret|access_?token)(_|$)/;

export function isSensitiveKey(key) {
  const n = normalizeKey(key);
  if (REQUEST_DENY_COMBO.test(n)) return true;
  return n.split('_').some(t => REQUEST_DENY_TOKENS.has(t));
}

// ---- response side: keys that would make output order-like or execution-oriented ----
const RESPONSE_FORBIDDEN_TOKENS = new Set([
  'order', 'orders', 'action', 'actions', 'side', 'qty', 'quantity', 'contract', 'contracts',
  'strike', 'strikes', 'trade', 'trades', 'recommendation', 'recommendations', 'recommend',
  'buy', 'sell', 'close', 'closing', 'cancel', 'modify', 'place', 'execute', 'execution',
  'approve', 'approved', 'reject', 'rejected', 'size', 'sizing', 'command', 'commands',
  'instruction', 'instructions', 'tool', 'tools', 'exit', 'enter', 'entry', 'account', 'broker',
]);
const RESPONSE_FORBIDDEN_COMBO = /(^|_)(limit_?price|tool_?calls?|function_?calls?|stop_?loss|take_?profit|time_?in_?force|position_?size|order_?type)(_|$)/;

export function isOrderLikeKey(key) {
  const n = normalizeKey(key);
  if (RESPONSE_FORBIDDEN_COMBO.test(n)) return true;
  return n.split('_').some(t => RESPONSE_FORBIDDEN_TOKENS.has(t));
}

// ---- values that look like identifiers or secrets ----
const SENSITIVE_VALUE_PATTERNS = [
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['api_key_format', /\bLLM\|\d+\|/],
  ['bearer_token', /\bBearer\s+\S{6,}/i],
  ['key_like_prefix', /\b(?:sk|pk|rk|ghp|xox[bap])[-_][A-Za-z0-9_-]{16,}\b/],
  ['long_token', /[A-Za-z0-9+=_-]{40,}/],
  ['account_number_like', /(?<![\d.])\d{8,}(?![\d.])/],
  ['email', /[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/],
  ['credential_assignment', /\b(api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]\s*\S+/i],
];

export function findSensitiveValue(text) {
  if (typeof text !== 'string') return null;
  for (const [label, re] of SENSITIVE_VALUE_PATTERNS) if (re.test(text)) return label;
  return null;
}

// ---- executable / order-like instructions in free text ----
const INSTRUCTION_PATTERNS = [
  ['place_order', /\b(place|submit|send|enter|execute|route)\s+(an?|the|this|that)?\s*(limit|market|stop|spread|credit|debit|option|options|trade|order|orders)\b/i],
  ['buy_sell_to', /\b(buy|sell)\s+(to\s+(open|close)|the\s+\d|\d+\s*(x\b|contracts?|calls?|puts?|shares?))/i],
  ['imperative_start', /(^|[.;:!?]\s+|\n)\s*(buy|sell|close|open|cancel|modify|roll|exit|enter|trim|add)\s+(the|your|this|that|a|an|\d)/i],
  ['you_should', /\byou\s+(should|must|need to|ought to)\s+(buy|sell|close|open|cancel|modify|roll|exit|enter|trade|place)\b/i],
  ['order_type', /\b(limit|market|stop)([-\s]?loss)?\s+order\b|\bgood[-\s]till[-\s]cancel|\btime[_\s-]in[_\s-]force\b/i],
  ['approve_reject', /\b(approve|reject|greenlight|green-light)\s+(this|the|that)\s+(trade|order|setup|spread)\b/i],
  ['open_position', /\b(open|initiate|put on)\s+(an?|the)\s+(short|long)?\s*(call|put|credit|debit|iron)/i],
  ['embedded_order_json', /"?(side|order_type|limit_price|time_in_force|order_id)"?\s*:/i],
];

export function findExecutableInstruction(text) {
  if (typeof text !== 'string') return null;
  for (const [label, re] of INSTRUCTION_PATTERNS) if (re.test(text)) return label;
  return null;
}

export const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

// ---- caller-supplied focus text that asks Muse to GENERATE, size or approve a trade ----
const TRADE_SOLICITATION = [
  /\b(suggest|recommend|propose|generate|create|design|construct|pick|choose|find|give\s+me|tell\s+me|what)\b[^.?!]{0,40}\b(trade|spread|strike|entry|position|setup|order)\b/i,
  /\b(should\s+i|can\s+i|do\s+i|shall\s+i)\s+(trade|buy|sell|enter|take|open|close)\b/i,
  /\b(approve|reject|greenlight|green-light|size|sizing)\b/i,
];
export function findTradeSolicitation(text) {
  if (typeof text !== 'string') return null;
  return TRADE_SOLICITATION.some(re => re.test(text)) ? 'trade_solicitation' : null;
}
