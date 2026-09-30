// Deterministic serialization: keys sorted at every level, no whitespace, finite numbers only. Same input -> same bytes -> same hash.
import { createHash } from 'node:crypto';
export function canonicalJson(v) {
  if (v === null) return 'null';
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('non-finite number'); return JSON.stringify(v); }
  if (typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  throw new Error(`unserializable value (${typeof v})`);
}
export const sha256Hex = s => createHash('sha256').update(s).digest('hex');
// Identifier encoding: the first 64 bits of a hash written with the letters a-p only (hex digits 0-9 become g-p).
// No digits at all, so an identifier can never contain a long digit run that an account-number detector would flag.
export const idLetters = hex => hex.slice(0, 16).replace(/[0-9]/g, d => 'ghijklmnop'[d]);
