// Decision Record schema v3 (TCC BUILD v30): integrity verification, recursive sensitive-field scan, strict hard-rule /
// canonical-book-risk validation, and the MINIMAL sanitized representation of the deterministic Trade Gate result.
// Pure functions: no I/O, no clock, no network. Every failure is fatal for the whole record (no partial sanitization).
import { HARD_RULES_ID, HARD_RULES_VERSION, HARD_RULES_HASH, HARD_RULES_TABLE, ENUMS_V3, ENUMS, SOURCE_HASH_VERSION, V3_SENSITIVE_APPROVED_PATHS } from './constants.js';
import { V3_SENSITIVE_KEYS, normalizeKey } from './detect.js';
import { isObj, own, get } from './coerce.js';

// --- integrity: the OS's own algorithm (drCanon + drHash, unchanged since BUILD v29); stored hash must equal drHash(decision)
function drCanon(v) { if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v); if (Array.isArray(v)) return '[' + v.map(drCanon).join(',') + ']';
  return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + drCanon(v[k])).join(',') + '}'; }
export function decisionHash(o) { const s = drCanon(o); let a = 0x811c9dc5, b = 0x9747b28c;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a ^= c; a = Math.imul(a, 16777619) >>> 0; b ^= c; b = Math.imul(b, 2246822507) >>> 0; b ^= b >>> 13; }
  return a.toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0'); }

// --- recursive sensitive-field scan over the WHOLE input record (keys normalized camelCase -> snake_case)
const norm = normalizeKey;   // the detector's own key normalization
const SENSITIVE = new Set(V3_SENSITIVE_KEYS), APPROVED = new Set(V3_SENSITIVE_APPROVED_PATHS);
export function sensitivePathViolations(record) {
  const bad = [];
  const walk = (v, path, depth) => {
    if (depth > 40) { bad.push(`${path} (nesting too deep)`); return; }
    if (Array.isArray(v)) { v.forEach(x => walk(x, `${path}[]`, depth + 1)); return; }
    if (v === null || typeof v !== 'object') return;
    for (const k of Object.keys(v)) {
      const p = `${path}.${k}`;
      if (SENSITIVE.has(norm(k)) && !APPROVED.has(p)) bad.push(p);
      walk(v[k], p, depth + 1);
    }
  };
  walk(record, '$', 0);
  return bad;
}

const r4 = x => Math.round(x * 1e4) / 1e4;
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const reasonCode = (result, op) => result === 'PASS' ? (op === '<=' ? 'WITHIN_LIMIT' : 'MEETS_MINIMUM') : result === 'FAIL' ? (op === '<=' ? 'ABOVE_LIMIT' : 'BELOW_MINIMUM') : result;

