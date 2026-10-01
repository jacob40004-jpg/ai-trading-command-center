// M3B: the adapter's OWN copy of the approved-text policy for sanitized TCC snapshots (design option B).
// It is deliberately duplicated, not imported, so the adapter validates independently across the trust boundary.
// test/12-tcc-parity.test.js proves this copy and the M3A generator's copy agree (template set and behaviour).
//
// A free-text value is accepted only if it passes hygiene checks AND, after masking numbers as "#", equals one of the
// templates the TCC itself generates. There is no "looks harmless" path: unknown text is rejected.
import { TCC_ACCOUNT_WORDS, TCC_INJECTION, TCC_EXTRA_SENSITIVE, TCC_DATA_MARKERS, findSensitiveValue, findExecutableInstruction } from './detectors.js';

export const TCC_TEXT_POLICY_VERSION = 'tcc-text-policy-adapter-1';

const ASTRA = [
  'Above #-day average (#)', 'Below #-day average (#)', '#-day average rising (# over # sessions)', '#-day average falling (# over # sessions)',
  '#-day above #-day (#)', '#-day below #-day (#)', 'Holding above VWAP #', 'Trading below VWAP #', '#-day momentum #%',
  'Daily RSI #: overbought', 'Daily RSI #: oversold', 'Daily RSI #: neutral', 'At #% of the #-day range (#–#)',
  'Equal-weight (RSP) leading SPY by # pts', 'Equal-weight (RSP) lagging SPY by # pts', 'TradingView {TF} technicals: {REC} (#)',
  'Above the #-min Supertrend (#, Twelve Data)', 'Below the #-min Supertrend (#, Twelve Data)',
];
const LYRA = [
  'Put/call volume # (#-#-#, ±$# strikes)', 'Put/call open interest #', 'Largest call OI overhead at # (# contracts)', 'Largest put OI below at # (# contracts)',
  'Put skew # vol pts at ±# expected move', 'Volume above open interest at #C (# vs #)', 'Volume above open interest at #P (# vs #)',
  'ATM implied vol #%, expected move ±$# to #-#-#',
];
const ATLAS = [
  '#-year yield #% (#bp, #-#-#)', '#-year at or above #%: rate pressure on equities', 'Dollar proxy UUP #%', 'Oil proxy USO #%', 'WTI crude $# (EIA, #-#-#)',
  'News tone on SPY # over # articles (# days)', 'High-impact release within #h: {EVENT}',
  'Next scheduled: {EVENT} ({DOW}, {MON} # #:# {AMPM} ET)', 'Next scheduled: {EVENT} ({DOW}, {MON} #)', 'No high-impact release in the stored calendar for # days',
];
const NYX = [
  'Extended $# (# ATR) above VWAP', 'Stretched # ATR above the #-day average', 'Resistance # is only $# away (# {TOUCH})', 'Failed push: traded # into resistance, now #',
  'Daily RSI # overbought', 'Daily RSI # oversold', 'Momentum slowing: #-day change #% vs #% before', 'VIX up #% today (volatility expanding)',
  'Narrow participation: RSP lagging SPY', 'Above the upper #-min Bollinger band (#): stretched intraday', 'Below the lower #-min Bollinger band (#): stretched intraday',
  'TradingView #-min technicals disagree ({REC})', 'Put skew steep (# vol pts): hedging demand', 'Support # is only $# below (# {TOUCH})',
  'Failed breakdown: dipped to #, now back above', 'VIX down #% (fear easing)', 'Price reclaimed VWAP #', 'Broad participation: RSP leading SPY',
  'Range top test: a break of # ends the range thesis', 'Range floor test: a break of # ends the range thesis', 'Trend efficiency #%: price is moving directionally',
  'VIX moved #% today', 'Within #% of the #-week high: breakout risk', 'Catalyst inside #h: {EVENT}',
];
const STATEMENTS = [
  'No live price.', 'Structure is mixed: trend signals conflict, no clear direction.', 'Options chain unavailable.', 'Positioning is balanced; no strong derivatives signal.',
  'Positioning leans supportive (call-leaning flow / put support).', 'Positioning leans defensive (put demand / call OI overhead).', 'Event risk: {EVENT} within # hours.',
  'Macro backdrop is a headwind.', 'Macro backdrop is supportive.', 'No dominant macro driver right now.', 'Nothing to test without live data.',
  'Attack succeeds: the thesis is weakened by current evidence.', 'Partial: the thesis is challenged but not broken.', 'Attack unsuccessful: insufficient evidence to invalidate the thesis.',
  'No contradicting evidence found in current data.', 'Daily close below #', 'Daily close above #', 'Close outside #–#', 'Break of nearest support (unavailable)',
  'Break of nearest resistance (unavailable)', 'Range edges unavailable', 'No open positions.', 'Account risk breach: max loss exceeds equity.',
  'At least one position is in critical territory.', 'Position risk is elevated.', 'Position risk is contained.', 'Bullish and bearish signals offset (weight # vs #)',
];
export const TCC_TEMPLATES = Object.freeze([...ASTRA, ...LYRA, ...ATLAS, ...NYX, ...STATEMENTS]);
export const TCC_DOLLAR_TEMPLATES = Object.freeze(['Put/call volume # (#-#-#, ±$# strikes)', 'ATM implied vol #%, expected move ±$# to #-#-#', 'WTI crude $# (EIA, #-#-#)',
  'Extended $# (# ATR) above VWAP', 'Resistance # is only $# away (# {TOUCH})', 'Support # is only $# below (# {TOUCH})']);
