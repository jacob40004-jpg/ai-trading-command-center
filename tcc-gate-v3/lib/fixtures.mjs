// Deterministic inputs. Evaluation time 2026-10-01 10:00 ET (14:00Z) unless a test says otherwise.
export const NOW = Date.parse('2026-10-01T14:00:00Z');
export function state({ equity = 1000.00, fetchedAt = NOW - 10_000, acctCycle = 'C1', posCycle = 'C1', book = { status: 'OK', existing_max_loss_cents: 0, reason: null } } = {}) {
  return { account: { value: equity, fetchedAt, cycle: acctCycle }, positionsCycle: posCycle, book };
}
export const ctx = (o = {}) => ({ now: o.now ?? NOW, acctState: state(o) });
// $1-wide call credit spread, 5 calendar days out, natural credit $0.25, qty 1  => proposed max loss $75.00
export const vertical = (o = {}) => ({ structure: 'VERTICAL', kind: 'call', exp: '2026-10-06', short: 770, long: 771, qty: 1, naturalCredit: 0.25, ...o });
export const book = cents => ({ status: 'OK', existing_max_loss_cents: cents, reason: null });
export const hard = (E, pr, o) => E.evaluateHardRules(E.hardInputFrom(pr, ctx(o)));
export const res = (h, id) => h.results.find(r => r.rule_id === id);
