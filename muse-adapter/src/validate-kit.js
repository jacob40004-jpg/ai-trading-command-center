// Tiny closed-schema validation kit (no dependencies). Unknown keys are ALWAYS errors.
import { isPlainObject, CONTROL_CHARS } from './detectors.js';

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
export function isValidIsoUtc(s) {
  if (typeof s !== 'string' || !ISO_Z.test(s)) return false;
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return false;
  return new Date(t).toISOString().slice(0, 19) === s.slice(0, 19); // rejects impossible dates such as Feb 31
}
export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s;
}

export class Checker {
  constructor() { this.errors = []; }
  err(p, m) { this.errors.push(`${p}: ${m}`); }
  get ok() { return this.errors.length === 0; }

  obj(v, p, req, opt = []) {
    if (!isPlainObject(v)) { this.err(p, 'must be an object'); return false; }
    const allowed = new Set([...req, ...opt]);
    for (const k of Object.keys(v)) if (!allowed.has(k)) this.err(`${p}.${k}`, 'unexpected field');
    for (const k of req) if (!Object.hasOwn(v, k)) this.err(`${p}.${k}`, 'required field is missing');
    return true;
  }
  str(v, p, { min = 1, max = 300, oneOf, pattern, nullable = false } = {}) {
    if (v === null && nullable) return;
    if (typeof v !== 'string') return this.err(p, 'must be a string');
    if (v.length < min || v.length > max) return this.err(p, `length must be ${min}-${max}`);
    if (CONTROL_CHARS.test(v)) return this.err(p, 'contains control characters');
    if (oneOf && !oneOf.includes(v)) return this.err(p, `must be one of ${oneOf.join(', ')}`);
    if (pattern && !pattern.test(v)) return this.err(p, 'has an invalid format');
  }
  num(v, p, { min = -Infinity, max = Infinity, nullable = false, exclusiveMin = false } = {}) {
    if (v === null && nullable) return;
    if (typeof v !== 'number' || !Number.isFinite(v)) return this.err(p, 'must be a finite number');
    if (exclusiveMin ? v <= min : v < min) return this.err(p, `must be ${exclusiveMin ? '>' : '>='} ${min}`);
    if (v > max) return this.err(p, `must be <= ${max}`);
  }
  iso(v, p, { nullable = false } = {}) {
    if (v === null && nullable) return;
    if (!isValidIsoUtc(v)) this.err(p, 'must be an ISO-8601 UTC timestamp such as 2000-01-03T15:00:00Z');
  }
  date(v, p) { if (!isValidDate(v)) this.err(p, 'must be a valid YYYY-MM-DD date'); }
  arr(v, p, max, each) {
    if (!Array.isArray(v)) { this.err(p, 'must be an array'); return; }
    if (v.length > max) { this.err(p, `has more than ${max} items`); return; }
    v.forEach((x, i) => each(x, `${p}[${i}]`));
  }
}
