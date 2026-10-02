// Defense in depth on the FINISHED outbound object. The builder only copies named fields, so these checks should never
// fire; they exist so that a future bug cannot turn into a leak. Keys and values are scanned recursively.
// Schema-v3 INPUT vocabulary: account-dollar / identity key names (snake_case after normalizeKey). Used by v3.js to refuse a
// record that carries any of them outside the approved paths in constants.js. Frozen so it cannot be narrowed at runtime.
export const V3_SENSITIVE_KEYS = Object.freeze(['equity', 'equity_cents', 'buying_power', 'balance', 'balances', 'cash', 'margin', 'net_liq', 'open_pl', 'pnl',
  'realized_pl', 'unrealized_pl', 'max_loss', 'max_loss_cents', 'existing_max_loss_cents', 'proposed_max_loss_cents', 'total_max_loss_cents', 'max_profit',
  'open_max_loss', 'proposed_size', 'side_exposure_cents', 'collateral', 'account_number', 'account_id', 'broker', 'broker_id', 'robinhood', 'robinhood_id']);
export function normalizeKey(key) {
  return String(key).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
// Tokens that may never appear in an outbound key name (account, credential, identity, broker, order and money vocabulary).
const DENY = new Set([
  'account', 'accounts', 'acct', 'equity', 'balance', 'balances', 'buying', 'cash', 'margin', 'liquidation', 'netliq', 'nav',
  'pnl', 'realized', 'unrealized', 'brokerage', 'broker', 'robinhood', 'credential', 'credentials', 'token', 'tokens', 'secret', 'secrets',
  'password', 'passwd', 'authorization', 'bearer', 'cookie', 'cookies', 'apikey', 'user', 'userid', 'username', 'email', 'phone', 'ssn', 'address',
  'path', 'file', 'filesystem', 'env', 'environment', 'hostname',
  'order', 'orders', 'fill', 'fills', 'execution', 'executions', 'instrument', 'instruments', 'position', 'positions', 'holding', 'holdings',
  'quantity', 'qty', 'contract', 'contracts', 'side', 'action', 'actions', 'strike', 'strikes', 'buy', 'sell', 'cancel', 'modify', 'place', 'raw',
]);
const DENY_COMBO = /(^|_)(api_?key|access_?token|client_?secret|user_?id|account_?(number|id)|order_?id|limit_?price|max_?(loss|profit)|buying_?power|net_?liq|open_?pl|equity_?usd)(_|$)/;
export function isDeniedKey(key) {
  const n = normalizeKey(key);
  return DENY_COMBO.test(n) || n.split('_').some(t => DENY.has(t));
}
const VALUE_PATTERNS = [
  ['uuid', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i], ['meta_key', /\bLLM\|\d+\|/], ['bearer', /\bBearer\s+\S{6,}/i],
  ['vendor_key', /\b(?:sk|pk|rk|ghp|xox[bap])[-_][A-Za-z0-9_-]{16,}\b/], ['aws_key', /AKIA[0-9A-Z]{16}/], ['pem', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['long_token', /[A-Za-z0-9+=_-]{40,}/], ['long_digits', /(?<![\d.,])\d{8,}(?![\d.,])/], ['email', /[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/], ['url', /https?:\/\/|www\./i],
  ['credential_assignment', /\b(api[_-]?key|secret|password|passwd|token|authorization)\s*[:=]/i],
  ['filesystem_path', /(^|\s)(\/(home|root|etc|usr|var|mnt|tmp|Users)\/|[A-Za-z]:\\)/],
];

// Returns a list of violations: [{path, kind, detail}]. Never returns values.
export function scanOutput(value) {
  const found = [];
  const walk = (v, path, key) => {
    if (typeof v === 'string') {
      for (const [kind, re] of VALUE_PATTERNS) if (re.test(v)) found.push({ path, kind: `value:${kind}` });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, key));
    else if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) {
        if (isDeniedKey(k)) found.push({ path: `${path}.${k}`, kind: 'key:denied' });
        walk(v[k], `${path}.${k}`, k);
      }
    }
  };
  walk(value, '$', '');
  return found;
}
