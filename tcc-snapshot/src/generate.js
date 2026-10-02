// Orchestrator: build -> identify -> validate against the closed schema -> scan -> enforce limits -> canonicalize -> hash.
// Any failure returns { ok:false } with NO snapshot. There is no partial output. Pure function: no I/O, no clock, no network.
import { LIMITS, POLICY_VERSION, POLICY_VERSION_V3, SCHEMA_VERSION_V3, GENERATOR_VERSION } from './constants.js';
import { makeCtx, BuildError } from './coerce.js';
import { buildSnapshot } from './build.js';
import { OUTBOUND_SCHEMA, OUTBOUND_SCHEMA_V3, validate } from './schema.js';
import { scanOutput } from './detect.js';
import { canonicalJson, sha256Hex, idLetters } from './canonical.js';

function deepFreeze(o) { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.values(o).forEach(deepFreeze); Object.freeze(o); } return o; }

function measure(v) {
  let nodes = 0, depth = 0, longest = 0;
  const walk = (x, d) => {
    nodes++; depth = Math.max(depth, d);
    if (typeof x === 'string') longest = Math.max(longest, x.length);
    else if (Array.isArray(x)) x.forEach(y => walk(y, d + 1));
    else if (x && typeof x === 'object') Object.values(x).forEach(y => walk(y, d + 1));
  };
  walk(v, 1);
  return { nodes, depth, longest };
}

// Returns an error string, or null when the snapshot is within limits. Exported so the limit logic can be tested with tiny limits.
export function checkLimits(snap, limits = LIMITS) {
  const m = measure(snap);
  if (m.nodes > limits.maxNodes || m.depth > limits.maxDepth || m.longest > limits.maxString) return `limits exceeded (nodes ${m.nodes}/${limits.maxNodes}, depth ${m.depth}/${limits.maxDepth}, longest string ${m.longest}/${limits.maxString})`;
  const bytes = Buffer.byteLength(canonicalJson(snap));
  if (bytes > limits.maxBytes) return `size ${bytes} exceeds ${limits.maxBytes} bytes; nothing was truncated`;
  return null;
}

// Callers may only TIGHTEN the limits, never raise them above the hard ceilings.
const tighten = o => Object.fromEntries(Object.entries(LIMITS).map(([k, hard]) => [k, o && Number.isFinite(o[k]) && o[k] > 0 ? Math.min(o[k], hard) : hard]));

export function generateSnapshot(record, options = {}) {
  const ctx = makeCtx(), limits = tighten(options.limits);
  try {
    const snap = buildSnapshot(record, ctx, options);
    const isV3 = snap.schema_version === SCHEMA_VERSION_V3;
    snap.sanitization = { policy: isV3 ? POLICY_VERSION_V3 : POLICY_VERSION, text_withheld: ctx.withheld.length, values_nulled: ctx.nulled.length, items_capped: ctx.capped.length };
    const { snapshot_id: _omit, ...rest } = snap;
    snap.snapshot_id = `TCC-${idLetters(sha256Hex(canonicalJson(rest)))}`;

    const errors = validate(snap, isV3 ? OUTBOUND_SCHEMA_V3 : OUTBOUND_SCHEMA);
    if (errors.length) return { ok: false, errors: errors.slice(0, 25) };
    const hits = scanOutput(snap);
    if (hits.length) return { ok: false, errors: hits.slice(0, 25).map(h => `${h.path}: ${h.kind}`) };
    const tooBig = checkLimits(snap, limits);
    if (tooBig) return { ok: false, errors: [tooBig] };
    const m = measure(snap), canonical = canonicalJson(snap), bytes = Buffer.byteLength(canonical);
    return { ok: true, snapshot: deepFreeze(snap), canonical, sha256: sha256Hex(canonical), bytes, metrics: m, generator: GENERATOR_VERSION, report: ctx.report() };
  } catch (e) {
    return { ok: false, errors: [e instanceof BuildError ? e.message : 'internal error: generation failed closed'] };
  }
}