export const TCC_ACCOUNT_WORD_EXEMPT = Object.freeze(['Account risk breach: max loss exceeds equity.']);

const SLOTS = {
  '{EVENT}': "[A-Za-z#][A-Za-z# .&'\\/\\-]{1,50}", '{REC}': '(?:STRONG BUY|BUY|NEUTRAL|SELL|STRONG SELL)', '{TF}': '(?:#-min|daily)',
  '{DOW}': '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)', '{MON}': '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)', '{AMPM}': '(?:AM|PM)', '{TOUCH}': 'touch(?:es)?',
};
const esc = s => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
const compile = (t, flags = '') => new RegExp(`^${t.split(/(\{[A-Z]+\})/).map(p => SLOTS[p] ?? esc(p)).join('')}$`, flags);
const COMPILED = TCC_TEMPLATES.map(t => ({ t, rx: compile(t), dollar: t.includes('$'), exempt: TCC_ACCOUNT_WORD_EXEMPT.includes(t) }));
const ASTRA_LOWER = ASTRA.map(t => compile(t, 'i'));

export function maskNumbers(s) { return s.replace(/(?<![\w#])[+\-−]?\d+(?:[.,]\d+)*|\d+(?:[.,]\d+)*/g, '#'); }

function astraThesis(masked) {
  const m = masked.match(/^Structure (bullish|bearish): (.+)\.$/);
  if (!m) return false;
  const parts = m[2].split('; ');
  return parts.length >= 1 && parts.length <= 2 && parts.every(p => ASTRA_LOWER.some(rx => rx.test(p)));
}
function matchTemplate(masked) {
  for (const c of COMPILED) if (c.rx.test(masked)) return c;
  if (astraThesis(masked)) return { t: 'ASTRA composed thesis', dollar: false, exempt: false };
  return null;
}

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;
const ALLOWED_CHARS = /^[A-Za-z0-9 .,;:!?'()%$+\-–—±\/&#]+$/;   // no < > { } [ ] quotes backticks | @ \
const bad = reason => ({ ok: false, reason });

export function checkTccText(s, max = 240) {
  if (typeof s !== 'string') return bad('not_a_string');
  if (s.length === 0 || s.length > max) return bad('length');
  if (s !== s.normalize('NFKC')) return bad('non_normalized_unicode');
  if (s !== s.trim() || /\s{2,}|[\t\n\r]/.test(s)) return bad('whitespace');
  if (CONTROL.test(s) || HIDDEN.test(s)) return bad('control_or_hidden_characters');
  if (!ALLOWED_CHARS.test(s)) return bad('disallowed_characters');
  if (TCC_DATA_MARKERS.test(s)) return bad('data_marker');
  if (TCC_INJECTION.some(re => re.test(s))) return bad('prompt_injection_pattern');
  if (findExecutableInstruction(s)) return bad('executable_instruction_pattern');
  if (findSensitiveValue(s) || TCC_EXTRA_SENSITIVE.some(re => re.test(s)) || /https?:\/\/|www\./i.test(s)) return bad('sensitive_value_pattern');
  const hit = matchTemplate(maskNumbers(s));
  if (!hit) return bad('unapproved_template');
  if (s.includes('$') && !hit.dollar) return bad('dollar_outside_market_template');
  if (!hit.exempt && TCC_ACCOUNT_WORDS.test(s)) return bad('account_vocabulary');
  return { ok: true };
}

// Public calendar event names ("JOLTs Job Openings").
const EVENT_NAME = /^[A-Za-z][A-Za-z0-9 .&'\/\-]{1,50}$/;
export function checkTccEventName(s) {
  if (typeof s !== 'string' || !EVENT_NAME.test(s) || s !== s.trim() || /\s{2,}/.test(s)) return bad('event_name_format');
  if (TCC_DATA_MARKERS.test(s)) return bad('data_marker');
  if (TCC_INJECTION.some(re => re.test(s))) return bad('prompt_injection_pattern');
  if (findExecutableInstruction(s)) return bad('executable_instruction_pattern');
  if (findSensitiveValue(s) || TCC_EXTRA_SENSITIVE.some(re => re.test(s))) return bad('sensitive_value_pattern');
  if (TCC_ACCOUNT_WORDS.test(s)) return bad('account_vocabulary');
  return { ok: true };
}

// Upper-case regime labels: letters, space, "/" and "-" only (no digits, so no number can ride in a label), no account words.
const LABEL = /^[A-Z][A-Z \/\-]{1,31}$/;
export const checkTccLabel = s => typeof s === 'string' && LABEL.test(s) && !TCC_ACCOUNT_WORDS.test(s);
