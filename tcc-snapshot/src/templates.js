// APPROVED TEXT TEMPLATES.
// The OS builds every agent sentence from fixed JavaScript template literals (see index.html: scout, optionsAgent,
// macroAgent, skeptic, watcher, council). Free text is only allowed out of the TCC if, after masking numbers as "#",
// it equals one of these templates. Anything else is WITHHELD (fail closed): this stops a hidden number or an injected
// sentence riding inside an otherwise permitted text field.
//
// Masking: every number (optionally signed, with . or , groups) becomes "#"; so "5-day momentum -0.52%" is "#-day momentum #%".
// Placeholders: {EVENT} public calendar name (letters, "#", space . & ' / -), {REC} a TradingView rating word,
// {TF} timeframe, {DOW}/{MON}/{AMPM} calendar words, {TOUCH} touch|touches.

export const ASTRA_EVIDENCE = Object.freeze([
  'Above #-day average (#)', 'Below #-day average (#)',
  '#-day average rising (# over # sessions)', '#-day average falling (# over # sessions)',
  '#-day above #-day (#)', '#-day below #-day (#)',
  'Holding above VWAP #', 'Trading below VWAP #',
  '#-day momentum #%',
  'Daily RSI #: overbought', 'Daily RSI #: oversold', 'Daily RSI #: neutral',
  'At #% of the #-day range (#–#)',
  'Equal-weight (RSP) leading SPY by # pts', 'Equal-weight (RSP) lagging SPY by # pts',
  'TradingView {TF} technicals: {REC} (#)',
  'Above the #-min Supertrend (#, Twelve Data)', 'Below the #-min Supertrend (#, Twelve Data)',
]);
export const LYRA_EVIDENCE = Object.freeze([
  'Put/call volume # (#-#-#, ±$# strikes)',
  'Put/call open interest #',
  'Largest call OI overhead at # (# contracts)', 'Largest put OI below at # (# contracts)',
  'Put skew # vol pts at ±# expected move',
  'Volume above open interest at #C (# vs #)', 'Volume above open interest at #P (# vs #)',
  'ATM implied vol #%, expected move ±$# to #-#-#',
]);
export const ATLAS_EVIDENCE = Object.freeze([
  '#-year yield #% (#bp, #-#-#)', '#-year at or above #%: rate pressure on equities',
  'Dollar proxy UUP #%', 'Oil proxy USO #%',
  'WTI crude $# (EIA, #-#-#)',
  'News tone on SPY # over # articles (# days)',
  'High-impact release within #h: {EVENT}',
  'Next scheduled: {EVENT} ({DOW}, {MON} # #:# {AMPM} ET)', 'Next scheduled: {EVENT} ({DOW}, {MON} #)',
  'No high-impact release in the stored calendar for # days',
]);
export const NYX_EVIDENCE = Object.freeze([
  'Extended $# (# ATR) above VWAP', 'Stretched # ATR above the #-day average',
  'Resistance # is only $# away (# {TOUCH})', 'Failed push: traded # into resistance, now #',
  'Daily RSI # overbought', 'Daily RSI # oversold',
  'Momentum slowing: #-day change #% vs #% before',
  'VIX up #% today (volatility expanding)', 'Narrow participation: RSP lagging SPY',
  'Above the upper #-min Bollinger band (#): stretched intraday', 'Below the lower #-min Bollinger band (#): stretched intraday',
  'TradingView #-min technicals disagree ({REC})',
  'Put skew steep (# vol pts): hedging demand',
  'Support # is only $# below (# {TOUCH})', 'Failed breakdown: dipped to #, now back above',
  'VIX down #% (fear easing)', 'Price reclaimed VWAP #', 'Broad participation: RSP leading SPY',
  'Range top test: a break of # ends the range thesis', 'Range floor test: a break of # ends the range thesis',
  'Trend efficiency #%: price is moving directionally', 'VIX moved #% today',
  'Within #% of the #-week high: breakout risk',
  'Catalyst inside #h: {EVENT}',
]);
// Theses, verdicts and invalidation lines (ASTRA's composed thesis is handled by a rule below).
export const STATEMENTS = Object.freeze([
  'No live price.', 'Structure is mixed: trend signals conflict, no clear direction.',
  'Options chain unavailable.', 'Positioning is balanced; no strong derivatives signal.',
  'Positioning leans supportive (call-leaning flow / put support).', 'Positioning leans defensive (put demand / call OI overhead).',
  'Event risk: {EVENT} within # hours.', 'Macro backdrop is a headwind.', 'Macro backdrop is supportive.', 'No dominant macro driver right now.',
  'Nothing to test without live data.', 'Attack succeeds: the thesis is weakened by current evidence.',
  'Partial: the thesis is challenged but not broken.', 'Attack unsuccessful: insufficient evidence to invalidate the thesis.',
  'No contradicting evidence found in current data.',
  'Daily close below #', 'Daily close above #', 'Close outside #–#',
  'Break of nearest support (unavailable)', 'Break of nearest resistance (unavailable)', 'Range edges unavailable',
  'No open positions.', 'Account risk breach: max loss exceeds equity.', 'At least one position is in critical territory.',
  'Position risk is elevated.', 'Position risk is contained.',
  'Bullish and bearish signals offset (weight # vs #)',   // council (SOL) summary line
]);
// The ONLY templates that may contain a "$" (market price distances and levels, never account money).
export const MARKET_DOLLAR_TEMPLATES = Object.freeze([
  'Put/call volume # (#-#-#, ±$# strikes)', 'ATM implied vol #%, expected move ±$# to #-#-#', 'WTI crude $# (EIA, #-#-#)',
  'Extended $# (# ATR) above VWAP', 'Resistance # is only $# away (# {TOUCH})', 'Support # is only $# below (# {TOUCH})',
]);
// The only approved template allowed to contain account vocabulary: LUNA's fixed breach sentence (no amounts in it).
export const ACCOUNT_WORD_EXEMPT = Object.freeze(['Account risk breach: max loss exceeds equity.']);

