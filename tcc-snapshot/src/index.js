// M3A public surface: a pure local transformation. Nothing here can transmit anything anywhere.
export { generateSnapshot, checkLimits } from './generate.js';
export { OUTBOUND_SCHEMA, OUTBOUND_SCHEMA_V3, validate } from './schema.js';
export { preflightV3, decisionHash, sensitivePathViolations } from './v3.js';
export { sanitizeText, sanitizeEventName } from './text.js';
export { scanOutput, isDeniedKey } from './detect.js';
export { canonicalJson, sha256Hex, idLetters } from './canonical.js';
export { ALL_TEMPLATES, MARKET_DOLLAR_TEMPLATES, ACCOUNT_WORD_EXEMPT, maskNumbers } from './templates.js';
export * from './constants.js';
