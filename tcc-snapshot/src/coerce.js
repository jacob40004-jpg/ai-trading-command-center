// Strict coercion helpers. Every helper returns a normalized value or null. Nothing is ever passed through unvalidated.
import { sanitizeText, sanitizeEventName, ACCOUNT_WORDS } from './text.js';

export const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// Own-property read only: no prototype walking, no inherited or magic keys.
export const own = (o, k) => (isObj(o) && !BAD_KEYS.has(k) && Object.hasOwn(o, k) ? o[k] : undefined);
export const get = (o, path) => path.split('.').reduce((a, k) => (a === undefined ? undefined : own(a, k)), o);

export class BuildError extends Error {}

export function makeCtx() {
  const withheld = [], nulled = [], capped = [];
  return {
    withheld, nulled, capped,
    fatal(msg) { throw new BuildError(msg); },
    report() { return { text_withheld: withheld.length, values_nulled: nulled.length, items_capped: capped.length, withheld, nulled, capped }; },
  };
}

export function num(v, { min = -Infinity, max = Infinity, dp = 2 } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) return null;
  const f = 10 ** dp, r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}
export const int = (v, { min, max }) => (Number.isInteger(v) && v >= min && v <= max ? v : null);
export const oneOf = (v, list) => (typeof v === 'string' && list.includes(v) ? v : null);
export const bool = v => (typeof v === 'boolean' ? v : null);
export const label = (v, re) => (typeof v === 'string' && re.test(v) && !ACCOUNT_WORDS.test(v) ? v : null);
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export function iso(v) {
  if (typeof v !== 'string' || !ISO_RE.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 19) === v.slice(0, 19) ? v : null;
}
export function date(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v ? v : null;
}

// field(): run a coercer; if a value WAS present but invalid, record it (path only, never the value).
export function field(ctx, path, raw, fn) {
  const r = fn(raw);
  if (r === null && raw !== undefined && raw !== null) ctx.nulled.push({ path, reason: 'invalid_value' });
  return r;
}
export function text(ctx, path, raw, opts) {
  if (raw === undefined || raw === null) return null;
  const r = sanitizeText(raw, opts);
  if (r.ok) return r.value;
  ctx.withheld.push({ path, reason: r.reason, ...(r.masked ? { template: r.masked } : {}) });
  return null;
}
export function eventName(ctx, path, raw) {
  if (raw === undefined || raw === null) return null;
  const r = sanitizeEventName(raw);
  if (r.ok) return r.value;
  ctx.withheld.push({ path, reason: r.reason });
  return null;
}
// Collection cap: extra items are dropped and counted, never silently.
export function cap(ctx, path, arr, max) {
  if (!Array.isArray(arr)) return [];
  if (arr.length > max) ctx.capped.push({ path, dropped: arr.length - max });
  return arr.slice(0, max);
}