// Validates every v3 safety structure and returns the sanitized additions. Throws (ctx.fatal) on ANY inconsistency.
export function preflightV3(record, ctx) {
  // 1. integrity
  if (own(record, 'hash_version') !== SOURCE_HASH_VERSION) ctx.fatal('v3: unsupported integrity hash version (fail closed)');
  const h = own(record, 'hash');
  if (typeof h !== 'string' || !/^[0-9a-f]{16}$/.test(h)) ctx.fatal('v3: missing or malformed integrity hash (fail closed)');
  if (decisionHash(own(record, 'decision')) !== h) ctx.fatal('v3: integrity hash does not verify (fail closed)');
  // 2. sensitive fields anywhere outside their approved locations
  const leaks = sensitivePathViolations(record);
  if (leaks.length) ctx.fatal(`v3: sensitive field at an unapproved path (fail closed): ${leaks.length} occurrence(s)`);
  // 3. Trade Gate hard rules
  const d = own(record, 'decision'), g = own(d, 'tradeGate');
  if (!isObj(g)) ctx.fatal('v3: tradeGate missing or malformed (fail closed)');
  if (!Object.hasOwn(g, 'hardRules')) ctx.fatal('v3: tradeGate.hardRules missing (fail closed)');
  const H = g.hardRules, decision = own(g, 'decision'), status = own(g, 'status');
  if (H === null) {                                         // only legitimate when no gate ran at all
    if (decision !== null || status !== null) ctx.fatal('v3: hardRules is null but a gate decision exists (fail closed)');
    return { context: null, book_risk: null, hard_rules: null };
  }
  if (!isObj(H)) ctx.fatal('v3: hardRules malformed (fail closed)');
  if (own(H, 'rules_id') !== HARD_RULES_ID || own(H, 'rules_version') !== HARD_RULES_VERSION || own(H, 'rules_hash') !== HARD_RULES_HASH) ctx.fatal('v3: unsupported hard-rule set (fail closed)');
  if (typeof own(H, 'passed') !== 'boolean') ctx.fatal('v3: hardRules.passed malformed (fail closed)');
  const results = own(H, 'results');
  if (!Array.isArray(results) || results.length !== HARD_RULES_TABLE.length) ctx.fatal('v3: hardRules.results malformed (fail closed)');
  const out = [], failing = [];
  results.forEach((r, i) => {
    const [id, op, thr, unit, outThr, outUnit] = HARD_RULES_TABLE[i];
    if (!isObj(r) || own(r, 'rule_id') !== id || own(r, 'operator') !== op || own(r, 'threshold') !== thr || own(r, 'unit') !== unit) ctx.fatal(`v3: hard-rule result ${i} malformed (fail closed)`);
    const res = own(r, 'result'), obs = own(r, 'observed');
    if (!ENUMS_V3.hardRuleResult.includes(res) || (res === 'NOT_APPLICABLE' && id === 'HR-BOOK-RISK')) ctx.fatal(`v3: hard-rule result ${i} has an invalid outcome (fail closed)`);
    let observed = null;
    if (res === 'PASS' || res === 'FAIL') {
      if (id === 'HR-BOOK-RISK') { const pct = isObj(obs) ? own(obs, 'percent_of_equity') : undefined; if (!isNum(pct) || pct < 0) ctx.fatal('v3: HR-BOOK-RISK observed percentage malformed (fail closed)'); observed = r4(pct); }
      else {
        if (!Number.isInteger(obs) || obs < -1000000 || obs > 1000000) ctx.fatal(`v3: ${id} observed value malformed (fail closed)`);
        // These three rules are exact integer comparisons in v30. Re-derive their outcome before sanitizing so a
        // negative natural credit can survive only as a genuine FAIL/BELOW_MINIMUM, never as a forged PASS.
        if (id === 'HR-MAX-QTY' && obs <= 0) ctx.fatal('v3: HR-MAX-QTY observed value malformed (fail closed)');
        const expectedPass = id === 'HR-MAX-QTY' ? obs <= thr : obs >= thr;
        if ((res === 'PASS') !== expectedPass) ctx.fatal(`v3: ${id} result inconsistent with observed value (fail closed)`);
        observed = id === 'HR-MAX-QTY' ? null : obs;
      }   // quantity is never exported (existing policy)
    }
    if (res === 'FAIL' || res === 'INVALID_INPUT') failing.push(id);
    out.push({ rule: id, result: res, operator: op, threshold: outThr, unit: outUnit, observed, reason_code: reasonCode(res, op) });
  });
  const failed = own(H, 'failed');
  if (!Array.isArray(failed) || failed.length !== failing.length || failed.some((x, i) => x !== failing[i])) ctx.fatal('v3: hardRules.failed inconsistent with results (fail closed)');
  if (H.passed !== (failing.length === 0)) ctx.fatal('v3: hardRules.passed inconsistent with results (fail closed)');
  // 4. the final decision must be consistent with the hard rules (a hard failure can never appear as PASS)
  if (!ENUMS.gateDecision.includes(decision) || !ENUMS_V3.gateStatus.includes(status)) ctx.fatal('v3: gate decision/status malformed (fail closed)');
  if (!H.passed && (decision !== 'REJECT' || status !== 'NO TRADE — HARD RULE FAILED')) ctx.fatal('v3: hard-rule failure not reflected in the gate decision (fail closed)');
  if (H.passed && status === 'NO TRADE — HARD RULE FAILED') ctx.fatal('v3: hard-rule status without a hard-rule failure (fail closed)');
  // 5. canonical book risk (the same object the hard rule evaluated)
  const B = own(g, 'bookRisk'), IB = get(H, 'inputs.book'), context = own(g, 'accountContext');
  if (!isObj(B) || !isObj(IB)) ctx.fatal('v3: canonical book risk missing (fail closed)');
  if (own(B, 'method_version') !== 'canonical-book-risk-1' || !ENUMS_V3.bookRiskStatus.includes(own(B, 'status')) || !ENUMS_V3.context.includes(own(B, 'account_context'))) ctx.fatal('v3: canonical book risk malformed (fail closed)');
  if (context !== own(B, 'account_context') || get(H, 'inputs.account_context') !== context) ctx.fatal('v3: account context inconsistent (fail closed)');
  const valid = B.status === 'VALID';
  if (valid ? !(isNum(own(B, 'risk_pct')) && B.risk_pct >= 0 && Number.isInteger(own(B, 'risk_basis_points')) && B.risk_basis_points >= 0) : (own(B, 'risk_pct') !== null || own(B, 'risk_basis_points') !== null))
    ctx.fatal('v3: canonical book risk fields inconsistent with its status (fail closed)');
  for (const k of ['status', 'account_context', 'risk_pct', 'risk_basis_points']) if (own(IB, k) !== own(B, k)) ctx.fatal('v3: gate book risk differs from the book the hard rule evaluated (fail closed)');
  if (!valid && out[0].result !== 'INVALID_INPUT') ctx.fatal('v3: HR-BOOK-RISK evaluated against a non-VALID book (fail closed)');
  return { context, book_risk: { status: B.status, risk_pct: valid ? r4(B.risk_pct) : null, risk_basis_points: valid ? B.risk_basis_points : null },
    hard_rules: { rules_id: HARD_RULES_ID, rules_version: HARD_RULES_VERSION, rules_hash: HARD_RULES_HASH, passed: H.passed, results: out } };
}