const PLACEHOLDERS = {
  '{EVENT}': "[A-Za-z#][A-Za-z# .&'\\/\\-]{1,50}",
  '{REC}': '(?:STRONG BUY|BUY|NEUTRAL|SELL|STRONG SELL)',
  '{TF}': '(?:#-min|daily)',
  '{DOW}': '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)',
  '{MON}': '(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)',
  '{AMPM}': '(?:AM|PM)',
  '{TOUCH}': 'touch(?:es)?',
};
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
function compile(template, flags = '') {
  const src = template.split(/(\{[A-Z]+\})/).map(part => (PLACEHOLDERS[part] ?? escapeRe(part))).join('');
  return new RegExp(`^${src}$`, flags);
}

const ALL = [...ASTRA_EVIDENCE, ...LYRA_EVIDENCE, ...ATLAS_EVIDENCE, ...NYX_EVIDENCE, ...STATEMENTS].map(t => ({ template: t, rx: compile(t), dollar: t.includes('$'), accountWordsExempt: ACCOUNT_WORD_EXEMPT.includes(t) }));
const ASTRA_LOWER = ASTRA_EVIDENCE.map(t => compile(t, 'i'));

// Numbers (optionally signed, with . or , groups) -> "#". A sign is only a sign when it is not glued to a word or digit.
export function maskNumbers(s) { return s.replace(/(?<![\w#])[+\-−]?\d+(?:[.,]\d+)*|\d+(?:[.,]\d+)*/g, '#'); }

// ASTRA's thesis is "Structure bullish|bearish: <evidence>; <evidence>." using lower-cased ASTRA evidence lines.
function composedAstraThesis(masked) {
  const m = /^Structure (bullish|bearish): (.+)\.$/.exec(masked);
  if (!m) return false;
  const parts = m[2].split('; ');
  return parts.length >= 1 && parts.length <= 2 && parts.every(p => ASTRA_LOWER.some(rx => rx.test(p)));
}

// The council (SOL) prefixes an agent's evidence line with "Upside: " or "Downside: ".
const COUNCIL_PREFIX = /^(Upside|Downside): (.+)$/;

export function matchApproved(masked) {
  for (const t of ALL) if (t.rx.test(masked)) return { template: t.template, dollar: t.dollar, accountWordsExempt: t.accountWordsExempt };
  const w = COUNCIL_PREFIX.exec(masked);
  if (w) {
    const inner = ALL.find(t => t.rx.test(w[2]));
    if (inner) return { template: `${w[1]}: ${inner.template}`, dollar: inner.dollar, accountWordsExempt: inner.accountWordsExempt };
  }
  if (composedAstraThesis(masked)) return { template: 'Structure {bullish|bearish}: <astra evidence>; <astra evidence>.', dollar: false, accountWordsExempt: false };
  return null;
}
export const ALL_TEMPLATES = Object.freeze(ALL.map(t => t.template));
