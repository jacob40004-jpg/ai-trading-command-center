// Structural inspection shared by the request and response validators.
// Enforces size and depth limits WITHOUT truncating: anything over a limit is rejected.
import { isPlainObject } from './detectors.js';

export function inspectStructure(root, limits, codes) {
  const seen = new WeakSet();
  const strings = [];
  const keys = [];
  let nodes = 0;
  const stack = [{ v: root, d: 0, p: '$' }];
  while (stack.length) {
    const { v, d, p } = stack.pop();
    nodes++;
    if (nodes > limits.maxNodes) return { ok: false, code: codes.tooLarge, message: `More than ${limits.maxNodes} values. Nothing was truncated.` };
    if (v === null) continue;
    const t = typeof v;
    if (t === 'string') {
      if (v.length > limits.maxStringLength) return { ok: false, code: codes.tooLarge, message: `String at ${p} exceeds ${limits.maxStringLength} characters. Refusing to truncate.` };
      strings.push({ p, v });
      continue;
    }
    if (t === 'number') {
      if (!Number.isFinite(v)) return { ok: false, code: codes.invalid, message: `Non-finite number at ${p}.` };
      continue;
    }
    if (t === 'boolean') continue;
    if (t !== 'object') return { ok: false, code: codes.invalid, message: `Unsupported value type at ${p}.` };
    if (d >= limits.maxDepth) return { ok: false, code: codes.tooLarge, message: 'Nesting is too deep.' };
    if (seen.has(v)) return { ok: false, code: codes.invalid, message: 'Contains a cycle or shared reference.' };
    seen.add(v);
    if (Array.isArray(v)) {
      v.forEach((x, i) => stack.push({ v: x, d: d + 1, p: `${p}[${i}]` }));
      continue;
    }
    if (!isPlainObject(v)) return { ok: false, code: codes.invalid, message: `Non-plain object at ${p}.` };
    for (const k of Object.keys(v)) {
      keys.push({ p: `${p}.${k}`, k });
      stack.push({ v: v[k], d: d + 1, p: `${p}.${k}` });
    }
  }
  return { ok: true, strings, keys, nodes };
}

export function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.values(o).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}

// Resolve a dotted path such as "market.vix" or "events[0].name" against a snapshot.
const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*|\[\d{1,2}\])*$/;
const BAD_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
export function resolvePath(root, ref) {
  if (typeof ref !== 'string' || ref.length > 200 || !PATH_RE.test(ref)) return undefined;
  let cur = root;
  for (const m of ref.matchAll(/([A-Za-z_][A-Za-z0-9_]*)|\[(\d+)\]/g)) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (m[1] !== undefined) {
      if (BAD_SEGMENTS.has(m[1]) || !Object.hasOwn(cur, m[1])) return undefined;
      cur = cur[m[1]];
    } else {
      const i = Number(m[2]);
      if (!Array.isArray(cur) || i >= cur.length) return undefined;
      cur = cur[i];
    }
  }
  return cur;
}
